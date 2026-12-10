import { and, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import type { Db } from "../../db/types.js";
import * as schema from "../../db/schema.js";
import { enregistrerMouvement } from "../stock/stock.repository.js";
import { restituerComposantsKit } from "../stock/stock.service.js";
import { paiementActif, paiementMobileEnCours, transactionMobileReussie } from "./paiement.repository.js";
import { libelleLigneVente } from "./libelle-ligne.js";
import { etatAbonnement, type DetailsOperationEnAttente, type TypeOperationAbonnement } from "../abonnements/operation-en-attente.repository.js";

export interface AnnulerFactureEnAttenteParams {
  idFacture: number;
  userId: number;
}

export interface AnnulerFactureEnAttenteResultat {
  idFacture: number;
  montantTotal: number;
}

export interface VenteEnAttente {
  idFacture: number;
  dateCreation: string;
  montantTotal: number;
  client: string | null;
  type: "PRODUITS" | "ABONNEMENT" | TypeOperationAbonnement;
  // abonnement concerné : celui d'un recrutement qui s'annule avec la facture, ou celui qu'une opération a modifié
  numeroAbonnement: number | null;
  // pourquoi l'annulation est impossible pour l'instant (autre que le paiement en cours), sinon null
  blocage: string | null;
  // la vente a déjà compté ou reçu un encaissement : annulée, sa facture restera dans les comptes (sinon elle est effacée)
  resteAuxComptes: boolean;
  lignes: { libelle: string; quantite: number }[];
  // une transaction Mobile Money est encore ouverte : la vente peut aboutir, elle ne s'annule pas
  paiementEnCours: boolean;
}

type Facture = typeof schema.facture.$inferSelect;
type Nature = { type: "PRODUITS" } | { type: "ABONNEMENT"; numeroAbonnement: number } | { type: TypeOperationAbonnement; numeroAbonnement: number };

const MESSAGE_VENTE_DEBITEE =
  "Un paiement Mobile Money a abouti sur cette vente : le client a été débité. Elle ne s'annule pas ; enregistrez l'encaissement, puis remboursez le client par un avoir";
const MESSAGE_ABONNEMENT_EVOLUE = "L'abonnement a évolué depuis cette opération : annulez d'abord l'opération plus récente";
const MESSAGE_NON_ANNULABLE = "Cette vente ne peut pas être annulée ici : encaissez-la depuis la fiche du client, puis corrigez-la au besoin par un avoir";

// 6.4 : une facture BROUILLON « reste modifiable sans restriction » ; 9.1, 11.5 : aucune suppression de vente sans confirmation
// ni traçabilité. Une vente dont le paiement Mobile Money n'a jamais abouti laissait sa facture BROUILLON, son stock sorti et,
// pour un recrutement, un abonnement ACTIF jamais payé. Seules s'annulent ici :
//  - une vente de produits sans aucun encaissement ;
//  - un recrutement sans aucun encaissement, dont l'abonnement n'a connu aucune autre opération.
//  - un réabonnement, un changement de formule ou un échange de matériel jamais payé : la modification de l'abonnement est
//    défaite (operation_abonnement_en_attente), à condition qu'il n'ait pas évolué depuis.
// Une facture VALIDEE se corrige par un avoir. Une vente validée un jour puis redevenue impayée (encaissement annulé) s'annule de la même
// façon, mais sa facture reste, marquée annulée : les comptes des jours passés ne changent pas.
const encaissee = (db: Db, idFacture: number) => db.select().from(schema.paiement).where(and(eq(schema.paiement.idFacture, idFacture), paiementActif(db))).get() !== undefined;
const dossierSavDe = (db: Db, idFacture: number) => db.select().from(schema.savDossier).where(eq(schema.savDossier.idFacture, idFacture)).get();
// une vente qui a déjà compté (écritures) ou reçu un encaissement, même annulé, reste dans les comptes
const aUnPasse = (db: Db, idFacture: number) =>
  db.select().from(schema.ecritureVente).where(eq(schema.ecritureVente.idFacture, idFacture)).get() !== undefined ||
  db.select().from(schema.paiement).where(eq(schema.paiement.idFacture, idFacture)).get() !== undefined;

function lignesDeFacture(db: Db, idFacture: number) {
  return db.select().from(schema.ligneVente).where(eq(schema.ligneVente.idFacture, idFacture)).all();
}

function natureDeLaVente(db: Db, facture: Facture): Nature | null {
  if (facture.type !== "VENTE" || facture.statut !== "BROUILLON" || facture.annuleeLe) return null;
  if (encaissee(db, facture.idFacture)) return null;
  if (dossierSavDe(db, facture.idFacture)) return null;

  const operation = db.select().from(schema.operationAbonnementEnAttente).where(eq(schema.operationAbonnementEnAttente.idFacture, facture.idFacture)).get();
  if (operation) return { type: operation.type, numeroAbonnement: operation.numeroAbonnement };

  const lignes = lignesDeFacture(db, facture.idFacture);
  if (lignes.length === 0) return null;

  const uniquementProduits = lignes.every((l) => l.idProduit !== null && l.idKit === null && l.idOption === null && l.numeroAbonnement === null);
  if (uniquementProduits) return { type: "PRODUITS" };

  // recrutement : formule, kit et options d'un seul abonnement, sans article de stock isolé
  if (lignes.some((l) => l.idProduit !== null || (l.numeroAbonnement === null && l.idKit === null))) return null;
  const numeros = new Set(lignes.map((l) => l.numeroAbonnement).filter((n): n is number => n !== null));
  if (numeros.size !== 1) return null;
  const numeroAbonnement = [...numeros][0];
  if (!db.select().from(schema.abonnement).where(eq(schema.abonnement.numeroAbonnement, numeroAbonnement)).get()) return null;

  // une opération déjà annulée ne compte plus
  const autresLignes = db
    .select()
    .from(schema.ligneVente)
    .innerJoin(schema.facture, eq(schema.ligneVente.idFacture, schema.facture.idFacture))
    .where(and(eq(schema.ligneVente.numeroAbonnement, numeroAbonnement), ne(schema.ligneVente.idFacture, facture.idFacture), isNull(schema.facture.annuleeLe)))
    .get();
  if (autresLignes) return null;
  // la résiliation n'est pas une opération vendue : un recrutement jamais payé puis résilié s'annule, sinon il fallait l'encaisser
  const historique = db.select().from(schema.historiqueAbonnement).where(eq(schema.historiqueAbonnement.numeroAbonnement, numeroAbonnement)).all();
  if (historique.some((h) => !(h.typeChangement === "STATUT" && h.valeurApres === "RESILIE"))) return null;
  // une commission suspendue (recrutement redevenu impayé) disparaît avec la vente ; une commission active interdit l'annulation
  if (db.select().from(schema.suiviCommissionCanalplus).where(and(eq(schema.suiviCommissionCanalplus.numeroAbonnement, numeroAbonnement), eq(schema.suiviCommissionCanalplus.suspendue, 0))).get()) return null;
  return { type: "ABONNEMENT", numeroAbonnement };
}

export function annulerFactureEnAttente(db: Db, params: AnnulerFactureEnAttenteParams): AnnulerFactureEnAttenteResultat {
  // atomique : stock restitué, trace d'audit et suppressions s'écrivent ensemble
  return db.transaction(() => {
    const facture = db.select().from(schema.facture).where(eq(schema.facture.idFacture, params.idFacture)).get();
    if (!facture) throw new Error(`Facture ${params.idFacture} introuvable`);
    if (facture.type === "AVOIR") throw new Error("Un avoir ne s'annule pas : il corrige déjà une facture");
    if (facture.annuleeLe) throw new Error("Cette vente est déjà annulée");
    if (facture.statut === "VALIDEE") {
      throw new Error("Cette facture est déjà encaissée : elle se corrige par un avoir, pas par une annulation");
    }
    const nature = natureDeLaVente(db, facture);
    if (!nature) {
      throw new Error(
        "Seule une vente de produits ou un recrutement sans encaissement peut être annulé : cette facture porte un réabonnement, un changement d'abonnement, un échange de matériel ou un dossier SAV"
      );
    }
    // supprimer la vente effacerait aussi la transaction : la seule preuve, hors journal d'audit, que le client a payé
    if (transactionMobileReussie(db, facture.idFacture)) throw new Error(MESSAGE_VENTE_DEBITEE);
    if (paiementMobileEnCours(db, facture.idFacture)) {
      throw new Error("Un paiement Mobile Money est en cours sur cette vente : attendez son résultat avant de l'annuler");
    }
    const operation = operationEnAttente(db, facture.idFacture);
    if (operation && blocageOperation(db, operation)) throw new Error(MESSAGE_ABONNEMENT_EVOLUE);

    const lignes = lignesDeFacture(db, facture.idFacture);
    const transactions = db.select().from(schema.transactionMobileMoney).where(eq(schema.transactionMobileMoney.idFacture, facture.idFacture)).all();
    const motif = `Annulation de la vente en attente (facture n° ${facture.numero ?? facture.idFacture})`;

    const abonnement =
      nature.type === "ABONNEMENT"
        ? db.select().from(schema.abonnement).where(eq(schema.abonnement.numeroAbonnement, nature.numeroAbonnement)).get()
        : undefined;
    const materiels = abonnement ? db.select().from(schema.materielAbonne).where(eq(schema.materielAbonne.numeroAbonnement, abonnement.numeroAbonnement)).all() : [];
    const commissionEnAttente = db.select().from(schema.commissionCanalplusEnAttente).where(eq(schema.commissionCanalplusEnAttente.idFacture, facture.idFacture)).get();
    const commissionsSuspendues = abonnement ? db.select().from(schema.suiviCommissionCanalplus).where(eq(schema.suiviCommissionCanalplus.numeroAbonnement, abonnement.numeroAbonnement)).all() : [];
    const historique = abonnement ? db.select().from(schema.historiqueAbonnement).where(eq(schema.historiqueAbonnement.numeroAbonnement, abonnement.numeroAbonnement)).all() : [];
    const conservee = aUnPasse(db, facture.idFacture);
    const details = operation ? (JSON.parse(operation.details) as DetailsOperationEnAttente) : undefined;

    db.insert(schema.journalAudit)
      .values({
        utilisateurId: params.userId,
        action: "SUPPRESSION",
        tableCible: "facture",
        idCible: String(facture.idFacture),
        valeurAvant: JSON.stringify({ ...facture, lignes, transactionsMobileMoney: transactions, abonnement, materiels, commissionEnAttente, commissionsSuspendues, historique, operation: operation && { type: operation.type, numeroAbonnement: operation.numeroAbonnement, ...details } }),
      })
      .run();

    for (const ligne of lignes) {
      if (ligne.idKit !== null) {
        restituerComposantsKit(db, { idKit: ligne.idKit, siteId: facture.siteId, userId: params.userId, quantiteKits: ligne.quantite });
      } else if (ligne.idProduit !== null) {
        const produit = db.select().from(schema.produit).where(eq(schema.produit.idProduit, ligne.idProduit)).get();
        if (produit?.suiviStock === 1) {
          enregistrerMouvement(db, { idProduit: produit.idProduit, siteId: facture.siteId, typeMouvement: "RETOUR_CLIENT", quantite: ligne.quantite, motif, utilisateurId: params.userId });
        }
      }
    }

    if (operation && details) defaireOperation(db, operation, details);

    db.delete(schema.operationAbonnementEnAttente).where(eq(schema.operationAbonnementEnAttente.idFacture, facture.idFacture)).run();
    db.delete(schema.commissionCanalplusEnAttente).where(eq(schema.commissionCanalplusEnAttente.idFacture, facture.idFacture)).run();
    db.delete(schema.transactionMobileMoney).where(eq(schema.transactionMobileMoney.idFacture, facture.idFacture)).run();
    if (conservee) {
      db.update(schema.facture).set({ annuleeLe: sql`(datetime('now'))` }).where(eq(schema.facture.idFacture, facture.idFacture)).run();
    } else {
      db.delete(schema.ligneVente).where(eq(schema.ligneVente.idFacture, facture.idFacture)).run();
      db.delete(schema.facture).where(eq(schema.facture.idFacture, facture.idFacture)).run();
    }
    if (abonnement) {
      // les lignes des ventes conservées gardent leur formule vendue, plus le lien vers l'abonnement effacé
      db.update(schema.ligneVente).set({ numeroAbonnement: null }).where(eq(schema.ligneVente.numeroAbonnement, abonnement.numeroAbonnement)).run();
      db.delete(schema.suiviCommissionCanalplus).where(eq(schema.suiviCommissionCanalplus.numeroAbonnement, abonnement.numeroAbonnement)).run();
      db.delete(schema.materielAbonne).where(eq(schema.materielAbonne.numeroAbonnement, abonnement.numeroAbonnement)).run();
      db.delete(schema.historiqueAbonnement).where(eq(schema.historiqueAbonnement.numeroAbonnement, abonnement.numeroAbonnement)).run();
      db.delete(schema.alerteEcheance).where(eq(schema.alerteEcheance.numeroAbonnement, abonnement.numeroAbonnement)).run();
      db.delete(schema.abonnement).where(eq(schema.abonnement.numeroAbonnement, abonnement.numeroAbonnement)).run();
    }

    return { idFacture: facture.idFacture, montantTotal: facture.montantTotal };
  });
}

function operationEnAttente(db: Db, idFacture: number) {
  return db.select().from(schema.operationAbonnementEnAttente).where(eq(schema.operationAbonnementEnAttente.idFacture, idFacture)).get();
}

// Défaire une opération n'a de sens que si l'abonnement est encore tel qu'elle l'a laissé : sinon une opération plus récente
// (autre réabonnement, autre échange) repose dessus, et la rétablir écraserait son effet.
function blocageOperation(db: Db, operation: typeof schema.operationAbonnementEnAttente.$inferSelect): string | null {
  const details = JSON.parse(operation.details) as DetailsOperationEnAttente;
  if (operation.type === "ECHANGE_MATERIEL") {
    const materiel = details.materiel && db.select().from(schema.materielAbonne).where(eq(schema.materielAbonne.idMateriel, details.materiel.idNouveau)).get();
    return materiel && materiel.statut === "ACTIF" ? null : MESSAGE_ABONNEMENT_EVOLUE;
  }
  const actuel = etatAbonnement(db, operation.numeroAbonnement);
  const identique = (Object.keys(details.apres) as (keyof typeof actuel)[]).every((champ) => actuel[champ] === details.apres[champ]);
  return identique ? null : MESSAGE_ABONNEMENT_EVOLUE;
}

function defaireOperation(db: Db, operation: typeof schema.operationAbonnementEnAttente.$inferSelect, details: DetailsOperationEnAttente): void {
  if (operation.type === "ECHANGE_MATERIEL") {
    if (details.materiel) {
      db.delete(schema.materielAbonne).where(eq(schema.materielAbonne.idMateriel, details.materiel.idNouveau)).run();
      for (const idMateriel of details.materiel.idsRemplaces) {
        db.update(schema.materielAbonne).set({ statut: "ACTIF" }).where(eq(schema.materielAbonne.idMateriel, idMateriel)).run();
      }
    }
  } else {
    db.update(schema.abonnement).set(details.avant).where(eq(schema.abonnement.numeroAbonnement, operation.numeroAbonnement)).run();
  }
  if (details.idsHistorique.length > 0) {
    db.delete(schema.historiqueAbonnement).where(inArray(schema.historiqueAbonnement.idHisto, details.idsHistorique)).run();
  }
}

function libelleLigne(db: Db, ligne: typeof schema.ligneVente.$inferSelect): string {
  if (ligne.idProduit !== null) return db.select().from(schema.produit).where(eq(schema.produit.idProduit, ligne.idProduit)).get()?.libelle ?? "Article supprimé";
  if (ligne.idKit !== null) return db.select().from(schema.kit).where(eq(schema.kit.idKit, ligne.idKit)).get()?.libelle ?? "Kit supprimé";
  if (ligne.idOption !== null) return db.select().from(schema.optionComplement).where(eq(schema.optionComplement.idOption, ligne.idOption)).get()?.libelle ?? "Option supprimée";
  const formule = ligne.idFormule !== null ? db.select().from(schema.formule).where(eq(schema.formule.idFormule, ligne.idFormule)).get() : undefined;
  const famille = formule ? db.select().from(schema.familleAbonnement).where(eq(schema.familleAbonnement.idFamille, formule.idFamille)).get() : undefined;
  return formule ? `${famille ? `${famille.libelle} ` : ""}${formule.libelle}` : libelleLigneVente({ produit: null, kit: null, option: null, formule: null });
}

function natureNonAnnulable(db: Db, facture: Facture, lignes: (typeof schema.ligneVente.$inferSelect)[]): { type: "ABONNEMENT"; numeroAbonnement: number } | null {
  if (facture.annuleeLe || encaissee(db, facture.idFacture) || dossierSavDe(db, facture.idFacture)) return null;
  const numeroAbonnement = lignes.find((l) => l.numeroAbonnement !== null)?.numeroAbonnement;
  return numeroAbonnement == null ? null : { type: "ABONNEMENT", numeroAbonnement };
}

// Les ventes impayées d'un site : sans client elles n'apparaissent dans aucune fiche, leur stock reste sorti et un
// recrutement garde un abonnement ACTIF non payé.
export function listerVentesEnAttente(db: Db, siteId: number): VenteEnAttente[] {
  const brouillons = db
    .select()
    .from(schema.facture)
    .where(and(eq(schema.facture.siteId, siteId), eq(schema.facture.statut, "BROUILLON"), eq(schema.facture.type, "VENTE"), isNull(schema.facture.annuleeLe)))
    .orderBy(desc(schema.facture.idFacture))
    .all();

  const ventes: VenteEnAttente[] = [];
  for (const facture of brouillons) {
    // sans client ni fiche, une vente impayée n'apparaît nulle part ailleurs : même celles qui ne s'annulent pas ici sont signalées. Une
    // réparation en attente de retrait se suit, elle, dans le SAV.
    const lignes = lignesDeFacture(db, facture.idFacture);
    const annulable = natureDeLaVente(db, facture);
    const nature = annulable ?? natureNonAnnulable(db, facture, lignes);
    if (!nature) continue;
    const abonne = facture.idAbonne ? db.select().from(schema.abonne).where(eq(schema.abonne.idAbonne, facture.idAbonne)).get() : undefined;
    ventes.push({
      idFacture: facture.idFacture,
      dateCreation: facture.dateCreation,
      montantTotal: facture.montantTotal,
      client: abonne ? `${abonne.prenom} ${abonne.nom}`.trim() : null,
      type: nature.type,
      numeroAbonnement: nature.type === "PRODUITS" ? null : nature.numeroAbonnement,
      blocage: (() => {
        if (!annulable) return MESSAGE_NON_ANNULABLE;
        if (transactionMobileReussie(db, facture.idFacture)) return MESSAGE_VENTE_DEBITEE;
        const operation = operationEnAttente(db, facture.idFacture);
        return operation ? blocageOperation(db, operation) : null;
      })(),
      resteAuxComptes: aUnPasse(db, facture.idFacture),
      lignes: lignes.map((ligne) => ({ libelle: libelleLigne(db, ligne), quantite: ligne.quantite })),
      paiementEnCours: paiementMobileEnCours(db, facture.idFacture),
    });
  }
  return ventes;
}
