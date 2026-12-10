import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import { soldeTotalDu } from "@mboapilot/shared";
import { creerDbTest, type Db } from "../../test-utils/db.js";
import * as schema from "../../db/schema.js";
import { buildApp } from "../../app.js";
import { creerUtilisateur } from "../utilisateurs/utilisateur.repository.js";
import { executerJobQuotidien } from "../jobs/job-quotidien.service.js";
import { revaliderLicence } from "../licence/licence.service.js";
import { construireEtatVentes } from "../etats/etat-ventes.service.js";
import { rendreEtatPdf } from "../etats/etat-pdf.js";

// Test grandeur nature « cohérence des chiffres » : une semaine d'activité comparée à des comptes tenus à part a montré qu'un mois terminé
// changeait après coup, qu'une commission pouvait être due sur une vente jamais payée, et que des documents anciens ou des avoirs portaient de
// mauvais montants, de mauvaises familles ou de mauvais noms.

let db: Db;
let app: ReturnType<typeof buildApp>;
let token: string;
let idAdmin: number;

// horloge unique pour le serveur (Date) et pour les valeurs par défaut des tables (datetime('now'))
async function aller(instant: string) {
  vi.setSystemTime(new Date(instant));
  revaliderLicence(db, new Date().toISOString());
  token = (await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { identifiant: "admin", motDePasse: "Essai-Chiffres-1" } })).json().token;
}

async function appel(method: "GET" | "POST" | "PATCH" | "DELETE", url: string, corps?: object) {
  const r = await app.inject({ method, url: `/api/v1${url}`, payload: corps, headers: { authorization: `Bearer ${token}` } });
  let b: any;
  try {
    b = r.json();
  } catch {
    b = r.body;
  }
  return { code: r.statusCode, b };
}
async function reussi(method: "GET" | "POST" | "PATCH" | "DELETE", url: string, corps?: object): Promise<any> {
  const r = await appel(method, url, corps);
  expect(r.code, `${method} ${url} : ${r.b?.erreur ?? ""}`).toBeLessThan(300);
  return r.b;
}

let cable: number;
let telecommande: number;
let access: { idFormule: number; prix: number };
let evasion: { idFormule: number; prix: number };
let idKit: number;
let option: { idOption: number; prix: number };
let idApporteur: number;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  db = creerDbTest();
  db.$client.function("datetime", { varargs: true }, () => new Date().toISOString().replace("T", " ").slice(0, 19));
  vi.setSystemTime(new Date("2026-10-01T08:00:00Z"));
  const ent = db.insert(schema.entreprise).values({ nom: "Boutique", tauxTva: 1925 }).returning().get();
  const siteId = db.insert(schema.site).values({ idEntreprise: ent.idEntreprise, nom: "Akwa" }).returning().get().idSite;
  idAdmin = creerUtilisateur(db, { siteId, nom: "Admin", prenom: "Ada", identifiant: "admin", motDePasse: "Essai-Chiffres-1", role: "ADMINISTRATEUR" }).idUser;
  app = buildApp(db, { jwtSecret: "secret-test", mobileMoneyActif: true, fournisseurPaiementMobile: { initier: async () => ({ referenceFournisseur: "OM-1" }), consulterStatut: async () => "REUSSIE" } });
  await aller("2026-10-01T08:00:00Z");

  const idFamille = db.insert(schema.familleAbonnement).values({ libelle: "CANAL+" }).returning().get().idFamille;
  access = db.insert(schema.formule).values({ idFamille, libelle: "ACCESS", prix: 5000, rang: 1 }).returning().get();
  evasion = db.insert(schema.formule).values({ idFamille, libelle: "EVASION", prix: 10500, rang: 2 }).returning().get();
  idKit = db.insert(schema.kit).values({ idFamille, libelle: "KIT GLOBALZ", reglePrix: "PRIX_FIXE", prixFixe: 15000 }).returning().get().idKit; // formule comprise
  option = db.insert(schema.optionComplement).values({ libelle: "Option English Plus", prix: 5000 }).returning().get();
  db.insert(schema.formuleOptionCompat).values({ idFormule: access.idFormule, idOption: option.idOption }).run();
  cable = (await reussi("POST", "/produits", { type: "BIEN", libelle: "Câble HDMI", prixVente: 2500, coutRevient: 1000, suiviStock: true })).idProduit;
  telecommande = (await reussi("POST", "/produits", { type: "BIEN", libelle: "Télécommande", prixVente: 3000, coutRevient: 1200, suiviStock: true })).idProduit;
  for (const idProduit of [cable, telecommande]) await reussi("POST", "/stock/achats", { idProduit, quantite: 50, coutUnitaire: 1000 });
  idApporteur = (await reussi("POST", "/apporteurs", { nom: "Apporteur", tauxCommissionDefaut: 100 })).idApporteur;
});

afterEach(async () => {
  await app.close();
  vi.useRealTimers();
});

// --- outils de lecture ---------------------------------------------------------------------------------------------------------------------
const ca = async (jour: string) => (await reussi("GET", `/tableau-bord/indicateurs?aujourdHui=${jour}`)).chiffreAffairesJour as number;
const encaissements = async (jour: string) => (await reussi("GET", `/tableau-bord/encaissements-jour?aujourdHui=${jour}`)).reduce((s: number, l: any) => s + l.total, 0) as number;
async function etat(du: string, au: string) {
  const e = await reussi("GET", `/etats/ventes?du=${du}&au=${au}`);
  const section = (titre: string) => e.sections.find((s: any) => s.titre === titre);
  return {
    totaux: Object.fromEntries(section("Totaux de la période").lignes) as Record<string, number>,
    familles: Object.fromEntries(section("Répartition par famille d'activité").lignes.filter((l: any) => l[1] !== 0)) as Record<string, number>,
    parJour: section("Récapitulatif par jour").lignes as (string | number)[][],
    detail: section("Détail facture par facture").lignes as (string | number)[][],
  };
}
// [date, n° facture, type, …, détail, total TTC, TVA, HT, encaissé, reste]
async function journal(du: string, au: string) {
  const csv = (await reussi("GET", `/export-comptable/ventes?du=${du}&au=${au}`)) as string;
  return csv.replace(/^﻿/, "").trim().split(/\r?\n/).slice(1).map((l) => {
    const c = l.split(";");
    // la colonne porte le numéro « MMAA-rang » : on revient à l'identifiant pour comparer
    return { date: c[0], idFacture: db.select().from(schema.facture).where(eq(schema.facture.numero, c[1])).get()!.idFacture, type: c[2], detail: c[6], ttc: Number(c[7]), tva: Number(c[8]), encaisse: Number(c[10]), reste: Number(c[11]) };
  });
}
const ventilation = async (jour: string) =>
  Object.fromEntries((await reussi("GET", `/tableau-bord/ventilation-ca?aujourdHui=${jour}`)).filter((l: any) => l.montant !== 0).map((l: any) => [l.libelle, l.montant]));
const paiementsDe = (idFacture: number) => db.select().from(schema.paiement).where(eq(schema.paiement.idFacture, idFacture)).all();
const factureDe = (idFacture: number) => db.select().from(schema.facture).where(eq(schema.facture.idFacture, idFacture)).get()!;
const annuler = (idPaiement: number) => appel("DELETE", `/paiements/${idPaiement}?userId=${idAdmin}`);
const vendre = (idProduit: number, quantite: number, montantEncaisse: number, extra: object = {}) =>
  reussi("POST", "/ventes", { lignes: [{ idProduit, quantite }], montantEncaisse, ...extra });
const stock = (idProduit: number) => db.select().from(schema.produit).where(eq(schema.produit.idProduit, idProduit)).get()!.quantiteStock;
const attente = async () => (await reussi("GET", "/factures/en-attente")) as any[];

let numeroClient = 0;
async function recruter(extra: Record<string, unknown> = {}) {
  numeroClient += 1;
  const r = await reussi("POST", "/recrutements", {
    aujourdHui: new Date().toISOString().slice(0, 10),
    abonne: { nom: `Client${numeroClient}`, prenom: "Essai", telephone: `67700${String(numeroClient).padStart(4, "0")}` },
    idFormule: access.idFormule,
    idKit,
    numeroSerie: `SN-${numeroClient}`,
    montantEncaisse: 15000,
    apporteurId: idApporteur,
    ...extra,
  });
  return { idFacture: r.idFacture as number, numeroAbonnement: r.numeroAbonnement as number, idAbonne: factureDe(r.idFacture).idAbonne! };
}
const abonnementDe = (numeroAbonnement: number) => db.select().from(schema.abonnement).where(eq(schema.abonnement.numeroAbonnement, numeroAbonnement)).get();
const commissions = (numeroAbonnement: number) =>
  db.select().from(schema.suiviCommissionCanalplus).where(eq(schema.suiviCommissionCanalplus.numeroAbonnement, numeroAbonnement)).all();
const ficheApporteur = () => reussi("GET", `/apporteurs/${idApporteur}/fiche`);
const solde = async (idAbonne: number) => {
  const fiche = await reussi("GET", `/abonnes/${idAbonne}/fiche-360`);
  return soldeTotalDu(fiche.factures, fiche.paiements);
};

// =============================================================================================================================================
describe("une vente compte le jour où elle est validée, et le passé ne change plus", () => {
  it("une vente encaissée plus tard compte le jour de l'encaissement, partout", async () => {
    await aller("2026-10-31T10:00:00Z");
    const v = await vendre(cable, 2, 0, { paiementMobileDiffere: true });
    await aller("2026-11-01T09:00:00Z");
    await reussi("POST", `/factures/${v.idFacture}/paiements`, { montant: 5000 });

    expect(await ca("2026-10-31")).toBe(0);
    expect(await ca("2026-11-01")).toBe(5000);
    expect((await etat("2026-10-01", "2026-10-31")).totaux["Total TTC (net des avoirs)"]).toBe(0);
    expect(await journal("2026-11-01", "2026-11-01")).toMatchObject([{ date: "01/11/2026", idFacture: v.idFacture, type: "Vente", ttc: 5000, encaisse: 5000, reste: 0 }]);
    const courbe = await reussi("GET", "/tableau-bord/evolution-ca?aujourdHui=2026-11-01&jours=7");
    expect(courbe.filter((p: any) => p.montant !== 0)).toEqual([{ date: "2026-11-01", montant: 5000 }]);
    expect(await ventilation("2026-11-01")).toEqual({ "Produits & Services": 5000 });
  });

  it("annuler un encaissement d'un jour passé : le jour passé ne bouge pas, l'annulation s'inscrit aujourd'hui", async () => {
    await aller("2026-10-31T10:00:00Z");
    const v = await vendre(cable, 1, 2500);
    const avant = { etat: await etat("2026-10-01", "2026-10-31"), journal: await journal("2026-10-01", "2026-10-31") };
    const [original] = paiementsDe(v.idFacture);

    await aller("2026-11-03T09:00:00Z");
    expect((await annuler(original.idPaiement)).code).toBe(200);

    const octobre = await etat("2026-10-01", "2026-10-31");
    expect(octobre.totaux["Total TTC (net des avoirs)"]).toBe(2500);
    expect(octobre.totaux["dont TVA"]).toBe(avant.etat.totaux["dont TVA"]);
    expect(octobre.totaux["Encaissé sur la période"]).toBe(2500);
    expect(octobre.familles).toEqual(avant.etat.familles);
    expect((await journal("2026-10-01", "2026-10-31")).map((l) => [l.date, l.type, l.ttc])).toEqual(avant.journal.map((l) => [l.date, l.type, l.ttc]));
    expect(await ca("2026-10-31")).toBe(2500);
    expect(await encaissements("2026-10-31")).toBe(2500);

    expect(await ca("2026-11-03")).toBe(-2500);
    expect(await encaissements("2026-11-03")).toBe(-2500);
    expect(await journal("2026-11-03", "2026-11-03")).toMatchObject([{ idFacture: v.idFacture, type: "Annulation", ttc: -2500, encaisse: 0, reste: 0 }]);
    const novembre = await etat("2026-11-03", "2026-11-03");
    expect(novembre.totaux["Total TTC (net des avoirs)"]).toBe(-2500);
    expect(novembre.familles).toEqual({ "Produits & Services": -2500 });
    expect((await reussi("GET", "/tableau-bord/marge-par-article?aujourdHui=2026-11-03"))[0]).toMatchObject({ quantiteVendue: -1, margeEstimee: -1500 });
    // sur le PDF, le mot tient sur une ligne : pdfkit l'écrit d'un seul tenant (texte en hexadécimal)
    const siteId = db.select().from(schema.site).get()!.idSite;
    const pdf = await rendreEtatPdf(construireEtatVentes(db, siteId, { du: "2026-10-31", au: "2026-11-03" }), { compresser: false });
    const mots = pdf
      .toString("latin1")
      .split("\n")
      .filter((l) => /(Tj|TJ)\s*$/.test(l))
      .map((l) => [...l.matchAll(/<([0-9a-fA-F]+)>/g)].map((h) => Buffer.from(h[1], "hex").toString("latin1")).join(""));
    expect(mots).toContain("Annulation");
  });

  it("garde l'encaissement annulé et son annulation, liés l'un à l'autre", async () => {
    const v = await vendre(cable, 1, 2500);
    const [original] = paiementsDe(v.idFacture);
    await aller("2026-10-02T09:00:00Z");
    await annuler(original.idPaiement);

    const [garde, contre] = paiementsDe(v.idFacture);
    expect(garde).toEqual(original);
    expect(contre).toMatchObject({ montant: -2500, mode: "CASH", annulationDe: original.idPaiement, datePaiement: "2026-10-02 09:00:00" });
    const csv = (await reussi("GET", "/export-comptable/encaissements?du=2026-10-02&au=2026-10-02")) as string;
    expect(csv).toContain(`Annulation de l'encaissement n° ${original.idPaiement}`);
  });

  it("ne s'annule ni deux fois, ni en annulant l'annulation", async () => {
    const v = await vendre(cable, 1, 2500);
    const [original] = paiementsDe(v.idFacture);
    await annuler(original.idPaiement);
    const contre = paiementsDe(v.idFacture)[1];

    expect((await annuler(original.idPaiement)).b.erreur).toMatch(/déjà été annulé/);
    expect((await annuler(contre.idPaiement)).b.erreur).toMatch(/annulation ne s'annule pas/);
    expect(paiementsDe(v.idFacture)).toHaveLength(2);
  });

  it("corriger le mode de paiement le même jour laisse une seule ligne de vente au journal", async () => {
    const v = await vendre(cable, 1, 2500);
    await annuler(paiementsDe(v.idFacture)[0].idPaiement);
    await reussi("POST", `/factures/${v.idFacture}/paiements`, { montant: 2500, modePaiement: "CHEQUE", banque: "Afriland", numeroCheque: "1", titulaireCheque: "T", dateCheque: "2026-10-01" });

    expect(await journal("2026-10-01", "2026-10-01")).toMatchObject([{ type: "Vente", ttc: 2500, encaisse: 2500, reste: 0 }]);
    expect(await ca("2026-10-01")).toBe(2500);
    expect(await encaissements("2026-10-01")).toBe(2500);
  });

  it("annulé un jour, encaissé de nouveau un autre : trois écritures, total juste, « encaissé » compté une seule fois", async () => {
    const v = await vendre(cable, 1, 2500);
    await aller("2026-10-02T09:00:00Z");
    await annuler(paiementsDe(v.idFacture)[0].idPaiement);
    await aller("2026-10-03T09:00:00Z");
    await reussi("POST", `/factures/${v.idFacture}/paiements`, { montant: 2500 });

    const lignes = await journal("2026-10-01", "2026-10-03");
    expect(lignes.map((l) => [l.date, l.type, l.ttc, l.encaisse, l.reste])).toEqual([
      ["01/10/2026", "Vente", 2500, 0, 0],
      ["02/10/2026", "Annulation", -2500, 0, 0],
      ["03/10/2026", "Vente", 2500, 2500, 0],
    ]);
    const complet = await etat("2026-10-01", "2026-10-03");
    expect(complet.totaux["Total TTC (net des avoirs)"]).toBe(2500);
    expect(complet.parJour.map((l) => [l[0], l[1], l[3]])).toEqual([["2026-10-01", 1, 2500], ["2026-10-02", -1, -2500], ["2026-10-03", 1, 2500]]);
    const apercu = await reussi("GET", "/export-comptable/apercu?du=2026-10-01&au=2026-10-03");
    expect(apercu.ventes).toMatchObject({ nombre: 3, totalTtc: 2500 });
  });

  it("une vente déjà corrigée par un avoir reste validée quand on annule son encaissement", async () => {
    const v = await vendre(telecommande, 2, 3000, { nouvelAbonne: { nom: "Kamga", prenom: "Boris", telephone: "677999001" } });
    const lignes = await reussi("GET", `/factures/${v.idFacture}/lignes`);
    await reussi("POST", `/factures/${v.idFacture}/avoir`, { lignes: [{ idLigneOrigine: lignes[0].idLigne, quantite: 1 }], restituerStock: true, userId: idAdmin });

    const r = await annuler(paiementsDe(v.idFacture)[0].idPaiement);

    expect(r.b.statutFacture).toBe("VALIDEE");
    expect(await ca("2026-10-01")).toBe(3000);
  });

  it("la clôture du jour compte l'argent rendu par une annulation", async () => {
    const v = await vendre(cable, 1, 2500);
    const veille = await reussi("POST", "/cloture-caisse/ouvrir", { fondOuverture: 10000 });
    await reussi("POST", `/cloture-caisse/${veille.idCloture}/fermer`, { comptages: [{ mode: "CASH", montantCompte: 12500 }] });
    await aller("2026-10-02T08:00:00Z");
    const ouverte = await reussi("POST", "/cloture-caisse/ouvrir", { fondOuverture: 10000 });
    await annuler(paiementsDe(v.idFacture)[0].idPaiement);

    const fermee = await reussi("POST", `/cloture-caisse/${ouverte.idCloture}/fermer`, { comptages: [{ mode: "CASH", montantCompte: 7500 }] });

    expect(fermee.comptages.find((c: any) => c.mode === "CASH")).toMatchObject({ montantTheorique: 7500, ecart: 0 });
  });

  it("un virement annulé ne reste pas à rapprocher", async () => {
    const v = await vendre(cable, 1, 2500, { modePaiement: "VIREMENT", banque: "UBA", referenceVirement: "V-1" });
    const [original] = paiementsDe(v.idFacture);
    await annuler(original.idPaiement);

    expect((await reussi("GET", "/paiements/a-rapprocher")).total).toBe(0);
    for (const p of paiementsDe(v.idFacture)) {
      expect((await appel("PATCH", `/paiements/${p.idPaiement}/rapprochement`)).b.erreur).toMatch(/annul/);
    }
  });

  it("annuler la vente en attente d'un jour passé : stock rendu, facture conservée comme annulée, passé intact", async () => {
    const client = await vendre(cable, 1, 2500, { nouvelAbonne: { nom: "Ngo", prenom: "Aline", telephone: "677999000" } });
    const idAbonne = factureDe(client.idFacture).idAbonne!;
    await aller("2026-10-02T09:00:00Z");
    await annuler(paiementsDe(client.idFacture)[0].idPaiement);
    expect(stock(cable)).toBe(49);
    expect((await attente()).map((a) => a.idFacture)).toEqual([client.idFacture]);

    await reussi("DELETE", `/factures/${client.idFacture}/en-attente`);

    expect(stock(cable)).toBe(50);
    expect(factureDe(client.idFacture).annuleeLe).toBe("2026-10-02 09:00:00");
    expect(await attente()).toEqual([]);
    expect(await solde(idAbonne)).toBe(0);
    expect(await ca("2026-10-01")).toBe(2500);
    expect(await ca("2026-10-02")).toBe(-2500);
    expect((await journal("2026-10-01", "2026-10-02")).map((l) => [l.date, l.type, l.detail])).toEqual([
      ["01/10/2026", "Vente", "1 × Câble HDMI"],
      ["02/10/2026", "Annulation", "1 × Câble HDMI"],
    ]);
    expect((await appel("POST", `/factures/${client.idFacture}/paiements`, { montant: 2500 })).b.erreur).toMatch(/annulée/);
    expect((await appel("POST", "/paiements-mobiles", { idFacture: client.idFacture, numeroTelephone: "677999000", montant: 2500, parcours: "PUSH_MARCHAND" })).b.erreur).toMatch(/annulée/);
    expect((await appel("DELETE", `/factures/${client.idFacture}/en-attente`)).b.erreur).toMatch(/déjà annulée/);
    const verification = await app.inject({ method: "GET", url: `/api/v1/verification/factures/${client.idFacture}/${client.jetonVerification}` });
    expect(verification.json().facture).toMatchObject({ annulee: true });
  });

  it("la liste des ventes en attente dit si la facture restera dans les comptes (la confirmation à l'écran en dépend)", async () => {
    const jamais = await vendre(cable, 1, 0, { paiementMobileDiffere: true });
    const reprise = await vendre(cable, 1, 2500);
    await annuler(paiementsDe(reprise.idFacture)[0].idPaiement);

    expect((await attente()).map((a) => [a.idFacture, a.resteAuxComptes])).toEqual([
      [reprise.idFacture, true],
      [jamais.idFacture, false],
    ]);
  });

  it("une vente jamais validée s'efface toujours en entier, comme avant", async () => {
    const v = await vendre(cable, 1, 0, { paiementMobileDiffere: true });
    await reussi("DELETE", `/factures/${v.idFacture}/en-attente`);

    expect(db.select().from(schema.facture).where(eq(schema.facture.idFacture, v.idFacture)).get()).toBeUndefined();
    expect(stock(cable)).toBe(50);
  });
});

// =============================================================================================================================================
describe("aucune commission sur un recrutement qui n'est plus payé", () => {
  const apresProbation = async (numeroAbonnement: number) => {
    // le client reste abonné pendant toute la période probatoire
    db.update(schema.abonnement).set({ dateFin: "2027-12-31" }).where(eq(schema.abonnement.numeroAbonnement, numeroAbonnement)).run();
    await aller("2027-03-01T08:00:00Z");
    executerJobQuotidien(db, "2027-03-01");
  };

  it("l'encaissement annulé suspend la commission : ni suivie, ni confirmée, ni à régler", async () => {
    const r = await recruter();
    expect(commissions(r.numeroAbonnement)).toMatchObject([{ statut: "EN_COURS", montantCommission: 1500 }]);

    await annuler(paiementsDe(r.idFacture)[0].idPaiement);

    expect(commissions(r.numeroAbonnement)).toMatchObject([{ suspendue: 1 }]);
    expect(await reussi("GET", "/tableau-bord/commissions-canalplus")).toEqual([]);
    // la période probatoire se poursuit, mais rien n'est dû
    await apresProbation(r.numeroAbonnement);
    expect(commissions(r.numeroAbonnement)).toMatchObject([{ statut: "CONFIRMEE", suspendue: 1 }]);
    const fiche = await ficheApporteur();
    expect(fiche).toMatchObject({ montantCommissionConfirmee: 0, soldeCommissionDu: 0 });
    expect((await appel("POST", `/apporteurs/${idApporteur}/reglements`, { montant: 1500, modePaiement: "CASH" })).b.erreur).toMatch(/dépasse le solde/);
  });

  it("une commission déjà confirmée est suspendue aussi, puis revient confirmée avec le nouvel encaissement", async () => {
    const r = await recruter();
    await apresProbation(r.numeroAbonnement);
    expect((await ficheApporteur()).soldeCommissionDu).toBe(1500);

    await annuler(paiementsDe(r.idFacture)[0].idPaiement);
    expect((await ficheApporteur()).soldeCommissionDu).toBe(0);
    await reussi("POST", `/factures/${r.idFacture}/paiements`, { montant: 15000 });

    expect(commissions(r.numeroAbonnement)).toMatchObject([{ statut: "CONFIRMEE", montantCommission: 1500, suspendue: 0 }]);
    expect((await ficheApporteur()).soldeCommissionDu).toBe(1500);
  });

  it("annuler l'encaissement d'un réabonnement ne touche pas à la commission du recrutement payé", async () => {
    const r = await recruter();
    const re = await reussi("POST", `/abonnements/${r.numeroAbonnement}/reabonnements`, { aujourdHui: "2026-10-01", montantEncaisse: 5000 });

    await annuler(paiementsDe(re.idFacture)[0].idPaiement);

    expect(commissions(r.numeroAbonnement)).toMatchObject([{ statut: "EN_COURS", suspendue: 0 }]);
  });

  it("un recrutement dont le paiement mobile a échoué, réglé ensuite en espèces, ouvre bien sa commission", async () => {
    const r = await recruter({ montantEncaisse: 0, paiementMobileDiffere: true });
    expect(commissions(r.numeroAbonnement)).toEqual([]);

    await reussi("POST", `/factures/${r.idFacture}/paiements`, { montant: 15000 });

    expect(commissions(r.numeroAbonnement)).toMatchObject([{ statut: "EN_COURS", montantCommission: 1500 }]);
  });

  it("le recrutement redevenu impayé figure dans les ventes en attente et peut s'annuler", async () => {
    const r = await recruter();
    await annuler(paiementsDe(r.idFacture)[0].idPaiement);

    expect(await attente()).toMatchObject([{ idFacture: r.idFacture, type: "ABONNEMENT", blocage: null }]);
    await reussi("DELETE", `/factures/${r.idFacture}/en-attente`);

    expect(abonnementDe(r.numeroAbonnement)).toBeUndefined();
    expect(factureDe(r.idFacture).annuleeLe).not.toBeNull();
    expect(await solde(r.idAbonne)).toBe(0);
    // les écritures de la vente restent lisibles, sous les noms vendus
    expect((await journal("2026-10-01", "2026-10-01")).length).toBe(0); // vendu et annulé le même jour : rien à compter
  });

  it("le recrutement d'un jour passé, annulé ensuite, reste au journal sous les noms vendus", async () => {
    const r = await recruter({ idsOptions: [option.idOption], montantEncaisse: 20000 });
    await aller("2026-10-02T09:00:00Z");
    await annuler(paiementsDe(r.idFacture)[0].idPaiement);
    await reussi("DELETE", `/factures/${r.idFacture}/en-attente`);

    expect((await journal("2026-10-01", "2026-10-02")).map((l) => [l.type, l.detail, l.ttc])).toEqual([
      ["Vente", "1 × ACCESS + 1 × KIT GLOBALZ + 1 × Option English Plus", 20000],
      ["Annulation", "1 × ACCESS + 1 × KIT GLOBALZ + 1 × Option English Plus", -20000],
    ]);
    expect((await etat("2026-10-01", "2026-10-01")).familles).toEqual({ "CANAL+": 20000 });
    expect((await etat("2026-10-02", "2026-10-02")).familles).toEqual({ "CANAL+": -20000 });
  });

  it("le réabonnement redevenu impayé figure dans les ventes en attente ; l'annuler rend l'ancienne échéance", async () => {
    const r = await recruter();
    const avant = abonnementDe(r.numeroAbonnement)!.dateFin;
    const re = await reussi("POST", `/abonnements/${r.numeroAbonnement}/reabonnements`, { aujourdHui: "2026-10-01", montantEncaisse: 5000 });
    await annuler(paiementsDe(re.idFacture)[0].idPaiement);

    expect(await attente()).toMatchObject([{ idFacture: re.idFacture, type: "REABONNEMENT", blocage: null }]);
    await reussi("DELETE", `/factures/${re.idFacture}/en-attente`);

    expect(abonnementDe(r.numeroAbonnement)!.dateFin).toBe(avant);
  });

  it("après l'annulation d'un réabonnement, le recrutement redevenu impayé s'annule à son tour", async () => {
    const r = await recruter();
    const re = await reussi("POST", `/abonnements/${r.numeroAbonnement}/reabonnements`, { aujourdHui: "2026-10-01", montantEncaisse: 5000 });
    await annuler(paiementsDe(re.idFacture)[0].idPaiement);
    await reussi("DELETE", `/factures/${re.idFacture}/en-attente`);
    await annuler(paiementsDe(r.idFacture)[0].idPaiement);

    expect(await attente()).toMatchObject([{ idFacture: r.idFacture, type: "ABONNEMENT", blocage: null }]);
    await reussi("DELETE", `/factures/${r.idFacture}/en-attente`);

    expect(abonnementDe(r.numeroAbonnement)).toBeUndefined();
    expect(await solde(r.idAbonne)).toBe(0);
  });

  it("une opération impayée sans de quoi la défaire (antérieure à cette version) est signalée, sans pouvoir s'annuler", async () => {
    const r = await recruter();
    const re = await reussi("POST", `/abonnements/${r.numeroAbonnement}/reabonnements`, { aujourdHui: "2026-10-01", montantEncaisse: 5000 });
    db.delete(schema.operationAbonnementEnAttente).run();
    await annuler(paiementsDe(re.idFacture)[0].idPaiement);

    expect(await attente()).toMatchObject([{ idFacture: re.idFacture, type: "ABONNEMENT", blocage: expect.stringMatching(/fiche du client/) }]);
    expect((await appel("DELETE", `/factures/${re.idFacture}/en-attente`)).code).toBeGreaterThanOrEqual(400);
  });
});

// =============================================================================================================================================
describe("le duplicata d'un reçu dit ce que le client doit vraiment", () => {
  it("reprend les avoirs et les remboursements, sans les encaissements annulés", async () => {
    const v = await vendre(telecommande, 4, 5000, { nouvelAbonne: { nom: "Mballa", prenom: "Carine", telephone: "677999002" } });
    await annuler(paiementsDe(v.idFacture)[0].idPaiement);
    await reussi("POST", `/factures/${v.idFacture}/paiements`, { montant: 5000 });
    const lignes = await reussi("GET", `/factures/${v.idFacture}/lignes`);
    const avoir = await reussi("POST", `/factures/${v.idFacture}/avoir`, { lignes: [{ idLigneOrigine: lignes[0].idLigne, quantite: 1 }], restituerStock: true, userId: idAdmin });

    const recu = await reussi("GET", `/factures/${v.idFacture}/recu`);

    expect(recu.paiements.map((p: any) => p.montant)).toEqual([5000]);
    expect(recu.avoirs).toEqual([{ idFacture: avoir.idFactureAvoir, numeroFacture: factureDe(avoir.idFactureAvoir).numero, dateHeure: "2026-10-01 08:00:00", montant: -3000 }]);
    expect(recu.rembourse).toBe(0);
    expect(recu.soldeDu).toBe(4000);
  });

  it("compte l'argent rendu avec l'avoir", async () => {
    const v = await vendre(cable, 3, 7500);
    const lignes = await reussi("GET", `/factures/${v.idFacture}/lignes`);
    await reussi("POST", `/factures/${v.idFacture}/avoir`, { lignes: [{ idLigneOrigine: lignes[0].idLigne, quantite: 1 }], restituerStock: true, userId: idAdmin, remboursement: { mode: "CASH" } });

    const recu = await reussi("GET", `/factures/${v.idFacture}/recu`);

    expect(recu).toMatchObject({ total: 7500, rembourse: 2500, soldeDu: 0 });
  });
});

// =============================================================================================================================================
describe("un avoir et un document ancien gardent la bonne famille et les bons noms", () => {
  it("l'avoir sur une réparation reste dans la famille SAV", async () => {
    const dossier = await reussi("POST", "/sav/dossiers", { clientNom: "Passant", clientTelephone: "677111222", descriptionPanne: "Écran noir", sousGarantie: false });
    const statut = (nouveauStatut: string, extra: object = {}) => reussi("POST", `/sav/dossiers/${dossier.idDossierSav}/statut`, { nouveauStatut, ...extra });
    await statut("DIAGNOSTIC");
    await reussi("POST", `/sav/dossiers/${dossier.idDossierSav}/pieces`, { idProduit: telecommande, quantite: 1 });
    await statut("REPARATION");
    const pret = await statut("PRET", { montantMainOeuvre: 7000 });
    await statut("LIVRE", { montantEncaisse: 10000 });
    await aller("2026-10-02T09:00:00Z");
    const lignes = await reussi("GET", `/factures/${pret.idFacture}/lignes`);
    await reussi("POST", `/factures/${pret.idFacture}/avoir`, { lignes: lignes.map((l: any) => ({ idLigneOrigine: l.idLigne, quantite: l.quantite })), restituerStock: false, userId: idAdmin });

    expect(await ventilation("2026-10-02")).toEqual({ SAV: -10000 });
    expect((await etat("2026-10-02", "2026-10-02")).familles).toEqual({ SAV: -10000 });
    expect((await etat("2026-10-01", "2026-10-02")).familles).toEqual({});
    const courbe = await reussi("GET", "/tableau-bord/evolution-ca?aujourdHui=2026-10-02&jours=7&famille=SAV");
    expect(courbe.find((p: any) => p.date === "2026-10-02").montant).toBe(-10000);
    expect(lignes.map((l: any) => l.libelle)).toEqual(["Télécommande", "Main-d'œuvre"]);
  });

  it("après un changement de formule, le reçu et le journal du recrutement disent toujours l'ancienne", async () => {
    const r = await recruter();
    await aller("2026-10-02T09:00:00Z");
    const changement = await reussi("POST", `/abonnements/${r.numeroAbonnement}/changement-formule`, { aujourdHui: "2026-10-02", idNouvelleFormule: evasion.idFormule, montantEncaisse: 5500 });

    const recu = await reussi("GET", `/factures/${r.idFacture}/recu`);
    expect(recu.lignes.map((l: any) => l.libelle)).toEqual(["ACCESS", "KIT GLOBALZ — matériel"]);
    expect((await journal("2026-10-01", "2026-10-01"))[0].detail).toBe("1 × ACCESS + 1 × KIT GLOBALZ");
    expect((await journal("2026-10-02", "2026-10-02"))[0].detail).toBe("1 × EVASION");
    expect((await reussi("GET", `/factures/${changement.idFacture}/recu`)).lignes[0].libelle).toBe("EVASION");
  });

  it("l'avoir sur une option porte le nom de l'option, et la fenêtre d'avoir distingue les lignes", async () => {
    const r = await recruter({ idsOptions: [option.idOption], montantEncaisse: 20000 });
    const lignes = await reussi("GET", `/factures/${r.idFacture}/lignes`);
    expect(lignes.map((l: any) => l.libelle)).toEqual(["ACCESS", "KIT GLOBALZ", "Option English Plus"]);

    await aller("2026-10-02T09:00:00Z");
    const avoir = await reussi("POST", `/factures/${r.idFacture}/avoir`, { lignes: [{ idLigneOrigine: lignes[2].idLigne, quantite: 1 }], restituerStock: false, userId: idAdmin });

    expect((await journal("2026-10-02", "2026-10-02"))[0].detail).toBe("1 × Option English Plus");
    expect((await reussi("GET", `/factures/${avoir.idFactureAvoir}/lignes`))[0]).toMatchObject({ libelle: "Option English Plus", idOption: option.idOption });
    expect((await etat("2026-10-02", "2026-10-02")).familles).toEqual({ "CANAL+": -5000 });
  });
});
