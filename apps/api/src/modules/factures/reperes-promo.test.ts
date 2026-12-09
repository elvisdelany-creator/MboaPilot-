import { describe, it, expect, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { calculerDateFin, decalerJour, jourDouala } from "@mboapilot/shared";
import { creerDbTest, type Db } from "../../test-utils/db.js";
import { buildApp } from "../../app.js";
import { creerUtilisateur } from "../utilisateurs/utilisateur.repository.js";
import { imprimerTicket } from "../impression/impression.service.js";
import * as schema from "../../db/schema.js";

// Demandé par la boutique : la facture doit porter le n° abonné, le n° du décodeur et l'échéance, et pouvoir annoncer la promotion en cours.
const JWT_SECRET_TEST = "secret-de-test-ne-jamais-utiliser-en-prod";

type Qui = "admin" | "autre";
let db: Db;
let app: FastifyInstance;
let jetons: Record<Qui, string>;
let siteId: number;
let idKit: number;
let idFormule: number;
let idCable: number;

async function appel(method: "GET" | "POST" | "PATCH", url: string, payload?: object, qui: Qui = "admin") {
  const reponse = await app.inject({ method, url: `/api/v1${url}`, payload, headers: { authorization: `Bearer ${jetons[qui]}` } });
  return { statut: reponse.statusCode, corps: reponse.json() };
}

async function reussir(method: "GET" | "POST" | "PATCH", url: string, payload?: object) {
  const reponse = await appel(method, url, payload);
  if (reponse.statut >= 300) throw new Error(`${method} ${url} : ${reponse.statut} ${JSON.stringify(reponse.corps)}`);
  return reponse.corps;
}

beforeEach(async () => {
  db = creerDbTest();
  const ent = db.insert(schema.entreprise).values({ nom: "Boutique Test" }).returning().get();
  siteId = db.insert(schema.site).values({ idEntreprise: ent.idEntreprise, nom: "Site A" }).returning().get().idSite;
  const autreSite = db.insert(schema.site).values({ idEntreprise: ent.idEntreprise, nom: "Site B" }).returning().get().idSite;
  app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
  jetons = {} as Record<Qui, string>;
  for (const [identifiant, role, site] of [["admin", "ADMINISTRATEUR", siteId], ["autre", "GERANT", autreSite]] as const) {
    creerUtilisateur(db, { siteId: site, nom: "Test", prenom: identifiant, identifiant, motDePasse: "motdepasse-secret", role });
    jetons[identifiant] = (await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { identifiant, motDePasse: "motdepasse-secret" } })).json().token;
  }
  await reussir("POST", "/catalogue/depart", { operateurs: ["canal-plus"] });
  const kit = db.select().from(schema.kit).all()[0];
  idKit = kit.idKit;
  idFormule = db.select().from(schema.formule).all().filter((f) => f.idFamille === kit.idFamille).sort((a, b) => a.rang - b.rang)[0].idFormule;
  await reussir("POST", "/catalogue/kits/prix-decodeur", { idKit, idFormule, prixDecodeur: 10000 });
  idCable = db.insert(schema.produit).values({ siteId, type: "BIEN", libelle: "Câble HDMI", prixVente: 3000, suiviStock: 1, quantiteStock: 20 }).returning().get().idProduit;
  await reussir("POST", "/cloture-caisse/ouvrir", { fondOuverture: 0 });
});

const recruter = () =>
  reussir("POST", "/recrutements", { abonne: { nom: "Client", prenom: "Test", telephone: "677000100" }, idFormule, idKit, numeroSerie: "SN-4521", numeroAbonneCanal: "15290946", montantEncaisse: 1_000_000 });
const reperes = (idFacture: number) => reussir("GET", `/factures/${idFacture}/reperes`);

describe("repères d'une facture", () => {
  it("donne le n° abonné CANAL+, le décodeur installé et l'échéance de l'abonnement", async () => {
    const recrutement = await recruter();
    const debut = jourDouala();

    expect(await reperes(recrutement.idFacture)).toEqual({ numeroAbonne: "15290946", numerosDecodeur: ["SN-4521"], numerosCarte: [], dateFin: calculerDateFin(debut, 1, "STRICT_30J") });
  });

  it("suit le réabonnement et le décodeur remplacé", async () => {
    const recrutement = await recruter();
    const numero = recrutement.numeroAbonnement;
    await reussir("POST", `/abonnements/${numero}/echange-materiel`, { idProduit: idCable, typeMateriel: "DECODEUR", numeroSerie: "SN-NEUF", sousGarantie: true, motif: "panne", montantEncaisse: 0 });
    const reabonnement = await reussir("POST", `/abonnements/${numero}/reabonnements`, { montantEncaisse: 30000, nombrePeriodes: 6 });

    expect(await reperes(reabonnement.idFacture)).toMatchObject({ numerosDecodeur: ["SN-NEUF"], dateFin: calculerDateFin(decalerJour(calculerDateFin(jourDouala(), 1, "STRICT_30J"), 1), 6, "STRICT_30J") });
  });

  it("une vente d'article ne porte que le n° abonné du client, ou rien sans client", async () => {
    await recruter();
    const avecClient = await reussir("POST", "/ventes", { idAbonne: 1, lignes: [{ idProduit: idCable, quantite: 1 }], montantEncaisse: 3000 });
    const comptoir = await reussir("POST", "/ventes", { lignes: [{ idProduit: idCable, quantite: 1 }], montantEncaisse: 3000 });
    const vide = { numerosDecodeur: [], numerosCarte: [], dateFin: null };

    expect(await reperes(avecClient.idFacture)).toEqual({ numeroAbonne: "15290946", ...vide });
    expect(await reperes(comptoir.idFacture)).toEqual({ numeroAbonne: null, ...vide });
  });

  it("refuse la facture d'une autre boutique et une facture inconnue", async () => {
    const recrutement = await recruter();

    expect((await appel("GET", `/factures/${recrutement.idFacture}/reperes`, undefined, "autre")).statut).toBe(403);
    expect((await appel("GET", "/factures/999/reperes")).statut).toBe(404);
  });
});

describe("promotion en cours", () => {
  it("s'enregistre dans les paramètres et se lit avec l'en-tête des documents", async () => {
    await reussir("PATCH", "/entreprise", { messagePromo: "Noël : décodeur offert", promoJusquau: "2027-01-31" });

    expect((await reussir("GET", "/entreprise")).entreprise).toMatchObject({ messagePromo: "Noël : décodeur offert", promoJusquau: "2027-01-31" });
    await reussir("PATCH", "/entreprise", { messagePromo: null, promoJusquau: null });
    expect((await reussir("GET", "/entreprise")).entreprise).toMatchObject({ messagePromo: null, promoJusquau: null });
  });

  it.each([{ messagePromo: "x".repeat(301) }, { messagePromo: 12 }, { promoJusquau: "31/01/2027" }, { promoJusquau: "2027-02-30" }])("refuse %j", async (saisie) => {
    expect((await appel("PATCH", "/entreprise", saisie)).statut).toBe(400);
  });

  it("l'imprimante réseau imprime les repères et la promotion lus par le serveur, pas ceux envoyés par la caisse", async () => {
    const recrutement = await recruter();
    db.update(schema.site).set({ imprimanteHote: "192.168.1.50" }).run();
    await reussir("PATCH", "/entreprise", { messagePromo: "Noël : décodeur offert\nJusqu'au 31", promoJusquau: decalerJour(jourDouala(), 5) });
    let imprime = "";
    const fournisseur = { imprimer: async (_hote: string, _port: number, donnees: Buffer) => void (imprime = donnees.toString("latin1")) };
    const ticket = { idFacture: recrutement.idFacture, operation: "Recrutement", numeroAbonnement: recrutement.numeroAbonnement, lignes: [{ libelle: "ACCESS", montant: 15000 }], total: 15000, montantTaxe: 0, modePaiement: "CASH" as const, montantEncaisse: 15000, dateHeure: new Date().toISOString(), reperes: ["FAUX"], promo: "FAUSSE" };

    await imprimerTicket(db, fournisseur, { siteId, ticket });

    for (const attendu of ["N° abonné : 15290946", "N° décodeur : SN-4521", "Échéance abonnement : ", "Noël : décodeur offert", "Jusqu"]) expect(imprime).toContain(attendu);
    expect(imprime).not.toContain("FAUX");
    expect(imprime).not.toContain("FAUSSE");

    await reussir("PATCH", "/entreprise", { promoJusquau: decalerJour(jourDouala(), -1) });
    await imprimerTicket(db, fournisseur, { siteId, ticket });
    expect(imprime).not.toContain("décodeur offert");
  });
});
