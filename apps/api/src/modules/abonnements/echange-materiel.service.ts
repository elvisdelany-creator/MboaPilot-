import { eq } from "drizzle-orm";
import { extraireTaxeDuTTC } from "@mboapilot/shared";
import type { Db } from "../../db/types.js";
import * as schema from "../../db/schema.js";
import { enregistrerMouvement } from "../stock/stock.repository.js";
import { trouverTauxGarantieEntreprise, trouverTauxTvaParSite } from "../entreprise/entreprise.repository.js";
import { creerPaiement } from "../factures/paiement.repository.js";
import { verifierBooleen, verifierEncaissementSaisi } from "../../lib/validation.js";
import { texteFacultatif, texteObligatoire } from "../../lib/champs-texte.js";
import { dernierIdHistorique, enregistrerOperationEnAttente, etatAbonnement } from "./operation-en-attente.repository.js";
import { exigerNumeroSerieLibre } from "./numero-serie.js";

export interface EchangerMaterielParams {
  siteId: number;
  userId: number;
  numeroAbonnement: number;
  idProduit: number; // référence catalogue du matériel de remplacement
  typeMateriel: string; // ex. DECODEUR, PARABOLE, CARTE_ACCES
  numeroSerie?: string;
  sousGarantie: boolean;
  motif: string; // ex. "panne", "vol"
  montantEncaisse: number;
  // 6.5 : moyen de paiement de l'encaissement — comptant par défaut ; le
  // Mobile Money suit son propre parcours dédié (paiement-mobile), jamais ici
  modePaiement?: "CASH" | "CHEQUE" | "VIREMENT";
  banque?: string; // chèque : "Banque" ; virement : "Banque émettrice"
  numeroCheque?: string;
  titulaireCheque?: string;
  dateCheque?: string;
  referenceVirement?: string;
}

export interface EchangeMaterielResultat {
  idMateriel: number;
  idFacture: number;
  // 13.1 : "QR code de vérification" — voir recrutement.service.ts
  jetonVerification: string;
  montantFacture: number;
  statutFacture: "BROUILLON" | "VALIDEE";
  montantTaxe: number;
}

// 7.3 : remplacement du matériel d'un abonné (panne/vol). Le numéro
// d'abonnement est conservé par défaut — la politique opérateur qui
// imposerait un nouveau numéro (3.2.2) est laissée à la couche appelante,
// non tranchée arbitrairement ici.
export function echangerMateriel(db: Db, params: EchangerMaterielParams): EchangeMaterielResultat {
  verifierEncaissementSaisi(params);
  // un texte non vide ("non") est « vrai » : l'échange passerait sous garantie, donc gratuit ou à tarif réduit
  verifierBooleen(params.sousGarantie, "Le champ sous garantie");
  const saisie = {
    typeMateriel: texteObligatoire(params.typeMateriel, "Le type de matériel", 50),
    motif: texteObligatoire(params.motif, "Le motif de l'échange", 200),
    numeroSerie: texteFacultatif(params.numeroSerie, "Le numéro de série", 100) ?? undefined,
  };
  // atomique : l'ancien matériel était marqué « remplacé » et le stock sorti avant la fin de l'opération
  return db.transaction(() => echangerMaterielSansTransaction(db, { ...params, ...saisie }));
}

function echangerMaterielSansTransaction(db: Db, params: EchangerMaterielParams): EchangeMaterielResultat {
  const abonnement = db
    .select()
    .from(schema.abonnement)
    .where(eq(schema.abonnement.numeroAbonnement, params.numeroAbonnement))
    .get();
  if (!abonnement) throw new Error(`Abonnement ${params.numeroAbonnement} introuvable`);
  // 4.3 : état terminal — un échange facturait le client et sortait un décodeur pour un abonnement qui n'existe plus
  if (abonnement.statut === "RESILIE") throw new Error("Cet abonnement est résilié : son matériel ne s'échange plus, créez un nouvel abonnement pour ce client");

  const produit = db.select().from(schema.produit).where(eq(schema.produit.idProduit, params.idProduit)).get();
  if (!produit) throw new Error(`Produit ${params.idProduit} introuvable`);
  // 2.5.2 : le matériel de remplacement sort du stock de CE site — le produit d'une autre boutique est refusé
  if (produit.siteId !== params.siteId) throw new Error("Ce produit n'appartient pas à ce site");
  // un décodeur ne peut pas être chez deux clients : la série du remplacement ne doit être active sur aucun autre abonnement
  exigerNumeroSerieLibre(db, params.numeroSerie, params.numeroAbonnement);

  const ancienMateriel = db
    .select()
    .from(schema.materielAbonne)
    .where(eq(schema.materielAbonne.numeroAbonnement, params.numeroAbonnement))
    .all()
    .filter((m) => m.statut === "ACTIF");

  // un échange vers la série déjà installée ne change rien au matériel mais serait facturé : faute de saisie, refusée avant toute écriture
  const serieSaisie = params.numeroSerie?.toUpperCase();
  if (serieSaisie && ancienMateriel.some((m) => m.numeroSerie?.trim().toUpperCase() === serieSaisie)) {
    throw new Error(`Le numéro de série « ${params.numeroSerie} » est déjà celui du matériel installé : un échange doit porter un nouveau numéro de série`);
  }

  // de quoi défaire l'échange s'il n'est jamais payé (annulation-facture.service.ts)
  const etatAvant = etatAbonnement(db, params.numeroAbonnement);
  const reperHistorique = dernierIdHistorique(db);

  for (const m of ancienMateriel) {
    db.update(schema.materielAbonne).set({ statut: "REMPLACE" }).where(eq(schema.materielAbonne.idMateriel, m.idMateriel)).run();
  }

  const nouveauMateriel = db
    .insert(schema.materielAbonne)
    .values({
      numeroAbonnement: params.numeroAbonnement,
      typeMateriel: params.typeMateriel,
      numeroSerie: params.numeroSerie,
    })
    .returning()
    .get();

  // 5.2 : le matériel de remplacement sort du stock du site, comme toute vente
  if (produit.suiviStock === 1) {
    enregistrerMouvement(db, {
      idProduit: params.idProduit,
      siteId: params.siteId,
      typeMouvement: "VENTE",
      quantite: 1,
      motif: `Échange matériel — abonnement n° ${params.numeroAbonnement}`,
      utilisateurId: params.userId,
    });
  }

  // 3.2.2 : historique des changements de matériel — numéros de série successifs, motif, garantie
  db.insert(schema.historiqueAbonnement)
    .values({
      numeroAbonnement: params.numeroAbonnement,
      typeChangement: "MATERIEL",
      valeurAvant: ancienMateriel.map((m) => m.numeroSerie).join(", ") || null,
      valeurApres: params.numeroSerie ?? null,
      motif: params.motif,
      utilisateurId: params.userId,
    })
    .run();

  // 7.3, 8.8 : "sous garantie (gratuit ou tarif réduit selon la politique)"
  // — tauxGarantiePourcent à 0 (gratuit) par défaut
  const montantFacture = params.sousGarantie ? Math.round((produit.prixVente * trouverTauxGarantieEntreprise(db)) / 100) : produit.prixVente;
  // 3.2.3, 6.1, 8.8 : "porte le total, la TVA/taxes le cas échéant" — figée
  // au taux en vigueur à cet instant, jamais recalculée après coup
  const montantTaxe = extraireTaxeDuTTC(montantFacture, trouverTauxTvaParSite(db, params.siteId));

  const facture = db
    .insert(schema.facture)
    .values({ siteId: params.siteId, idAbonne: abonnement.idAbonne, creePar: params.userId, montantTotal: montantFacture, montantTaxe })
    .returning()
    .get();

  db.insert(schema.ligneVente)
    .values({
      idFacture: facture.idFacture,
      idProduit: params.idProduit,
      numeroAbonnement: params.numeroAbonnement,
      prixApplique: montantFacture,
    })
    .run();

  let statutFacture: "BROUILLON" | "VALIDEE" = "BROUILLON";
  if (montantFacture === 0) {
    // rien à encaisser : aucune friction de caisse pour une facture à 0 FCFA
    db.update(schema.facture).set({ statut: "VALIDEE" }).where(eq(schema.facture.idFacture, facture.idFacture)).run();
    statutFacture = "VALIDEE";
  } else if (params.montantEncaisse > 0) {
    creerPaiement(db, {
      idFacture: facture.idFacture,
      mode: params.modePaiement ?? "CASH",
      montant: params.montantEncaisse,
      utilisateurId: params.userId,
      banque: params.banque,
      numeroCheque: params.numeroCheque,
      titulaireCheque: params.titulaireCheque,
      dateCheque: params.dateCheque,
      referenceVirement: params.referenceVirement,
    });
    db.update(schema.facture).set({ statut: "VALIDEE" }).where(eq(schema.facture.idFacture, facture.idFacture)).run();
    statutFacture = "VALIDEE";
  }

  // gardé aussi pour une vente payée : si son encaissement est annulé, l'opération pourra être défaite
  enregistrerOperationEnAttente(db, {
    idFacture: facture.idFacture,
    numeroAbonnement: params.numeroAbonnement,
    type: "ECHANGE_MATERIEL",
    avant: etatAvant,
    idHistoriqueAvant: reperHistorique,
    materiel: { idNouveau: nouveauMateriel.idMateriel, idsRemplaces: ancienMateriel.map((m) => m.idMateriel), idProduit: params.idProduit, siteId: params.siteId },
  });

  return {
    idMateriel: nouveauMateriel.idMateriel,
    idFacture: facture.idFacture,
    jetonVerification: facture.jetonVerification,
    montantFacture,
    statutFacture,
    montantTaxe,
  };
}
