import { describe, it, expect, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { creerDbTest, type Db } from "../../test-utils/db.js";
import { buildApp } from "../../app.js";
import { creerUtilisateur } from "../utilisateurs/utilisateur.repository.js";
import * as schema from "../../db/schema.js";

// Constaté en test « annulations et avoirs » : une vente au comptoir sans client ne se corrigeait depuis aucun écran, et après un avoir sans
// remboursement rien ne disait que de l'argent restait dû au client, ni ne permettait de le rendre plus tard.
const JWT_SECRET_TEST = "secret-de-test-ne-jamais-utiliser-en-prod";

type Qui = "gerant" | "caisse" | "autre";
let db: Db;
let app: FastifyInstance;
let jetons: Record<Qui, string>;
let idCable: number;

async function appel(qui: Qui, method: "GET" | "POST" | "DELETE", url: string, payload?: object) {
  const reponse = await app.inject({ method, url: `/api/v1${url}`, payload, headers: { authorization: `Bearer ${jetons[qui]}` } });
  return { statut: reponse.statusCode, corps: reponse.json() };
}

async function reussir(qui: Qui, method: "GET" | "POST" | "DELETE", url: string, payload?: object) {
  const reponse = await appel(qui, method, url, payload);
  if (reponse.statut >= 300) throw new Error(`${method} ${url} : ${reponse.statut} ${JSON.stringify(reponse.corps)}`);
  return reponse.corps;
}

beforeEach(async () => {
  db = creerDbTest();
  const ent = db.insert(schema.entreprise).values({ nom: "Boutique Test" }).returning().get();
  const siteId = db.insert(schema.site).values({ idEntreprise: ent.idEntreprise, nom: "Site A" }).returning().get().idSite;
  const autreSite = db.insert(schema.site).values({ idEntreprise: ent.idEntreprise, nom: "Site B" }).returning().get().idSite;
  app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
  const comptes = [
    ["gerant", "GERANT", siteId],
    ["caisse", "CAISSIER", siteId],
    ["autre", "GERANT", autreSite],
  ] as const;
  jetons = {} as Record<Qui, string>;
  for (const [identifiant, role, site] of comptes) {
    creerUtilisateur(db, { siteId: site, nom: "Test", prenom: identifiant, identifiant, motDePasse: "motdepasse-secret", role });
    jetons[identifiant] = (await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { identifiant, motDePasse: "motdepasse-secret" } })).json().token;
  }
  idCable = db.insert(schema.produit).values({ siteId, type: "BIEN", libelle: "Câble HDMI", prixVente: 3000, suiviStock: 1, quantiteStock: 20 }).returning().get().idProduit;
  await reussir("caisse", "POST", "/cloture-caisse/ouvrir", { fondOuverture: 10000 });
});

const vendre = (quantite: number, extra: object = {}) => reussir("caisse", "POST", "/ventes", { lignes: [{ idProduit: idCable, quantite }], montantEncaisse: 3000 * quantite, ...extra });
async function crediter(idFacture: number, quantite: number, extra: object = {}) {
  const [ligne] = await reussir("gerant", "GET", `/factures/${idFacture}/lignes`);
  return reussir("gerant", "POST", `/factures/${idFacture}/avoir`, { lignes: [{ idLigneOrigine: ligne.idLigne, quantite }], restituerStock: true, ...extra });
}
const rembourser = (idFacture: number, payload: object, qui: Qui = "gerant") => appel(qui, "POST", `/factures/${idFacture}/remboursements`, payload);

describe("sommes à rembourser", () => {
  it("liste ce qui reste dû au client après un avoir sans remboursement, avec son nom quand il y en a un", async () => {
    const comptoir = await vendre(2);
    const cliente = await vendre(1, { nouvelAbonne: { nom: "Essomba", prenom: "Marie", telephone: "677000001" } });
    await vendre(1);
    await crediter(comptoir.idFacture, 1);
    await crediter(cliente.idFacture, 1);

    const liste = await reussir("gerant", "GET", "/factures/a-rembourser");

    expect(liste).toMatchObject([
      { idFacture: cliente.idFacture, client: "Marie Essomba", montantARembourser: 3000 },
      { idFacture: comptoir.idFacture, client: null, montantARembourser: 3000 },
    ]);
    expect(await reussir("autre", "GET", "/factures/a-rembourser")).toEqual([]);
    expect((await appel("caisse", "GET", "/factures/a-rembourser")).statut).toBe(403);
  });

  it("ne compte pas une vente à crédit corrigée avant d'avoir été payée au-delà du nouveau total", async () => {
    const vente = await vendre(2, { montantEncaisse: 1000, nouvelAbonne: { nom: "Essomba", prenom: "Marie", telephone: "677000001" } });
    await crediter(vente.idFacture, 1);

    expect(await reussir("gerant", "GET", "/factures/a-rembourser")).toEqual([]);
  });
});

describe("rembourser après coup", () => {
  it("rend l'argent en une ou plusieurs fois, jamais plus que le dû, déduit de la caisse", async () => {
    const vente = await vendre(2);
    await crediter(vente.idFacture, 2);

    expect((await rembourser(vente.idFacture, { mode: "CASH", montant: 7000 })).statut).toBe(400);
    expect(await rembourser(vente.idFacture, { mode: "CASH", montant: 2000 })).toMatchObject({ statut: 201, corps: { montantRembourse: 2000, resteARembourser: 4000 } });
    expect(await rembourser(vente.idFacture, { mode: "CASH" })).toMatchObject({ statut: 201, corps: { montantRembourse: 4000, resteARembourser: 0 } });
    expect((await rembourser(vente.idFacture, { mode: "CASH" })).statut).toBe(400);

    expect(db.select().from(schema.paiement).all().map((p) => p.montant)).toEqual([6000, -2000, -4000]);
    expect(await reussir("gerant", "GET", "/factures/a-rembourser")).toEqual([]);
  });

  it("refuse un mode inconnu, une facture inconnue, un caissier et la facture d'une autre boutique", async () => {
    const vente = await vendre(1);
    await crediter(vente.idFacture, 1);

    expect((await rembourser(vente.idFacture, { mode: "TROC" })).statut).toBe(400);
    expect((await rembourser(999, { mode: "CASH" })).statut).toBe(404);
    expect((await rembourser(vente.idFacture, { mode: "CASH" }, "caisse")).statut).toBe(403);
    expect((await rembourser(vente.idFacture, { mode: "CASH" }, "autre")).statut).toBe(403);
    expect(db.select().from(schema.paiement).all()).toHaveLength(1);
  });
});

describe("ventes sans client", () => {
  it("liste les ventes encaissées du comptoir, avec leurs articles, leurs encaissements et ce qui reste à rendre", async () => {
    const comptoir = await vendre(2);
    await vendre(1, { nouvelAbonne: { nom: "Essomba", prenom: "Marie", telephone: "677000001" } });
    await crediter(comptoir.idFacture, 1);

    const liste = await reussir("gerant", "GET", "/factures/sans-client");

    expect(liste).toMatchObject([
      { idFacture: comptoir.idFacture, montantTotal: 6000, montantAvoirs: -3000, montantARembourser: 3000, lignes: [{ libelle: "Câble HDMI", quantite: 2 }], paiements: [{ mode: "CASH", montant: 6000, annulationDe: null }] },
    ]);
    expect(await reussir("autre", "GET", "/factures/sans-client")).toEqual([]);
    expect((await appel("caisse", "GET", "/factures/sans-client")).statut).toBe(403);
  });

  it("retrouve une vente ancienne par son numéro, au-delà des 10 plus récentes", async () => {
    const premiere = await vendre(1);
    for (let i = 0; i < 11; i++) await vendre(1);

    expect(await reussir("gerant", "GET", "/factures/sans-client")).toHaveLength(10);
    expect(await reussir("gerant", "GET", `/factures/sans-client?numero=${premiere.numeroFacture}`)).toMatchObject([{ idFacture: premiere.idFacture }]);
    expect(await reussir("gerant", "GET", "/factures/sans-client?numero=999")).toEqual([]);
  });
});
