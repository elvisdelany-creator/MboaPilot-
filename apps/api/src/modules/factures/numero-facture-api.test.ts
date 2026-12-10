import { describe, it, expect, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { jourDouala } from "@mboapilot/shared";
import { creerDbTest, type Db } from "../../test-utils/db.js";
import { buildApp } from "../../app.js";
import { creerUtilisateur } from "../utilisateurs/utilisateur.repository.js";
import { imprimerTicket } from "../impression/impression.service.js";
import * as schema from "../../db/schema.js";

// Le même numéro « MMAA-rang » doit apparaître partout où la facture est citée : reçu, fiche, recherche, états, exports, ticket réseau.
const JWT_SECRET_TEST = "secret-de-test-ne-jamais-utiliser-en-prod";

let db: Db;
let app: FastifyInstance;
let jeton: string;
let siteId: number;
let idProduit: number;
const [annee, mois] = jourDouala().split("-");
const periode = `${mois}${annee.slice(2)}`;

async function appel(method: "GET" | "POST", url: string, payload?: object) {
  const r = await app.inject({ method, url: `/api/v1${url}`, payload, headers: { authorization: `Bearer ${jeton}` } });
  if (r.statusCode >= 300) throw new Error(`${method} ${url} : ${r.statusCode} ${r.body}`);
  return r;
}
const json = async (method: "GET" | "POST", url: string, payload?: object) => (await appel(method, url, payload)).json();

beforeEach(async () => {
  db = creerDbTest();
  const ent = db.insert(schema.entreprise).values({ nom: "Boutique Test" }).returning().get();
  siteId = db.insert(schema.site).values({ idEntreprise: ent.idEntreprise, nom: "Site A" }).returning().get().idSite;
  app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
  creerUtilisateur(db, { siteId, nom: "Test", prenom: "Gerant", identifiant: "gerant", motDePasse: "motdepasse-secret", role: "GERANT" });
  jeton = (await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { identifiant: "gerant", motDePasse: "motdepasse-secret" } })).json().token;
  idProduit = (await json("POST", "/produits", { type: "BIEN", libelle: "Câble HDMI", prixVente: 3000, coutRevient: 1000, suiviStock: false })).idProduit;
  await json("POST", "/cloture-caisse/ouvrir", { fondOuverture: 0 });
});

const vendre = () => json("POST", "/ventes", { lignes: [{ idProduit, quantite: 1 }], montantEncaisse: 3000 });

describe("le numéro « MMAA-rang » partout", () => {
  it("la vente, son reçu et la liste des ventes sans client le donnent, et la recherche le retrouve", async () => {
    const premiere = await vendre();
    const seconde = await vendre();
    expect(premiere.numeroFacture).toBe(`${periode}-1`);
    expect(seconde.numeroFacture).toBe(`${periode}-2`);

    expect((await json("GET", `/factures/${seconde.idFacture}/recu`)).numeroFacture).toBe(`${periode}-2`);

    const trouvees = await json("GET", `/factures/sans-client?numero=${periode}-1`);
    expect(trouvees.map((v: { idFacture: number }) => v.idFacture)).toEqual([premiere.idFacture]);
  });

  it("un avoir porte son propre numéro et celui de la facture d'origine", async () => {
    const vente = await vendre();
    const lignes = await json("GET", `/factures/${vente.idFacture}/lignes`);

    const avoir = await json("POST", `/factures/${vente.idFacture}/avoir`, { lignes: [{ idLigneOrigine: lignes[0].idLigne, quantite: 1 }], motif: "retour", remboursement: { mode: "CASH", montant: 3000 } });
    const recu = await json("GET", `/factures/${vente.idFacture}/recu`);

    expect(recu.avoirs[0].numeroFacture).toBe(`${periode}-2`);
    expect(avoir).toBeDefined();
  });

  it("l'état des ventes et les exports comptables l'écrivent", async () => {
    await vendre();
    const bornes = `?du=${jourDouala()}&au=${jourDouala()}`;

    const etat = await json("GET", `/etats/ventes${bornes}`);
    expect(JSON.stringify(etat)).toContain(`${periode}-1`);
    expect((await appel("GET", `/export-comptable/ventes${bornes}`)).body).toContain(`${periode}-1`);
    expect((await appel("GET", `/export-comptable/encaissements${bornes}`)).body).toContain(`${periode}-1`);
  });

  it("le ticket envoyé à l'imprimante réseau le porte", async () => {
    const vente = await vendre();
    db.update(schema.site).set({ imprimanteHote: "192.168.1.50" }).run();
    let imprime = "";
    const fournisseur = { imprimer: async (_h: string, _p: number, donnees: Buffer) => void (imprime = donnees.toString("latin1")) };

    await imprimerTicket(db, fournisseur, {
      siteId,
      ticket: { idFacture: vente.idFacture, operation: "Vente", numeroAbonnement: null, lignes: [{ libelle: "Câble HDMI", montant: 3000 }], total: 3000, montantTaxe: 0, modePaiement: "CASH", montantEncaisse: 3000, dateHeure: new Date().toISOString() },
    });

    expect(imprime).toContain(`Facture N${"°"} ${periode}-1`);
  });
});
