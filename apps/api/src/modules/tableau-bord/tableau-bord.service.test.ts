import { describe, it, expect, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { genererPlageJours, jourDouala } from "@mboapilot/shared";
import { creerDbTest, type Db } from "../../test-utils/db.js";
import { recruterAbonne } from "../abonnements/recrutement.service.js";
import { creerApporteur } from "../apporteurs/apporteur.repository.js";
import { creerAvoir } from "../factures/avoir.service.js";
import { creerProduit } from "../produits/produit.repository.js";
import { receptionnerAchat } from "../stock/stock.service.js";
import { creerVenteProduits } from "../ventes/vente.service.js";
import {
  calculerEvolutionCA,
  calculerIndicateursJour,
  calculerMargeParArticleJour,
  calculerValorisationStock,
  calculerVentilationCAJour,
  listerCommissionsCanalplusEnCours,
  listerEncaissementsJour,
} from "./tableau-bord.service.js";
import * as schema from "../../db/schema.js";

// facture.date_creation est toujours l'horloge réelle de la base
// (datetime('now')), jamais le paramètre aujourdHui injecté dans les
// services métier — les tests doivent donc raisonner sur la vraie date du jour (celle de Douala).
const AUJOURDHUI = jourDouala();

let db: Db;
let siteId: number;
let userId: number;
let idFormule: number;

// simule une vente validée à un autre moment : la facture et son écriture de vente, que les rapports lisent
function antidater(idFacture: number, quand: string) {
  db.update(schema.facture).set({ dateCreation: quand }).where(eq(schema.facture.idFacture, idFacture)).run();
  db.update(schema.ecritureVente).set({ dateEcriture: quand }).where(eq(schema.ecritureVente.idFacture, idFacture)).run();
}
let idFamilleCanal: number;

beforeEach(() => {
  db = creerDbTest();
  const ent = db.insert(schema.entreprise).values({ nom: "Boutique Test" }).returning().get();
  siteId = db.insert(schema.site).values({ idEntreprise: ent.idEntreprise, nom: "Site A" }).returning().get().idSite;
  userId = db
    .insert(schema.utilisateur)
    .values({ siteId, nom: "A", prenom: "B", identifiant: "ab", motDePasseHash: "h", role: "CAISSIER" })
    .returning()
    .get().idUser;
  const fam = db.insert(schema.familleAbonnement).values({ libelle: "CANAL+" }).returning().get();
  idFamilleCanal = fam.idFamille;
  idFormule = db.insert(schema.formule).values({ idFamille: fam.idFamille, libelle: "EVASION", prix: 10500, rang: 2 }).returning().get().idFormule;
});

describe("calculerIndicateursJour (9.3 : cartons KPI)", () => {
  it("cumule le CA et la marge estimée du jour, et compte échéances/alertes de stock", () => {
    recruterAbonne(db, { siteId, userId, aujourdHui: AUJOURDHUI, abonne: { nom: "Nga", prenom: "Paul", telephone: "690000000" }, idFormule, montantEncaisse: 10500 });
    const produit = creerProduit(db, { siteId, type: "BIEN", libelle: "Câble", prixVente: 2000, coutRevient: 1000, margeType: "VALEUR", margeValeur: 500, suiviStock: true, seuilAlerte: 5 });
    receptionnerAchat(db, { idProduit: produit.idProduit, siteId, quantite: 2, coutUnitaire: 1000, userId }); // stock 2 <= seuil 5 -> 1 alerte

    const indicateurs = calculerIndicateursJour(db, siteId, AUJOURDHUI);

    expect(indicateurs.chiffreAffairesJour).toBe(10500);
    expect(indicateurs.nombreAlertesStock).toBe(1);
  });

  it("un jour sans facture renvoie des indicateurs à zéro", () => {
    const indicateurs = calculerIndicateursJour(db, siteId, AUJOURDHUI);
    expect(indicateurs).toEqual({ chiffreAffairesJour: 0, margeEstimeeJour: 0, nombreEcheances7j: 0, nombreAlertesStock: 0 });
  });

  // 6.4, 9.3 : constaté en test grandeur nature — une ligne d'avoir porte une
  // quantité positive (et un prix négatif) : sa marge s'ajoutait à celle du
  // jour au lieu de s'en retrancher. Après un avoir complet, le CA retombait
  // à 0 mais la marge estimée doublait (3 400 FCFA au lieu de 0).
  it("un avoir retranche sa marge au lieu de l'ajouter", () => {
    const produit = creerProduit(db, { siteId, type: "BIEN", libelle: "Télécommande", prixVente: 3200, coutRevient: 1500, margeType: "VALEUR", margeValeur: 1700 });
    const vente = creerVenteProduits(db, { siteId, userId, lignes: [{ idProduit: produit.idProduit, quantite: 3 }], montantEncaisse: 9600 });
    const ligne = db.select().from(schema.ligneVente).where(eq(schema.ligneVente.idFacture, vente.idFacture)).get()!;

    creerAvoir(db, { idFactureOrigine: vente.idFacture, lignes: [{ idLigneOrigine: ligne.idLigne, quantite: 1 }], restituerStock: false, userId });

    const indicateurs = calculerIndicateursJour(db, siteId, AUJOURDHUI);
    expect(indicateurs.chiffreAffairesJour).toBe(6400); // 9600 - 3200
    expect(indicateurs.margeEstimeeJour).toBe(3400); // 2 unités nettes × 1700
  });
});

// décision du gérant : la marge du jour = prix réellement facturé − coût de revient à jour (coût moyen pondéré), et non la marge saisie
// sur la fiche, qui ne suit pas les achats ni les transferts (constaté : coût 1 083, prix 2 500, marge affichée 1 500 au lieu de 1 417)
describe("marge estimée : prix facturé − coût réel", () => {
  it("suit le coût moyen pondéré après un nouvel achat à un autre prix", () => {
    const produit = creerProduit(db, { siteId, type: "BIEN", libelle: "Câble HDMI", prixVente: 2500, coutRevient: 1000, margeType: "VALEUR", margeValeur: 1500, suiviStock: true });
    receptionnerAchat(db, { idProduit: produit.idProduit, siteId, quantite: 10, coutUnitaire: 1000, userId });
    receptionnerAchat(db, { idProduit: produit.idProduit, siteId, quantite: 10, coutUnitaire: 1200, userId }); // coût moyen : 1 100
    creerVenteProduits(db, { siteId, userId, lignes: [{ idProduit: produit.idProduit, quantite: 2 }], montantEncaisse: 5000 });

    expect(calculerIndicateursJour(db, siteId, AUJOURDHUI).margeEstimeeJour).toBe(2800); // 2 × (2 500 − 1 100), pas 2 × 1 500
    expect(calculerMargeParArticleJour(db, siteId, AUJOURDHUI)[0].margeEstimee).toBe(2800);
  });

  it("déduit la remise accordée : c'est le prix réellement facturé qui compte", () => {
    const produit = creerProduit(db, { siteId, type: "BIEN", libelle: "Câble HDMI", prixVente: 2500, coutRevient: 1000, margeType: "VALEUR", margeValeur: 1500 });
    creerVenteProduits(db, { siteId, userId, lignes: [{ idProduit: produit.idProduit, quantite: 2, remise: 500 }], montantEncaisse: 4500 });

    expect(calculerIndicateursJour(db, siteId, AUJOURDHUI).margeEstimeeJour).toBe(2500); // 4 500 − 2 × 1 000
  });

  it("un avoir retranche la marge réelle de la quantité reprise", () => {
    const produit = creerProduit(db, { siteId, type: "BIEN", libelle: "Câble HDMI", prixVente: 2500, coutRevient: 1000, margeType: "VALEUR", margeValeur: 1500 });
    const vente = creerVenteProduits(db, { siteId, userId, lignes: [{ idProduit: produit.idProduit, quantite: 3 }], montantEncaisse: 7500 });
    const ligne = db.select().from(schema.ligneVente).where(eq(schema.ligneVente.idFacture, vente.idFacture)).get()!;
    creerAvoir(db, { idFactureOrigine: vente.idFacture, lignes: [{ idLigneOrigine: ligne.idLigne, quantite: 1 }], restituerStock: false, userId });

    expect(calculerIndicateursJour(db, siteId, AUJOURDHUI).margeEstimeeJour).toBe(3000); // 2 unités nettes × 1 500
  });

  it("garde la marge saisie quand le coût de revient n'est pas renseigné (0) : sinon tout le prix compterait comme marge", () => {
    const produit = creerProduit(db, { siteId, type: "SERVICE", libelle: "Configuration décodeur", prixVente: 3000, margeType: "VALEUR", margeValeur: 2000 });
    creerVenteProduits(db, { siteId, userId, lignes: [{ idProduit: produit.idProduit, quantite: 2 }], montantEncaisse: 6000 });

    expect(calculerIndicateursJour(db, siteId, AUJOURDHUI).margeEstimeeJour).toBe(4000); // 2 × 2 000, pas 2 × 3 000
    expect(calculerMargeParArticleJour(db, siteId, AUJOURDHUI)[0].margeEstimee).toBe(4000);
  });
});

describe("calculerEvolutionCA (9.3 : courbe d'évolution du CA)", () => {
  it("ventile le CA validé par jour sur la période demandée", () => {
    const [avantHier] = genererPlageJours(AUJOURDHUI, 3);

    const r1 = recruterAbonne(db, { siteId, userId, aujourdHui: AUJOURDHUI, abonne: { nom: "Nga", prenom: "Paul", telephone: "690000000" }, idFormule, montantEncaisse: 10500 });
    const r2 = recruterAbonne(db, { siteId, userId, aujourdHui: AUJOURDHUI, abonne: { nom: "Ada", prenom: "Eve", telephone: "690000001" }, idFormule, montantEncaisse: 10500 });
    // les deux factures sont réellement créées "maintenant" (datetime('now')) —
    // on les antidate manuellement pour simuler une vente il y a deux jours
    antidater(r1.idFacture, `${avantHier} 10:00:00`);
    antidater(r2.idFacture, `${avantHier} 11:00:00`);

    const evolution = calculerEvolutionCA(db, siteId, AUJOURDHUI, 3);

    expect(evolution.map((p) => p.date)).toEqual(genererPlageJours(AUJOURDHUI, 3));
    expect(evolution[0].montant).toBe(21000);
    expect(evolution[1].montant).toBe(0);
    expect(evolution[2].montant).toBe(0);
  });

  // 9.3 : "filtrable... par famille d'activité" — même logique de résolution
  // de famille que la ventilation du CA du jour (8.6)
  it("filtre la courbe par famille d'activité quand un libellé est fourni", () => {
    const familleDstv = db.insert(schema.familleAbonnement).values({ libelle: "DSTV" }).returning().get();
    const idFormuleDstv = db.insert(schema.formule).values({ idFamille: familleDstv.idFamille, libelle: "COMPAQ", prix: 13000, rang: 3 }).returning().get().idFormule;

    recruterAbonne(db, { siteId, userId, aujourdHui: AUJOURDHUI, abonne: { nom: "Nga", prenom: "Paul", telephone: "690000000" }, idFormule, montantEncaisse: 10500 });
    recruterAbonne(db, { siteId, userId, aujourdHui: AUJOURDHUI, abonne: { nom: "Ada", prenom: "Eve", telephone: "690000001" }, idFormule: idFormuleDstv, montantEncaisse: 13000 });

    const evolutionCanal = calculerEvolutionCA(db, siteId, AUJOURDHUI, 3, "CANAL+");
    expect(evolutionCanal.at(-1)?.montant).toBe(10500);

    const evolutionDstv = calculerEvolutionCA(db, siteId, AUJOURDHUI, 3, "DSTV");
    expect(evolutionDstv.at(-1)?.montant).toBe(13000);

    const evolutionTout = calculerEvolutionCA(db, siteId, AUJOURDHUI, 3);
    expect(evolutionTout.at(-1)?.montant).toBe(23500);
  });
});

describe("calculerValorisationStock (8.6 : état des stocks)", () => {
  it("valorise le stock au coût de revient", () => {
    const produit = creerProduit(db, { siteId, type: "BIEN", libelle: "Décodeur", prixVente: 15000, coutRevient: 8000, suiviStock: true });
    receptionnerAchat(db, { idProduit: produit.idProduit, siteId, quantite: 5, coutUnitaire: 8000, userId });

    expect(calculerValorisationStock(db, siteId)).toBe(40000);
  });

  // constaté en test grandeur nature : un article vendu sans stock (quantité −12) retranchait
  // 12 × 700 = 8 400 FCFA de la valorisation (29 100 au lieu de 37 500) — des articles que l'on
  // n'a pas ne sont pas une dette de stock
  it("ignore les quantités négatives (ventes sans stock) : elles ne retranchent rien de la valeur du stock", () => {
    const decodeur = creerProduit(db, { siteId, type: "BIEN", libelle: "Décodeur", prixVente: 15000, coutRevient: 8000, suiviStock: true });
    receptionnerAchat(db, { idProduit: decodeur.idProduit, siteId, quantite: 5, coutUnitaire: 8000, userId });
    const cable = creerProduit(db, { siteId, type: "BIEN", libelle: "Câble", prixVente: 2200, coutRevient: 700, suiviStock: true });
    db.update(schema.produit).set({ quantiteStock: -12 }).where(eq(schema.produit.idProduit, cable.idProduit)).run();

    expect(calculerValorisationStock(db, siteId)).toBe(40000);
  });

  it("vaut 0 quand tous les stocks sont négatifs ou nuls", () => {
    const cable = creerProduit(db, { siteId, type: "BIEN", libelle: "Câble", prixVente: 2200, coutRevient: 700, suiviStock: true });
    db.update(schema.produit).set({ quantiteStock: -3 }).where(eq(schema.produit.idProduit, cable.idProduit)).run();

    expect(calculerValorisationStock(db, siteId)).toBe(0);
  });
});

describe("listerEncaissementsJour (8.6 : ventilation par mode de paiement)", () => {
  it("ventile les encaissements du jour par mode", () => {
    recruterAbonne(db, { siteId, userId, aujourdHui: AUJOURDHUI, abonne: { nom: "Nga", prenom: "Paul", telephone: "690000000" }, idFormule, montantEncaisse: 10500 });

    const ventilation = listerEncaissementsJour(db, siteId, AUJOURDHUI);

    expect(ventilation.find((v) => v.mode === "CASH")?.total).toBe(10500);
    expect(ventilation.find((v) => v.mode === "MOBILE_MONEY")?.total).toBe(0);
  });
});

describe("listerCommissionsCanalplusEnCours (8.6, 6.2)", () => {
  it("liste les commissions encore en période probatoire", () => {
    const apporteur = creerApporteur(db, { nom: "Jean Apporteur" });
    const kit = db.insert(schema.kit).values({ idFamille: idFamilleCanal, libelle: "KIT", reglePrix: "PRIX_FIXE", prixFixe: 25500 }).returning().get();
    recruterAbonne(db, {
      siteId,
      userId,
      aujourdHui: AUJOURDHUI,
      abonne: { nom: "Nga", prenom: "Paul", telephone: "690000000" },
      idFormule,
      idKit: kit.idKit, // 6.2 : "lorsqu'un kit CANAL+ est vendu" — condition du suivi de commission
      montantEncaisse: 25500,
      apporteurId: apporteur.idApporteur,
    });

    const commissions = listerCommissionsCanalplusEnCours(db, siteId);

    expect(commissions).toHaveLength(1);
    expect(commissions[0].commission.statut).toBe("EN_COURS");
    expect(commissions[0].abonne.nom).toBe("Nga");
  });
});

// 8.6 : "Chiffre d'affaires — par famille d'activité (produits, abonnements
// TV, streaming, SAV)"
describe("calculerVentilationCAJour (8.6)", () => {
  it("ventile le CA du jour par famille d'abonnement", () => {
    const dstv = db.insert(schema.familleAbonnement).values({ libelle: "DSTV" }).returning().get();
    const formuleDstv = db.insert(schema.formule).values({ idFamille: dstv.idFamille, libelle: "COMPAQ", prix: 13000, rang: 1 }).returning().get().idFormule;

    recruterAbonne(db, { siteId, userId, aujourdHui: AUJOURDHUI, abonne: { nom: "Nga", prenom: "Paul", telephone: "690000000" }, idFormule, montantEncaisse: 10500 });
    recruterAbonne(db, { siteId, userId, aujourdHui: AUJOURDHUI, abonne: { nom: "Eyenga", prenom: "Sarah", telephone: "690000001" }, idFormule: formuleDstv, montantEncaisse: 13000 });

    const ventilation = calculerVentilationCAJour(db, siteId, AUJOURDHUI);

    expect(ventilation).toContainEqual({ libelle: "CANAL+", montant: 10500 });
    expect(ventilation).toContainEqual({ libelle: "DSTV", montant: 13000 });
  });

  it("regroupe les biens/services hors SAV sous « Produits & Services », et le SAV séparément", () => {
    const produit = creerProduit(db, { siteId, type: "BIEN", libelle: "Câble", prixVente: 2000, coutRevient: 1000, margeType: "VALEUR", margeValeur: 500 });
    const service = creerProduit(db, { siteId, type: "SERVICE", libelle: "Installation", prixVente: 5000, coutRevient: 0, margeType: "VALEUR", margeValeur: 5000 });
    const piece = creerProduit(db, { siteId, type: "SAV", libelle: "Pièce détachée", prixVente: 3000, coutRevient: 1000, margeType: "VALEUR", margeValeur: 2000 });

    creerVenteProduits(db, { siteId, userId, lignes: [{ idProduit: produit.idProduit, quantite: 1 }, { idProduit: service.idProduit, quantite: 1 }], montantEncaisse: 7000 });
    creerVenteProduits(db, { siteId, userId, lignes: [{ idProduit: piece.idProduit, quantite: 1 }], montantEncaisse: 3000 });

    const ventilation = calculerVentilationCAJour(db, siteId, AUJOURDHUI);

    expect(ventilation).toContainEqual({ libelle: "Produits & Services", montant: 7000 });
    expect(ventilation).toContainEqual({ libelle: "SAV", montant: 3000 });
  });

  // Constaté en test grandeur nature : la facture d'un dossier SAV (main-d'œuvre, sans article) tombait sous « Autre »,
  // et une pièce de type BIEN posée lors d'une réparation sous « Produits & Services » : le SAV n'apparaissait pas.
  it("range toute la facture d'un dossier SAV sous « SAV » : main-d'œuvre comme pièces", () => {
    const piece = creerProduit(db, { siteId, type: "BIEN", libelle: "Alimentation", prixVente: 2000, coutRevient: 1000, margeType: "VALEUR", margeValeur: 500 });
    const facture = db.insert(schema.facture).values({ siteId, statut: "VALIDEE", montantTotal: 7000, creePar: userId }).returning().get();
    db.insert(schema.ligneVente).values({ idFacture: facture.idFacture, idProduit: piece.idProduit, quantite: 1, prixApplique: 2000 }).run();
    db.insert(schema.ligneVente).values({ idFacture: facture.idFacture, prixApplique: 5000 }).run(); // main-d'œuvre : ni article ni abonnement
    db.insert(schema.savDossier).values({ siteId, descriptionPanne: "Ne démarre plus", statut: "LIVRE", idFacture: facture.idFacture }).run();
    creerVenteProduits(db, { siteId, userId, lignes: [{ idProduit: piece.idProduit, quantite: 1 }], montantEncaisse: 2000 });

    const ventilation = calculerVentilationCAJour(db, siteId, AUJOURDHUI);

    expect(ventilation).toContainEqual({ libelle: "SAV", montant: 7000 });
    expect(ventilation).toContainEqual({ libelle: "Produits & Services", montant: 2000 }); // la même pièce vendue au comptoir reste hors SAV
    expect(ventilation.find((v) => v.libelle === "Autre")).toBeUndefined();
  });

  it("ventile la partie kit d'un recrutement sous la famille du kit", () => {
    const idFamilleCanal = db.select().from(schema.familleAbonnement).where(eq(schema.familleAbonnement.libelle, "CANAL+")).get()!.idFamille;
    const kit = db.insert(schema.kit).values({ idFamille: idFamilleCanal, libelle: "KIT", reglePrix: "PRIX_FIXE", prixFixe: 25500 }).returning().get();

    recruterAbonne(db, {
      siteId,
      userId,
      aujourdHui: AUJOURDHUI,
      abonne: { nom: "Nga", prenom: "Paul", telephone: "690000000" },
      idFormule,
      idKit: kit.idKit,
      montantEncaisse: 25500,
    });

    const ventilation = calculerVentilationCAJour(db, siteId, AUJOURDHUI);

    expect(ventilation.find((v) => v.libelle === "CANAL+")?.montant).toBe(25500); // 10500 formule + 15000 kit
  });

  it("renvoie une liste vide sans vente", () => {
    expect(calculerVentilationCAJour(db, siteId, AUJOURDHUI)).toEqual([]);
  });
});

// 6.1, 8.6 : "Marge / rentabilité — consolidée à partir du champ gain
// valeur/pourcentage, par famille et par article" — vue par article, seuls
// les produits portant une marge dans le modèle actuel (9.3, non tranché
// pour les formules/kits)
describe("calculerMargeParArticleJour (8.6)", () => {
  it("ventile la marge du jour par article, triée par marge décroissante", () => {
    const cable = creerProduit(db, { siteId, type: "BIEN", libelle: "Câble HDMI", prixVente: 2000, coutRevient: 1000, margeType: "VALEUR", margeValeur: 500 });
    const decodeur = creerProduit(db, {
      siteId,
      type: "BIEN",
      libelle: "Décodeur",
      prixVente: 1200,
      coutRevient: 1000,
      margeType: "POURCENTAGE",
      margePourcentage: 2000, // 20 % -> 200 FCFA/unité
    });
    creerVenteProduits(db, {
      siteId,
      userId,
      lignes: [
        { idProduit: cable.idProduit, quantite: 3 },
        { idProduit: decodeur.idProduit, quantite: 2 },
      ],
      montantEncaisse: 8400,
    });

    const marges = calculerMargeParArticleJour(db, siteId, AUJOURDHUI);

    expect(marges).toEqual([
      { idProduit: cable.idProduit, libelle: "Câble HDMI", quantiteVendue: 3, margeEstimee: 3000 }, // (2 000 − 1 000) × 3 : prix facturé − coût réel
      { idProduit: decodeur.idProduit, libelle: "Décodeur", quantiteVendue: 2, margeEstimee: 400 }, // (1 200 − 1 000) × 2
    ]);
  });

  it("un avoir retranche la quantité et la marge de l'article au lieu de les ajouter", () => {
    const cable = creerProduit(db, { siteId, type: "BIEN", libelle: "Câble HDMI", prixVente: 2000, coutRevient: 1000, margeType: "VALEUR", margeValeur: 500 });
    const vente = creerVenteProduits(db, { siteId, userId, lignes: [{ idProduit: cable.idProduit, quantite: 3 }], montantEncaisse: 6000 });
    const ligne = db.select().from(schema.ligneVente).where(eq(schema.ligneVente.idFacture, vente.idFacture)).get()!;

    creerAvoir(db, { idFactureOrigine: vente.idFacture, lignes: [{ idLigneOrigine: ligne.idLigne, quantite: 1 }], restituerStock: false, userId });

    expect(calculerMargeParArticleJour(db, siteId, AUJOURDHUI)).toEqual([
      { idProduit: cable.idProduit, libelle: "Câble HDMI", quantiteVendue: 2, margeEstimee: 2000 }, // (3 - 1) × 1 000
    ]);
  });

  it("ignore les lignes d'abonnement/kit, qui ne portent pas de marge dans le modèle actuel", () => {
    recruterAbonne(db, { siteId, userId, aujourdHui: AUJOURDHUI, abonne: { nom: "Nga", prenom: "Paul", telephone: "690000000" }, idFormule, montantEncaisse: 10500 });

    expect(calculerMargeParArticleJour(db, siteId, AUJOURDHUI)).toEqual([]);
  });

  it("renvoie une liste vide sans vente", () => {
    expect(calculerMargeParArticleJour(db, siteId, AUJOURDHUI)).toEqual([]);
  });
});

// Constaté en test grandeur nature : les jours étaient comptés en UTC alors que la boutique vit à l'heure de Douala (UTC+1).
// Une vente à 00h30 à Douala (23h30 UTC la veille) était comptée dans le chiffre d'affaires de la veille.
describe("tableau de bord : le jour est celui de Douala (UTC+1)", () => {
  // vente faite à 00h30 à Douala le 21 octobre = 23h30 UTC le 20 (facture et paiement)
  function vendreApresMinuitDouala() {
    const r = recruterAbonne(db, { siteId, userId, aujourdHui: "2026-10-21", abonne: { nom: "Nga", prenom: "Paul", telephone: "690000000" }, idFormule, montantEncaisse: 10500 });
    antidater(r.idFacture, "2026-10-20 23:30:00");
    db.update(schema.paiement).set({ datePaiement: "2026-10-20 23:30:00" }).where(eq(schema.paiement.idFacture, r.idFacture)).run();
  }

  it("compte la vente de 00h30 dans le jour de Douala, pas dans la veille", () => {
    vendreApresMinuitDouala();

    expect(calculerIndicateursJour(db, siteId, "2026-10-21").chiffreAffairesJour).toBe(10500);
    expect(calculerIndicateursJour(db, siteId, "2026-10-20").chiffreAffairesJour).toBe(0);
  });

  it("la courbe d'évolution range cette vente sur le jour de Douala", () => {
    vendreApresMinuitDouala();

    const evolution = calculerEvolutionCA(db, siteId, "2026-10-21", 2);

    expect(evolution).toEqual([
      { date: "2026-10-20", montant: 0 },
      { date: "2026-10-21", montant: 10500 },
    ]);
  });

  it("la courbe filtrée par famille fait de même", () => {
    vendreApresMinuitDouala();

    const evolution = calculerEvolutionCA(db, siteId, "2026-10-21", 2, "CANAL+");

    expect(evolution.map((p) => p.montant)).toEqual([0, 10500]);
  });

  it("les encaissements de 00h30 sont ceux du jour de Douala", () => {
    vendreApresMinuitDouala();

    expect(listerEncaissementsJour(db, siteId, "2026-10-21").find((v) => v.mode === "CASH")?.total).toBe(10500);
    expect(listerEncaissementsJour(db, siteId, "2026-10-20").find((v) => v.mode === "CASH")?.total).toBe(0);
  });

  it("une vente à 22h30 UTC (23h30 à Douala) reste dans le même jour de Douala", () => {
    const r = recruterAbonne(db, { siteId, userId, aujourdHui: "2026-10-20", abonne: { nom: "Ada", prenom: "Eve", telephone: "690000001" }, idFormule, montantEncaisse: 10500 });
    antidater(r.idFacture, "2026-10-20 22:30:00");

    expect(calculerIndicateursJour(db, siteId, "2026-10-20").chiffreAffairesJour).toBe(10500);
    expect(calculerIndicateursJour(db, siteId, "2026-10-21").chiffreAffairesJour).toBe(0);
  });
});
