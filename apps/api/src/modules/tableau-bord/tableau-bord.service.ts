import { and, eq, gte, inArray, isNotNull, lt } from "drizzle-orm";
import { bornesJourDouala, genererPlageJours } from "@mboapilot/shared";
import type { Db } from "../../db/types.js";
import * as schema from "../../db/schema.js";
import { ecrituresNettes, type BornesEcritures } from "../factures/ecritures-vente.js";
import { listerAlertesEcheance } from "../jobs/alerte-echeance.repository.js";
import { listerAlertesStock } from "../stock/stock.service.js";

export interface IndicateursJour {
  chiffreAffairesJour: number;
  margeEstimeeJour: number;
  nombreEcheances7j: number;
  nombreAlertesStock: number;
}

// Une ligne d'avoir (6.4) porte une quantité positive et un prix négatif : sa
// quantité et sa marge doivent se retrancher de celles de la vente d'origine,
// pas s'y ajouter — et l'inverse pour l'annulation d'une vente.
function construireSignesFactures(factures: { idFacture: number; type: string; sens: number }[]): Map<number, number> {
  return new Map(factures.map((f) => [f.idFacture, (f.type === "AVOIR" ? -1 : 1) * f.sens]));
}

// 11.1 : les factures d'un site qui comptent sur une période, avec leur jour et leur sens (−1 : vente annulée ce jour-là), lues dans les
// écritures de vente par leur index de date : charger toutes les factures du site pour filtrer en mémoire coûtait 1 à 2 s à 150 000 factures.
function ventesComptees(db: Db, siteId: number, bornes: BornesEcritures) {
  const ecritures = ecrituresNettes(db, bornes);
  return db
    .select({ facture: schema.facture, jour: ecritures.jour, sens: ecritures.sens })
    .from(ecritures)
    .innerJoin(schema.facture, eq(ecritures.idFacture, schema.facture.idFacture))
    .where(eq(schema.facture.siteId, siteId))
    .all()
    .map(({ facture, jour, sens }) => ({ ...facture, jour, sens }));
}

const ventesDuJour = (db: Db, siteId: number, jour: string) => ventesComptees(db, siteId, bornesJourDouala(jour));

// marge estimée d'une ligne de produit vendue (ou reprise par avoir : prix_applique est alors négatif, le signe vient de la facture) :
// prix réellement facturé (remise déduite) − coût de revient à jour de l'article (coût moyen pondéré, qui suit achats et transferts).
// Choix du gérant : la marge saisie sur la fiche (6.1) ne suit pas le coût moyen — coût 1 083, prix 2 500, marge affichée 1 500
// au lieu de 1 417. Estimée et non historique : le coût est celui d'aujourd'hui, pas un instantané pris à la vente. Sans coût de
// revient renseigné (0), tout le prix compterait comme marge : la marge saisie sur la fiche reste alors la référence.
function margeEstimeeDeLigne(produit: { coutRevient: number; margeValeur: number | null }, ligne: { prixApplique: number; quantite: number }): number {
  if (produit.coutRevient > 0) return Math.abs(ligne.prixApplique) - produit.coutRevient * ligne.quantite;
  return (produit.margeValeur ?? 0) * ligne.quantite;
}

// 9.3 : cartons KPI en tête de tableau de bord. La marge est "estimée" (voir margeEstimeeDeLigne). Les lignes
// d'abonnement/kit ne portent pas de marge dans le modèle actuel (5.1.1 ne
// prévoit pas de coût de revient pour les formules — non tranché ici).
export function calculerIndicateursJour(db: Db, siteId: number, aujourdHui: string): IndicateursJour {
  const facturesJour = ventesDuJour(db, siteId, aujourdHui);

  const chiffreAffairesJour = facturesJour.reduce((total, f) => total + f.sens * f.montantTotal, 0);

  const idsFactures = facturesJour.map((f) => f.idFacture);
  const lignes = idsFactures.length > 0 ? db.select().from(schema.ligneVente).where(inArray(schema.ligneVente.idFacture, idsFactures)).all() : [];

  const idsProduits = [...new Set(lignes.filter((l) => l.idProduit !== null).map((l) => l.idProduit as number))];
  const produits = idsProduits.length > 0 ? db.select().from(schema.produit).where(inArray(schema.produit.idProduit, idsProduits)).all() : [];
  const produitParId = new Map(produits.map((p) => [p.idProduit, p]));

  const signeParFacture = construireSignesFactures(facturesJour);
  const margeEstimeeJour = lignes.reduce((total, l) => {
    if (l.idProduit === null) return total;
    const produit = produitParId.get(l.idProduit);
    return total + (produit ? margeEstimeeDeLigne(produit, l) * signeParFacture.get(l.idFacture)! : 0);
  }, 0);

  return {
    chiffreAffairesJour,
    margeEstimeeJour,
    // le nom date des jalons par défaut (7 jours) : le compteur est celui de la liste « Abonnements à échéance », donc il suit le
    // jalon anticipé réglé en Paramètres ; l'écran l'intitule « Échéances à traiter », pas « < 7 j »
    nombreEcheances7j: listerAlertesEcheance(db, siteId, aujourdHui).length,
    nombreAlertesStock: listerAlertesStock(db, siteId).length,
  };
}

export interface PointEvolutionCA {
  date: string;
  montant: number;
}

// 9.3 : courbe d'évolution du CA sur une période glissante (7/30 jours),
// "filtrable... par famille d'activité" — même résolution de famille que la
// ventilation du CA du jour (8.6, resoudreLibelleFamilleLigne plus bas).
export function calculerEvolutionCA(db: Db, siteId: number, aujourdHui: string, nombreJours: number, libelleFamille?: string): PointEvolutionCA[] {
  const jours = genererPlageJours(aujourdHui, nombreJours);
  const premierJour = jours[0];

  const ventes = ventesComptees(db, siteId, { debut: bornesJourDouala(premierJour).debut });

  const montantParJour = new Map<string, number>();
  const ajouter = (jour: string, montant: number) => montantParJour.set(jour, (montantParJour.get(jour) ?? 0) + montant);

  if (!libelleFamille) {
    for (const v of ventes) ajouter(v.jour, v.sens * v.montantTotal);
  } else {
    const idsFactures = [...new Set(ventes.map((v) => v.idFacture))];
    const lignes = idsFactures.length > 0 ? db.select().from(schema.ligneVente).where(inArray(schema.ligneVente.idFacture, idsFactures)).all() : [];
    const resoudreFamille = creerResolveurFamilleLigne(db);
    const montantParFacture = new Map<number, number>();
    for (const ligne of lignes) {
      if (resoudreFamille(ligne) !== libelleFamille) continue;
      montantParFacture.set(ligne.idFacture, (montantParFacture.get(ligne.idFacture) ?? 0) + ligne.prixApplique);
    }
    // une même vente peut compter un jour et être annulée un autre
    for (const v of ventes) {
      const montant = montantParFacture.get(v.idFacture);
      if (montant !== undefined) ajouter(v.jour, v.sens * montant);
    }
  }

  return jours.map((date) => ({ date, montant: montantParJour.get(date) ?? 0 }));
}

// 8.6 : état des stocks — valorisation au coût de revient
export function calculerValorisationStock(db: Db, siteId: number): number {
  const produits = db
    .select()
    .from(schema.produit)
    .where(and(eq(schema.produit.siteId, siteId), eq(schema.produit.suiviStock, 1)))
    .all();
  // un stock négatif (articles vendus avant leur réception) n'est pas une dette de stock : il ne retranche rien
  return produits.reduce((total, p) => total + Math.max(0, p.quantiteStock) * p.coutRevient, 0);
}

export interface VentilationPaiement {
  mode: "CASH" | "CHEQUE" | "VIREMENT" | "MOBILE_MONEY";
  total: number;
}

const MODES_PAIEMENT: VentilationPaiement["mode"][] = ["CASH", "CHEQUE", "VIREMENT", "MOBILE_MONEY"];

// 8.6 : encaissements du jour ventilés par mode de paiement
export function listerEncaissementsJour(db: Db, siteId: number, aujourdHui: string): VentilationPaiement[] {
  const { debut, fin } = bornesJourDouala(aujourdHui);
  const lignes = db
    .select({ paiement: schema.paiement })
    .from(schema.paiement)
    .innerJoin(schema.facture, eq(schema.paiement.idFacture, schema.facture.idFacture))
    .where(and(eq(schema.facture.siteId, siteId), gte(schema.paiement.datePaiement, debut), lt(schema.paiement.datePaiement, fin)))
    .all();

  const totalParMode = new Map<string, number>();
  for (const l of lignes) totalParMode.set(l.paiement.mode, (totalParMode.get(l.paiement.mode) ?? 0) + l.paiement.montant);

  return MODES_PAIEMENT.map((mode) => ({ mode, total: totalParMode.get(mode) ?? 0 }));
}

export const LIBELLE_PRODUITS_SERVICES = "Produits & Services";
export const LIBELLE_SAV = "SAV";
export const LIBELLE_AUTRE = "Autre";

// résout le libellé de famille d'une ligne de vente : famille d'abonnement
// (ligne rattachée à un abonnement ou à un kit), sinon Produits & Services
// / SAV selon le type d'article (5.2, 5.3), pour couvrir toute nature de vente.
//
// 11.1 : une même formule/kit/article revient sur des milliers de lignes — le
// résolveur mémorise le résultat par origine au lieu de relire la base à chaque ligne.
//
// Une facture de dossier SAV (main-d'œuvre sans article, pièces de type BIEN) est du chiffre d'affaires SAV dans son
// ensemble : elle se repère une fois pour toutes par le lien du dossier, sans lecture par ligne.
export function creerResolveurFamilleLigne(db: Db): (ligne: typeof schema.ligneVente.$inferSelect) => string {
  const memo = new Map<string, string>();
  const facturesCorrigees = new Map<number, number>(); // ligne corrigée par un avoir → sa facture
  const facturesSav = new Set(
    db
      .select({ idFacture: schema.savDossier.idFacture })
      .from(schema.savDossier)
      .where(isNotNull(schema.savDossier.idFacture))
      .all()
      .map((d) => d.idFacture),
  );
  // une ligne d'avoir prend la famille de la ligne qu'elle corrige : un avoir sur une réparation reste du SAV
  const factureDOrigine = (ligne: typeof schema.ligneVente.$inferSelect): number => {
    if (ligne.ligneOrigineId === null) return ligne.idFacture;
    let idFacture = facturesCorrigees.get(ligne.ligneOrigineId);
    if (idFacture === undefined) {
      idFacture = db.select({ idFacture: schema.ligneVente.idFacture }).from(schema.ligneVente).where(eq(schema.ligneVente.idLigne, ligne.ligneOrigineId)).get()?.idFacture ?? ligne.idFacture;
      facturesCorrigees.set(ligne.ligneOrigineId, idFacture);
    }
    return idFacture;
  };
  return (ligne) => {
    if (facturesSav.size > 0 && facturesSav.has(factureDOrigine(ligne))) return LIBELLE_SAV;
    const cle = `${ligne.idFormule ?? ""}|${ligne.numeroAbonnement ?? ""}|${ligne.idKit ?? ""}|${ligne.idProduit ?? ""}`;
    let libelle = memo.get(cle);
    if (libelle === undefined) {
      libelle = resoudreLibelleFamilleLigne(db, ligne);
      memo.set(cle, libelle);
    }
    return libelle;
  };
}

function resoudreLibelleFamilleLigne(db: Db, ligne: typeof schema.ligneVente.$inferSelect): string {
  if (ligne.idFormule !== null || ligne.numeroAbonnement !== null) {
    const idFormule =
      ligne.idFormule ?? db.select().from(schema.abonnement).where(eq(schema.abonnement.numeroAbonnement, ligne.numeroAbonnement!)).get()?.idFormule;
    const formule = idFormule === undefined ? undefined : db.select().from(schema.formule).where(eq(schema.formule.idFormule, idFormule)).get();
    const famille = formule && db.select().from(schema.familleAbonnement).where(eq(schema.familleAbonnement.idFamille, formule.idFamille)).get();
    if (famille) return famille.libelle;
  }
  if (ligne.idKit !== null) {
    const kit = db.select().from(schema.kit).where(eq(schema.kit.idKit, ligne.idKit)).get();
    const famille = kit && db.select().from(schema.familleAbonnement).where(eq(schema.familleAbonnement.idFamille, kit.idFamille)).get();
    if (famille) return famille.libelle;
  }
  if (ligne.idProduit !== null) {
    const produit = db.select().from(schema.produit).where(eq(schema.produit.idProduit, ligne.idProduit)).get();
    return produit?.type === "SAV" ? LIBELLE_SAV : LIBELLE_PRODUITS_SERVICES;
  }
  return LIBELLE_AUTRE;
}

export interface VentilationCAFamille {
  libelle: string;
  montant: number;
}

// 8.6 : "Chiffre d'affaires — par famille d'activité (produits, abonnements
// TV, streaming, SAV)" — chaque famille d'abonnement (TV satellite comme
// streaming, structurellement identiques, 5.9) apparaît sous son propre
// libellé ; le hors-abonnement se regroupe sous Produits & Services / SAV.
export function calculerVentilationCAJour(db: Db, siteId: number, aujourdHui: string): VentilationCAFamille[] {
  const facturesJour = ventesDuJour(db, siteId, aujourdHui);

  const idsFactures = facturesJour.map((f) => f.idFacture);
  const lignes = idsFactures.length > 0 ? db.select().from(schema.ligneVente).where(inArray(schema.ligneVente.idFacture, idsFactures)).all() : [];

  const sensParFacture = new Map(facturesJour.map((f) => [f.idFacture, f.sens]));
  const totalParLibelle = new Map<string, number>();
  const resoudreFamille = creerResolveurFamilleLigne(db);
  for (const ligne of lignes) {
    const libelle = resoudreFamille(ligne);
    totalParLibelle.set(libelle, (totalParLibelle.get(libelle) ?? 0) + sensParFacture.get(ligne.idFacture)! * ligne.prixApplique);
  }

  return [...totalParLibelle.entries()].map(([libelle, montant]) => ({ libelle, montant })).sort((a, b) => b.montant - a.montant);
}

export interface MargeArticle {
  idProduit: number;
  libelle: string;
  quantiteVendue: number;
  margeEstimee: number;
}

// 6.1, 8.6 : "Marge / rentabilité — consolidée à partir du champ gain
// valeur/pourcentage, par famille et par article" — vue par article. Seuls
// les produits portent une marge dans le modèle actuel (9.3) : les lignes
// d'abonnement/kit/option sont ignorées, pas de coût de revient prévu pour
// les formules (5.1.1 — non tranché).
export function calculerMargeParArticleJour(db: Db, siteId: number, aujourdHui: string): MargeArticle[] {
  const facturesJour = ventesDuJour(db, siteId, aujourdHui);

  const idsFactures = facturesJour.map((f) => f.idFacture);
  const lignes = idsFactures.length > 0 ? db.select().from(schema.ligneVente).where(inArray(schema.ligneVente.idFacture, idsFactures)).all() : [];

  const signeParFacture = construireSignesFactures(facturesJour);
  const margeParProduit = new Map<number, MargeArticle>();
  const idsProduits = [...new Set(lignes.filter((l) => l.idProduit !== null).map((l) => l.idProduit as number))];
  const produits = idsProduits.length > 0 ? db.select().from(schema.produit).where(inArray(schema.produit.idProduit, idsProduits)).all() : [];
  const produitParId = new Map(produits.map((p) => [p.idProduit, p]));
  for (const ligne of lignes) {
    if (ligne.idProduit === null) continue;
    const produit = produitParId.get(ligne.idProduit);
    if (!produit) continue;

    const entree = margeParProduit.get(produit.idProduit) ?? { idProduit: produit.idProduit, libelle: produit.libelle, quantiteVendue: 0, margeEstimee: 0 };
    const signe = signeParFacture.get(ligne.idFacture)!;
    entree.quantiteVendue += ligne.quantite * signe;
    entree.margeEstimee += margeEstimeeDeLigne(produit, ligne) * signe;
    margeParProduit.set(produit.idProduit, entree);
  }

  return [...margeParProduit.values()].sort((a, b) => b.margeEstimee - a.margeEstimee);
}

// 8.6, 6.2 : commissions CANAL+ encore en période probatoire de 4 mois
export function listerCommissionsCanalplusEnCours(db: Db, siteId: number) {
  return db
    .select({ commission: schema.suiviCommissionCanalplus, abonnement: schema.abonnement, abonne: schema.abonne })
    .from(schema.suiviCommissionCanalplus)
    .innerJoin(schema.abonnement, eq(schema.suiviCommissionCanalplus.numeroAbonnement, schema.abonnement.numeroAbonnement))
    .innerJoin(schema.abonne, eq(schema.abonnement.idAbonne, schema.abonne.idAbonne))
    .where(and(eq(schema.abonnement.siteId, siteId), eq(schema.suiviCommissionCanalplus.statut, "EN_COURS"), eq(schema.suiviCommissionCanalplus.suspendue, 0)))
    .all();
}
