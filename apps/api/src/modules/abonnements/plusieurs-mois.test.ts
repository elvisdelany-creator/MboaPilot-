import { describe, it, expect, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { calculerDateFin, decalerJour, jourDouala } from "@mboapilot/shared";
import { creerDbTest, type Db } from "../../test-utils/db.js";
import { buildApp } from "../../app.js";
import { creerUtilisateur } from "../utilisateurs/utilisateur.repository.js";
import * as schema from "../../db/schema.js";

// Constaté par la boutique : certains clients paient 6 mois, voire un an d'avance, et la caisse n'encaissait qu'une période.
const JWT_SECRET_TEST = "secret-de-test-ne-jamais-utiliser-en-prod";

let db: Db;
let app: FastifyInstance;
let jeton: string;
let idKit: number;
let idAccess: number;
let idEvasion: number;
let idOption: number;
let telephone: number;

async function appel(method: "GET" | "POST", url: string, payload?: object) {
  const reponse = await app.inject({ method, url: `/api/v1${url}`, payload, headers: { authorization: `Bearer ${jeton}` } });
  return { statut: reponse.statusCode, corps: reponse.json() };
}

async function reussir(method: "GET" | "POST", url: string, payload?: object) {
  const reponse = await appel(method, url, payload);
  if (reponse.statut >= 300) throw new Error(`${method} ${url} : ${reponse.statut} ${JSON.stringify(reponse.corps)}`);
  return reponse.corps;
}

beforeEach(async () => {
  db = creerDbTest();
  const ent = db.insert(schema.entreprise).values({ nom: "Boutique Test" }).returning().get();
  const siteId = db.insert(schema.site).values({ idEntreprise: ent.idEntreprise, nom: "Site A" }).returning().get().idSite;
  app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
  creerUtilisateur(db, { siteId, nom: "Test", prenom: "Admin", identifiant: "admin", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
  jeton = (await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { identifiant: "admin", motDePasse: "motdepasse-secret" } })).json().token;
  telephone = 677000100;

  await reussir("POST", "/catalogue/depart", { operateurs: ["canal-plus"] });
  const kit = db.select().from(schema.kit).all()[0];
  idKit = kit.idKit;
  const formules = db.select().from(schema.formule).all().filter((f) => f.idFamille === kit.idFamille).sort((a, b) => a.rang - b.rang);
  idAccess = formules[0].idFormule; // 5 000
  idEvasion = formules[1].idFormule;
  await reussir("POST", "/catalogue/kits/prix-decodeur", { idKit, idFormule: idAccess, prixDecodeur: 10000 });
  idOption = db.insert(schema.optionComplement).values({ libelle: "Option test", prix: 1000 }).returning().get().idOption;
  for (const idFormule of [idAccess, idEvasion]) db.insert(schema.formuleOptionCompat).values({ idFormule, idOption }).run();
  const apporteur = await reussir("POST", "/apporteurs", { nom: "Apporteur", tauxCommissionDefaut: 100 });
  idApporteur = apporteur.idApporteur;
  await reussir("POST", "/cloture-caisse/ouvrir", { fondOuverture: 0 });
});

let idApporteur: number;
const recruter = (extra: object = {}) =>
  reussir("POST", "/recrutements", { abonne: { nom: "Client", prenom: "Test", telephone: String(telephone++) }, idFormule: idAccess, montantEncaisse: 10_000_000, apporteurId: idApporteur, ...extra });
const abonnement = (numero: number) => db.select().from(schema.abonnement).all().find((a) => a.numeroAbonnement === numero)!;
const facture = (id: number) => db.select().from(schema.facture).all().find((f) => f.idFacture === id)!;
const lignes = (id: number) => db.select().from(schema.ligneVente).all().filter((l) => l.idFacture === id);
const prix = (idFormule: number) => db.select().from(schema.formule).all().find((f) => f.idFormule === idFormule)!.prix;

describe("recrutement pour plusieurs mois", () => {
  it("facture la formule et les options autant de fois, le matériel une seule, et couvre 6 × 30 jours", async () => {
    const resultat = await recruter({ nombrePeriodes: 6, idKit, idsOptions: [idOption] });

    const a = abonnement(resultat.numeroAbonnement);
    expect(a.dateFin).toBe(calculerDateFin(a.dateDebut, 6, "STRICT_30J"));
    expect(facture(resultat.idFacture).montantTotal).toBe(6 * 5000 + 10000 + 6 * 1000);
    expect(lignes(resultat.idFacture).map((l) => [l.quantite, l.prixApplique])).toEqual([[6, 30000], [1, 10000], [6, 6000]]);
  });

  it("calcule la commission comme pour un seul mois", async () => {
    await recruter({ nombrePeriodes: 12, idKit, idsOptions: [idOption] });

    // un mois de formule et d'option, plus le matériel : 16 000, à 10 %
    expect(db.select().from(schema.suiviCommissionCanalplus).all()).toMatchObject([{ montantCommission: 1600 }]);
  });

  it("applique la remise sur le montant de tous les mois", async () => {
    const resultat = await recruter({ nombrePeriodes: 6, remise: 8000 });

    expect(facture(resultat.idFacture).montantTotal).toBe(22000);
    expect((await appel("POST", "/recrutements", { abonne: { nom: "A", prenom: "B", telephone: "677999999" }, idFormule: idAccess, montantEncaisse: 0, nombrePeriodes: 2, remise: 10001 })).statut).toBe(400);
  });

  it.each([0, -1, 1.5, 37, "6"])("refuse un nombre de mois « %s » sans rien enregistrer", async (nombrePeriodes) => {
    const reponse = await appel("POST", "/recrutements", { abonne: { nom: "A", prenom: "B", telephone: "677999999" }, idFormule: idAccess, montantEncaisse: 0, nombrePeriodes });

    expect(reponse.statut).toBe(400);
    expect(db.select().from(schema.abonnement).all()).toHaveLength(0);
  });

  it("le reçu dit la durée vendue, et un avoir peut reprendre une partie des mois", async () => {
    const resultat = await recruter({ nombrePeriodes: 6, idsOptions: [idOption] });

    const recu = await reussir("GET", `/factures/${resultat.idFacture}/recu`);
    expect(recu.lignes).toEqual([
      { libelle: "ACCESS — 6 mois", montant: 30000 },
      { libelle: "Option test — 6 mois", montant: 6000 },
    ]);
    const [formule] = await reussir("GET", `/factures/${resultat.idFacture}/lignes`);
    const avoir = await reussir("POST", `/factures/${resultat.idFacture}/avoir`, { lignes: [{ idLigneOrigine: formule.idLigne, quantite: 2 }], restituerStock: false });
    expect(avoir.montantTotal).toBe(-10000);
  });
});

describe("réabonnement pour plusieurs mois", () => {
  it("prolonge de 12 × 30 jours à la suite de la période en cours", async () => {
    const recrutement = await recruter();
    const finActuelle = abonnement(recrutement.numeroAbonnement).dateFin;

    const resultat = await reussir("POST", `/abonnements/${recrutement.numeroAbonnement}/reabonnements`, { montantEncaisse: 60000, nombrePeriodes: 12, totalAttendu: 60000 });

    expect(abonnement(recrutement.numeroAbonnement).dateFin).toBe(calculerDateFin(decalerJour(finActuelle, 1), 12, "STRICT_30J"));
    expect(facture(resultat.idFacture).montantTotal).toBe(60000);
    expect(lignes(resultat.idFacture)).toMatchObject([{ quantite: 12, prixApplique: 60000 }]);
  });

  it("sans durée précisée, vend une période comme avant", async () => {
    const recrutement = await recruter();

    const resultat = await reussir("POST", `/abonnements/${recrutement.numeroAbonnement}/reabonnements`, { montantEncaisse: 5000 });

    expect(facture(resultat.idFacture).montantTotal).toBe(5000);
  });
});

describe("changement de formule après un paiement de plusieurs mois", () => {
  it("fait payer l'écart, options comprises, pour chaque mois non terminé, sans changer la date de fin", async () => {
    const recrutement = await recruter({ nombrePeriodes: 6 });
    const fin = abonnement(recrutement.numeroAbonnement).dateFin;
    const attendu = 6 * (prix(idEvasion) - 5000 + 1000);

    const resultat = await reussir("POST", `/abonnements/${recrutement.numeroAbonnement}/changement-formule`, { idNouvelleFormule: idEvasion, idsOptions: [idOption], montantEncaisse: attendu, totalAttendu: attendu });

    expect(facture(resultat.idFacture).montantTotal).toBe(attendu);
    expect(resultat.montantDifferentiel).toBe(6 * (prix(idEvasion) - 5000));
    expect(lignes(resultat.idFacture).map((l) => l.quantite)).toEqual([6, 6]);
    expect(abonnement(recrutement.numeroAbonnement).dateFin).toBe(fin);
  });

  it("ne compte que les mois qui restent quand une partie est écoulée", async () => {
    const recrutement = await recruter({ nombrePeriodes: 6 });
    const debut = decalerJour(jourDouala(), -75);
    db.update(schema.abonnement).set({ dateDebut: debut, dateFin: calculerDateFin(debut, 6, "STRICT_30J") }).run();
    // 75 jours écoulés sur 180 : il reste 105 jours, soit 4 mois entamés
    const resultat = await reussir("POST", `/abonnements/${recrutement.numeroAbonnement}/changement-formule`, { idNouvelleFormule: idEvasion, montantEncaisse: 0 });

    expect(facture(resultat.idFacture).montantTotal).toBe(4 * (prix(idEvasion) - 5000));
  });
});
