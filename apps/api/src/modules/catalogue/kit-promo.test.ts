import { describe, it, expect, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { jourDouala } from "@mboapilot/shared";
import { creerDbTest, type Db } from "../../test-utils/db.js";
import { buildApp } from "../../app.js";
import { creerUtilisateur } from "../utilisateurs/utilisateur.repository.js";
import * as schema from "../../db/schema.js";

// Demandé par la boutique : un kit en promotion, c'est le matériel à un prix réduit pendant une période ; la formule reste au tarif normal.
type Qui = "admin" | "caisse";
let db: Db;
let app: FastifyInstance;
let jetons: Record<Qui, string>;
let idKit: number;
let idFormule: number;
let prixFormule: number;
let telephone: number;

async function appel(qui: Qui, method: "GET" | "POST" | "DELETE", url: string, payload?: object) {
  const r = await app.inject({ method, url: `/api/v1${url}`, payload, headers: { authorization: `Bearer ${jetons[qui]}` } });
  return { statut: r.statusCode, corps: r.body ? r.json() : null };
}
const jour = (decalage: number) => jourDouala(new Date(Date.now() + decalage * 86_400_000));
const promo = (extra: object = {}) => appel("admin", "POST", "/catalogue/kits/promos", { idKit, idFormule, prixMateriel: 4000, dateDebut: jour(-1), dateFin: jour(5), ...extra });
const recruter = (extra: object = {}) =>
  appel("caisse", "POST", "/recrutements", { abonne: { nom: "Client", prenom: "Test", telephone: String(telephone++) }, idFormule, idKit, montantEncaisse: 1_000_000, ...extra });
const lignes = () => db.select().from(schema.ligneVente).all().filter((l) => l.idKit !== null).map((l) => ({ net: l.prixApplique, remise: l.remise }));
const kitCatalogue = async () => (await appel("caisse", "GET", "/catalogue")).corps.flatMap((f: { kits: { idKit: number }[] }) => f.kits).find((k: { idKit: number }) => k.idKit === idKit);

beforeEach(async () => {
  db = creerDbTest();
  const ent = db.insert(schema.entreprise).values({ nom: "Boutique Test" }).returning().get();
  const siteId = db.insert(schema.site).values({ idEntreprise: ent.idEntreprise, nom: "Site A" }).returning().get().idSite;
  app = buildApp(db, { jwtSecret: "secret-de-test-ne-jamais-utiliser-en-prod" });
  jetons = {} as Record<Qui, string>;
  for (const [identifiant, role] of [["admin", "ADMINISTRATEUR"], ["caisse", "CAISSIER"]] as const) {
    creerUtilisateur(db, { siteId, nom: "Test", prenom: identifiant, identifiant, motDePasse: "motdepasse-secret", role });
    jetons[identifiant] = (await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { identifiant, motDePasse: "motdepasse-secret" } })).json().token;
  }
  await appel("admin", "POST", "/catalogue/depart", { operateurs: ["canal-plus"] });
  const kit = db.select().from(schema.kit).all()[0];
  idKit = kit.idKit;
  const formule = db.select().from(schema.formule).all().filter((f) => f.idFamille === kit.idFamille).sort((a, b) => a.rang - b.rang)[0];
  idFormule = formule.idFormule;
  prixFormule = formule.prix;
  await appel("admin", "POST", "/catalogue/kits/prix-decodeur", { idKit, idFormule, prixDecodeur: 10000 });
  telephone = 677000100;
  await appel("caisse", "POST", "/cloture-caisse/ouvrir", { fondOuverture: 0 });
});

describe("promotion sur le matériel d'un kit", () => {
  it("vend le matériel au prix promo et garde la réduction sur la ligne", async () => {
    expect((await promo()).statut).toBe(200);
    const vente = await recruter({ totalAttendu: prixFormule + 4000 });
    expect(vente.statut).toBe(201);
    expect(lignes()).toEqual([{ net: 4000, remise: 6000 }]);
    const recu = (await appel("caisse", "GET", `/factures/${vente.corps.idFacture}/recu`)).corps;
    expect(recu.lignes.map((l: { libelle: string; montant: number }) => [l.libelle, l.montant])).toEqual(
      expect.arrayContaining([[expect.stringContaining("matériel"), 10000], ["Promotion", -6000]]),
    );
    expect(recu.total).toBe(prixFormule + 4000);
  });

  it("ne s'applique ni avant son début ni après sa fin", async () => {
    await promo({ dateDebut: jour(2), dateFin: jour(5) });
    await recruter();
    await promo({ dateDebut: jour(-9), dateFin: jour(-1) });
    await recruter();
    expect(lignes()).toEqual([{ net: 10000, remise: 0 }, { net: 10000, remise: 0 }]);
    expect((await kitCatalogue()).promosMateriel ?? {}).toEqual({});
  });

  it("vaut encore le dernier jour, et la caisse la reçoit avec le catalogue", async () => {
    await promo({ dateDebut: jour(0), dateFin: jour(0) });
    expect((await kitCatalogue()).promosMateriel).toEqual({ [idFormule]: 4000 });
  });

  it("refuse un prix qui n'est pas une réduction, des dates inversées, un caissier", async () => {
    for (const extra of [{ prixMateriel: 10000 }, { prixMateriel: -1 }, { dateDebut: jour(3), dateFin: jour(1) }, { dateFin: "bientôt" }]) {
      expect((await promo(extra)).statut).toBe(400);
    }
    expect((await appel("caisse", "POST", "/catalogue/kits/promos", { idKit, idFormule, prixMateriel: 1, dateDebut: jour(0), dateFin: jour(1) })).statut).toBe(403);
    expect(db.select().from(schema.kitPromo).all()).toEqual([]);
  });

  it("se retire", async () => {
    await promo();
    expect((await appel("admin", "GET", `/catalogue/kits/${idKit}/promos`)).corps).toHaveLength(1);
    expect((await appel("admin", "DELETE", `/catalogue/kits/${idKit}/promos/${idFormule}`)).statut).toBe(204);
    await recruter();
    expect(lignes()).toEqual([{ net: 10000, remise: 0 }]);
  });

  it("signale au catalogue un kit sans composition", async () => {
    expect((await kitCatalogue()).compositionVide).toBe(true);
    const idProduit = (await appel("admin", "POST", "/produits", { type: "BIEN", libelle: "Décodeur", prixVente: 20000, coutRevient: 1000, suiviStock: true, seuilAlerte: 1 })).corps.idProduit;
    await appel("admin", "POST", "/catalogue/kits/composants", { idKit, idProduit, quantite: 1 });
    expect((await kitCatalogue()).compositionVide).toBe(false);
  });
});
