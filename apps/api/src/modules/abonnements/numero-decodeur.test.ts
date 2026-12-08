import { describe, it, expect, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { creerDbTest, type Db } from "../../test-utils/db.js";
import { buildApp } from "../../app.js";
import { creerUtilisateur } from "../utilisateurs/utilisateur.repository.js";
import * as schema from "../../db/schema.js";

// Demandé par la boutique : le n° du décodeur doit figurer sur la facture, or un client qui a déjà son décodeur était recruté sans qu'on
// puisse le saisir, et rien ne permettait de le compléter ensuite.
const JWT_SECRET_TEST = "secret-de-test-ne-jamais-utiliser-en-prod";

type Qui = "gerant" | "caisse" | "autre";
let db: Db;
let app: FastifyInstance;
let jetons: Record<Qui, string>;
let idKit: number;
let idFormule: number;
let telephone: number;

async function appel(qui: Qui, method: "GET" | "POST", url: string, payload?: object) {
  const reponse = await app.inject({ method, url: `/api/v1${url}`, payload, headers: { authorization: `Bearer ${jetons[qui]}` } });
  return { statut: reponse.statusCode, corps: reponse.json() };
}

async function reussir(qui: Qui, method: "GET" | "POST", url: string, payload?: object) {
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
  jetons = {} as Record<Qui, string>;
  creerUtilisateur(db, { siteId, nom: "Test", prenom: "Admin", identifiant: "admin", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
  const admin = (await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { identifiant: "admin", motDePasse: "motdepasse-secret" } })).json().token;
  for (const [identifiant, role, site] of [["gerant", "GERANT", siteId], ["caisse", "CAISSIER", siteId], ["autre", "GERANT", autreSite]] as const) {
    creerUtilisateur(db, { siteId: site, nom: "Test", prenom: identifiant, identifiant, motDePasse: "motdepasse-secret", role });
    jetons[identifiant] = (await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { identifiant, motDePasse: "motdepasse-secret" } })).json().token;
  }
  await app.inject({ method: "POST", url: "/api/v1/catalogue/depart", payload: { operateurs: ["canal-plus"] }, headers: { authorization: `Bearer ${admin}` } });
  const kit = db.select().from(schema.kit).all()[0];
  idKit = kit.idKit;
  idFormule = db.select().from(schema.formule).all().filter((f) => f.idFamille === kit.idFamille).sort((a, b) => a.rang - b.rang)[0].idFormule;
  await app.inject({ method: "POST", url: "/api/v1/catalogue/kits/prix-decodeur", payload: { idKit, idFormule, prixDecodeur: 10000 }, headers: { authorization: `Bearer ${admin}` } });
  telephone = 677000100;
  await reussir("caisse", "POST", "/cloture-caisse/ouvrir", { fondOuverture: 0 });
});

const recruter = (extra: object = {}) =>
  reussir("caisse", "POST", "/recrutements", { abonne: { nom: "Client", prenom: "Test", telephone: String(telephone++) }, idFormule, montantEncaisse: 1_000_000, ...extra });
const materiels = () => db.select().from(schema.materielAbonne).all().map((m) => ({ abonnement: m.numeroAbonnement, type: m.typeMateriel, serie: m.numeroSerie, statut: m.statut }));
const definir = (qui: Qui, numero: number, numeroSerie: unknown) => appel(qui, "POST", `/abonnements/${numero}/decodeur`, { numeroSerie });

describe("recrutement d'un client qui a déjà son décodeur", () => {
  it("enregistre le numéro saisi, sans kit ni sortie de stock, et le porte sur la facture", async () => {
    const recrutement = await recruter({ numeroSerie: "  DEC-77  " });

    expect(materiels()).toEqual([{ abonnement: recrutement.numeroAbonnement, type: "DECODEUR", serie: "DEC-77", statut: "ACTIF" }]);
    expect(db.select().from(schema.stockMouvement).all()).toHaveLength(0);
    expect((await reussir("caisse", "GET", `/factures/${recrutement.idFacture}/reperes`)).numerosDecodeur).toEqual(["DEC-77"]);
  });

  it("sans numéro, n'enregistre aucun matériel ; un numéro déjà installé ailleurs est refusé sans rien vendre", async () => {
    await recruter();
    expect(materiels()).toEqual([]);
    await recruter({ numeroSerie: "DEC-1" });

    const reponse = await appel("caisse", "POST", "/recrutements", { abonne: { nom: "A", prenom: "B", telephone: "677999999" }, idFormule, montantEncaisse: 0, numeroSerie: "dec-1" });

    expect(reponse.statut).toBe(400);
    expect(db.select().from(schema.abonnement).all()).toHaveLength(2);
  });
});

describe("numéro de décodeur d'un abonnement existant", () => {
  it("le caissier le saisit quand il manque : la facture déjà émise le porte, sans vente ni stock", async () => {
    const recrutement = await recruter();
    const facturesAvant = db.select().from(schema.facture).all().length;

    expect((await definir("caisse", recrutement.numeroAbonnement, "DEC-9")).statut).toBe(200);

    expect(materiels()).toEqual([{ abonnement: recrutement.numeroAbonnement, type: "DECODEUR", serie: "DEC-9", statut: "ACTIF" }]);
    expect(db.select().from(schema.facture).all()).toHaveLength(facturesAvant);
    expect((await reussir("caisse", "GET", `/factures/${recrutement.idFacture}/reperes`)).numerosDecodeur).toEqual(["DEC-9"]);
  });

  it("complète le matériel d'un kit vendu sans numéro, sans en créer un second", async () => {
    await reussir("gerant", "GET", "/produits");
    const recrutement = await recruter({ idKit });

    await definir("caisse", recrutement.numeroAbonnement, "DEC-KIT");

    expect(materiels()).toEqual([{ abonnement: recrutement.numeroAbonnement, type: "DECODEUR", serie: "DEC-KIT", statut: "ACTIF" }]);
  });

  it("seul l'encadrement corrige un numéro déjà enregistré, et la correction reste au journal", async () => {
    const recrutement = await recruter({ numeroSerie: "DEC-FAUX" });

    const refus = await definir("caisse", recrutement.numeroAbonnement, "DEC-BON");
    expect(refus.statut).toBe(403);
    expect((await definir("caisse", recrutement.numeroAbonnement, "DEC-FAUX")).statut).toBe(200);
    expect((await definir("gerant", recrutement.numeroAbonnement, "DEC-BON")).statut).toBe(200);

    expect(materiels().map((m) => m.serie)).toEqual(["DEC-BON"]);
    const trace = db.select().from(schema.journalAudit).all().filter((j) => j.tableCible === "materiel_abonne");
    expect(trace).toHaveLength(1);
    expect(trace[0].valeurAvant).toContain("DEC-FAUX");
    expect(trace[0].valeurApres).toContain("DEC-BON");
  });

  it("refuse un numéro vide ou démesuré, déjà installé ailleurs, un abonnement résilié, inconnu ou d'une autre boutique", async () => {
    await recruter({ numeroSerie: "DEC-PRIS" });
    const recrutement = await recruter();
    const numero = recrutement.numeroAbonnement;

    expect((await definir("gerant", numero, "   ")).statut).toBe(400);
    expect((await definir("gerant", numero, 12)).statut).toBe(400);
    expect((await definir("gerant", numero, "x".repeat(101))).statut).toBe(400);
    expect((await definir("gerant", numero, "DEC-PRIS")).statut).toBe(400);
    expect((await definir("autre", numero, "DEC-X")).statut).toBe(403);
    expect((await definir("gerant", 999, "DEC-X")).statut).toBe(404);
    await reussir("gerant", "POST", `/abonnements/${numero}/resiliation`, { motif: "départ" });
    expect((await definir("gerant", numero, "DEC-X")).statut).toBe(400);
    expect(materiels().map((m) => m.serie)).toEqual(["DEC-PRIS"]);
  });

  it("un recrutement jamais payé s'annule toujours après la saisie du numéro", async () => {
    const recrutement = await recruter({ montantEncaisse: 0 });
    await definir("caisse", recrutement.numeroAbonnement, "DEC-5");

    const attente = await reussir("gerant", "GET", "/factures/en-attente");

    expect(attente).toMatchObject([{ idFacture: recrutement.idFacture, blocage: null }]);
  });
});
