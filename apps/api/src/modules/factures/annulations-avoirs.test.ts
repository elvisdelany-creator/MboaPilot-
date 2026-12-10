import { numeroFactureDe } from "./numero-facture.js";
import { describe, it, expect, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { creerDbTest, type Db } from "../../test-utils/db.js";
import { buildApp } from "../../app.js";
import { creerUtilisateur } from "../utilisateurs/utilisateur.repository.js";
import * as schema from "../../db/schema.js";

// Constaté en test « annulations et avoirs » : une ligne citée deux fois dans un avoir était créditée et remboursée deux fois ; un
// abonnement résilié acceptait un échange de matériel ; un recrutement jamais payé puis résilié ne s'annulait plus (l'encaisser créait une
// commission) ; un recrutement remboursé par avoir laissait l'abonnement actif et la commission due, sans le dire.
const JWT_SECRET_TEST = "secret-de-test-ne-jamais-utiliser-en-prod";

let db: Db;
let app: FastifyInstance;
let jetons: Record<"gerant" | "caisse", string>;
let idCable: number;
let idDecodeur: number;
let idKit: number;
let idFormule: number;
let idApporteur: number;
let telephone: number;

async function appel(qui: "gerant" | "caisse", method: "GET" | "POST" | "DELETE", url: string, payload?: object) {
  const reponse = await app.inject({ method, url: `/api/v1${url}`, payload, headers: { authorization: `Bearer ${jetons[qui]}` } });
  return { statut: reponse.statusCode, corps: reponse.json() };
}

async function reussir(qui: "gerant" | "caisse", method: "GET" | "POST" | "DELETE", url: string, payload?: object) {
  const reponse = await appel(qui, method, url, payload);
  if (reponse.statut >= 300) throw new Error(`${method} ${url} : ${reponse.statut} ${JSON.stringify(reponse.corps)}`);
  return reponse.corps;
}

beforeEach(async () => {
  db = creerDbTest();
  const ent = db.insert(schema.entreprise).values({ nom: "Boutique Test" }).returning().get();
  const siteId = db.insert(schema.site).values({ idEntreprise: ent.idEntreprise, nom: "Site A" }).returning().get().idSite;
  app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
  const comptes = { admin: "ADMINISTRATEUR", gerant: "GERANT", caisse: "CAISSIER" } as const;
  const tous: Record<string, string> = {};
  for (const [identifiant, role] of Object.entries(comptes)) {
    creerUtilisateur(db, { siteId, nom: "Test", prenom: identifiant, identifiant, motDePasse: "motdepasse-secret", role });
    tous[identifiant] = (await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { identifiant, motDePasse: "motdepasse-secret" } })).json().token;
  }
  jetons = { gerant: tous.admin, caisse: tous.caisse };
  telephone = 677000100;

  await reussir("gerant", "POST", "/catalogue/depart", { operateurs: ["canal-plus"] });
  const kit = db.select().from(schema.kit).all()[0];
  idKit = kit.idKit;
  idFormule = db.select().from(schema.formule).all().filter((f) => f.idFamille === kit.idFamille).sort((a, b) => a.rang - b.rang)[0].idFormule;
  await reussir("gerant", "POST", "/catalogue/kits/prix-decodeur", { idKit, idFormule, prixDecodeur: 10000 });
  const article = async (libelle: string, prixVente: number) => {
    const id = (await reussir("gerant", "POST", "/produits", { type: "BIEN", libelle, prixVente, coutRevient: prixVente / 2, suiviStock: true, seuilAlerte: 1 })).idProduit as number;
    await reussir("gerant", "POST", "/stock/achats", { idProduit: id, quantite: 10, coutUnitaire: prixVente / 2 });
    return id;
  };
  idDecodeur = await article("Décodeur HD", 20000);
  idCable = await article("Câble HDMI", 3000);
  await reussir("gerant", "POST", "/catalogue/kits/composants", { idKit, idProduit: idDecodeur, quantite: 1 });
  idApporteur = (await reussir("gerant", "POST", "/apporteurs", { nom: "Apporteur Mbarga", tauxCommissionDefaut: 100 })).idApporteur;
  await reussir("caisse", "POST", "/cloture-caisse/ouvrir", { fondOuverture: 10000 });
});

const stock = (idProduit: number) => db.select().from(schema.produit).all().find((p) => p.idProduit === idProduit)!.quantiteStock;
const lignes = async (idFacture: number) => (await reussir("gerant", "GET", `/factures/${idFacture}/lignes`)) as { idLigne: number; quantite: number; abonnementRecrute: number | null; commissionEnCours: boolean }[];
const toutCrediter = async (idFacture: number) => (await lignes(idFacture)).map((l) => ({ idLigneOrigine: l.idLigne, quantite: l.quantite }));
const recruter = (numeroSerie: string, montantEncaisse = 1000000) =>
  reussir("caisse", "POST", "/recrutements", { abonne: { nom: "Client", prenom: numeroSerie, telephone: String(telephone++) }, idFormule, idKit, numeroSerie, montantEncaisse, apporteurId: idApporteur });
const resilier = (numeroAbonnement: number) => reussir("gerant", "POST", `/abonnements/${numeroAbonnement}/resiliation`, { motif: "demande du client" });
const commissions = () => db.select().from(schema.suiviCommissionCanalplus).all();
const statutAbonnement = (numero: number) => db.select().from(schema.abonnement).all().find((a) => a.numeroAbonnement === numero)?.statut;

describe("avoir : une ligne n'est citée qu'une fois", () => {
  it("refuse la même ligne deux fois, sans avoir, ni remboursement, ni retour en stock", async () => {
    const vente = await reussir("caisse", "POST", "/ventes", { lignes: [{ idProduit: idCable, quantite: 2 }], montantEncaisse: 6000 });
    const [ligne] = await lignes(vente.idFacture);
    const citation = { idLigneOrigine: ligne.idLigne, quantite: 2 };

    const reponse = await appel("gerant", "POST", `/factures/${vente.idFacture}/avoir`, { lignes: [citation, citation], restituerStock: true, remboursement: { mode: "CASH" } });

    expect(reponse.statut).toBe(400);
    expect(reponse.corps.erreur).toContain("Câble HDMI");
    expect(db.select().from(schema.facture).all()).toHaveLength(1);
    expect(db.select().from(schema.paiement).all()).toHaveLength(1);
    expect(stock(idCable)).toBe(8);
  });
});

describe("échange de matériel d'un abonnement résilié", () => {
  it("est refusé, sans facture ni sortie de stock", async () => {
    const recrutement = await recruter("SN-1");
    await resilier(recrutement.numeroAbonnement);
    const facturesAvant = db.select().from(schema.facture).all().length;

    const reponse = await appel("caisse", "POST", `/abonnements/${recrutement.numeroAbonnement}/echange-materiel`, { idProduit: idDecodeur, typeMateriel: "DECODEUR", numeroSerie: "SN-2", sousGarantie: false, motif: "panne", montantEncaisse: 20000 });

    expect(reponse.statut).toBe(400);
    expect(reponse.corps.erreur).toContain("résilié");
    expect(db.select().from(schema.facture).all()).toHaveLength(facturesAvant);
    expect(stock(idDecodeur)).toBe(9);
  });
});

describe("recrutement jamais payé puis résilié", () => {
  it("s'annule : le décodeur revient en stock, la vente et l'abonnement disparaissent, aucune commission", async () => {
    const recrutement = await recruter("SN-1", 0);
    await resilier(recrutement.numeroAbonnement);

    const attente = await reussir("gerant", "GET", "/factures/en-attente");
    expect(attente).toMatchObject([{ idFacture: recrutement.idFacture, blocage: null }]);
    await reussir("gerant", "DELETE", `/factures/${recrutement.idFacture}/en-attente`);

    expect(stock(idDecodeur)).toBe(10);
    expect(statutAbonnement(recrutement.numeroAbonnement)).toBeUndefined();
    expect(commissions()).toHaveLength(0);
    expect(db.select().from(schema.commissionCanalplusEnAttente).all()).toHaveLength(0);
  });

  it("encaissé quand même, ne crée aucune commission", async () => {
    const recrutement = await recruter("SN-1", 0);
    await resilier(recrutement.numeroAbonnement);

    await reussir("caisse", "POST", `/factures/${recrutement.idFacture}/paiements`, { montant: 15000, mode: "CASH" });

    expect(commissions()).toHaveLength(0);
    expect(db.select().from(schema.commissionCanalplusEnAttente).all()).toHaveLength(0);
  });

  it("redevenu impayé puis résilié, sa commission est perdue même après la période probatoire", async () => {
    const recrutement = await recruter("SN-1");
    const paiement = db.select().from(schema.paiement).all()[0];
    await reussir("gerant", "DELETE", `/paiements/${paiement.idPaiement}`);
    db.update(schema.suiviCommissionCanalplus).set({ dateFinProbatoire: "2020-01-01" }).run();

    await resilier(recrutement.numeroAbonnement);
    await reussir("caisse", "POST", `/factures/${recrutement.idFacture}/paiements`, { montant: 15000, mode: "CASH" });

    expect(commissions()).toMatchObject([{ statut: "ANNULEE" }]);
  });
});

describe("avoir sur la vente d'un recrutement", () => {
  it("les lignes disent quel abonnement actif cette vente a ouvert et si sa commission court encore", async () => {
    const recrutement = await recruter("SN-1");
    const vente = await reussir("caisse", "POST", "/ventes", { lignes: [{ idProduit: idCable, quantite: 1 }], montantEncaisse: 3000 });

    for (const ligne of await lignes(recrutement.idFacture)) expect(ligne).toMatchObject({ abonnementRecrute: recrutement.numeroAbonnement, commissionEnCours: true });
    expect(await lignes(vente.idFacture)).toMatchObject([{ abonnementRecrute: null, commissionEnCours: false }]);
    await resilier(recrutement.numeroAbonnement);
    for (const ligne of await lignes(recrutement.idFacture)) expect(ligne).toMatchObject({ abonnementRecrute: null, commissionEnCours: false });
  });

  it("sans demande, l'abonnement reste actif et sa commission court", async () => {
    const recrutement = await recruter("SN-1");

    const avoir = await reussir("gerant", "POST", `/factures/${recrutement.idFacture}/avoir`, { lignes: await toutCrediter(recrutement.idFacture), restituerStock: true });

    expect(avoir).toMatchObject({ abonnementResilie: null, commissionAnnulee: false });
    expect(statutAbonnement(recrutement.numeroAbonnement)).toBe("ACTIF");
    expect(commissions()).toMatchObject([{ statut: "EN_COURS" }]);
  });

  it("résilie l'abonnement à la demande : commission annulée, numéro de série de nouveau libre", async () => {
    const recrutement = await recruter("SN-1");

    const avoir = await reussir("gerant", "POST", `/factures/${recrutement.idFacture}/avoir`, { lignes: await toutCrediter(recrutement.idFacture), restituerStock: true, resilierAbonnement: true, remboursement: { mode: "CASH" } });

    expect(avoir).toMatchObject({ abonnementResilie: recrutement.numeroAbonnement, commissionAnnulee: true, montantRembourse: 15000 });
    expect(statutAbonnement(recrutement.numeroAbonnement)).toBe("RESILIE");
    expect(commissions()).toMatchObject([{ statut: "ANNULEE" }]);
    expect(db.select().from(schema.historiqueAbonnement).all().at(-1)!.motif).toContain(`avoir n° ${numeroFactureDe(db, avoir.idFactureAvoir)}`);
    await recruter("SN-1");
  });

  it("refuse de résilier depuis une vente qui n'a ouvert aucun abonnement, sans créer l'avoir", async () => {
    const vente = await reussir("caisse", "POST", "/ventes", { lignes: [{ idProduit: idCable, quantite: 1 }], montantEncaisse: 3000 });

    const reponse = await appel("gerant", "POST", `/factures/${vente.idFacture}/avoir`, { lignes: await toutCrediter(vente.idFacture), restituerStock: true, resilierAbonnement: true });

    expect(reponse.statut).toBe(400);
    expect(db.select().from(schema.facture).all()).toHaveLength(1);
    expect(stock(idCable)).toBe(9);
  });
});
