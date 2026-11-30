import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../../db/types.js";
import * as schema from "../../db/schema.js";
import { estAnnule, MESSAGE_MOBILE_CONFIRME, paiementActif, transactionMobileReussie } from "./paiement.repository.js";
import { devaliderFacture } from "./validation-facture.js";

export interface AnnulerPaiementParams {
  idPaiement: number;
  userId: number;
}

export interface AnnulerPaiementResultat {
  idFacture: number;
  totalPaye: number;
  statutFacture: "BROUILLON" | "VALIDEE";
}

// 9.1, 11.5 : "Aucune opération destructrice (suppression de vente,
// annulation de paiement) sans confirmation et sans traçabilité" — corrige
// un encaissement mal saisi (mauvais mode, mauvais montant), distinct de
// l'avoir (6.4) qui corrige les lignes d'une facture déjà vendue. Rien n'est
// effacé : une ligne de montant opposé, datée d'aujourd'hui, annule
// l'encaissement, et les comptes des jours passés ne changent pas. La facture
// repasse BROUILLON si plus aucun encaissement ne subsiste.
export function annulerPaiement(db: Db, params: AnnulerPaiementParams): AnnulerPaiementResultat {
  // atomique : l'annulation, la facture et la commission changent ensemble
  return db.transaction(() => annulerPaiementSansTransaction(db, params));
}

function annulerPaiementSansTransaction(db: Db, params: AnnulerPaiementParams): AnnulerPaiementResultat {
  const paiement = db.select().from(schema.paiement).where(eq(schema.paiement.idPaiement, params.idPaiement)).get();
  if (!paiement) throw new Error(`Paiement ${params.idPaiement} introuvable`);
  if (paiement.annulationDe !== null) throw new Error("Une annulation ne s'annule pas : saisissez à nouveau l'encaissement");
  if (estAnnule(db, paiement.idPaiement)) throw new Error("Cet encaissement a déjà été annulé");
  // 6.6 : un paiement confirmé par l'opérateur n'est pas une erreur de saisie — l'argent a quitté le compte du client. L'annuler permettait
  // ensuite d'annuler la vente, avec la trace de sa transaction. Il se corrige par un avoir et un remboursement.
  if (paiement.montant > 0 && paiement.referenceTransaction && transactionMobileReussie(db, paiement.idFacture, paiement.referenceTransaction)) {
    throw new Error(MESSAGE_MOBILE_CONFIRME);
  }

  const totalDeLaFacture = () =>
    db
      .select({ total: sql<number>`coalesce(sum(${schema.paiement.montant}), 0)` })
      .from(schema.paiement)
      .where(eq(schema.paiement.idFacture, paiement.idFacture))
      .get()!.total;
  const totalPaye = totalDeLaFacture() - paiement.montant;
  // un encaissement déjà remboursé ne s'annule pas seul : il resterait de l'argent sorti sans jamais être entré
  if (paiement.montant > 0 && totalPaye < 0) {
    throw new Error("Cet encaissement a fait l'objet d'un remboursement : annulez d'abord le remboursement, puis l'encaissement");
  }

  db.insert(schema.journalAudit)
    .values({
      utilisateurId: params.userId,
      action: "SUPPRESSION",
      tableCible: "paiement",
      idCible: String(params.idPaiement),
      valeurAvant: JSON.stringify(paiement),
    })
    .run();

  // insertion directe : les contrôles d'un encaissement (détails du chèque, dépassement, paiement mobile en cours) ne concernent pas une
  // annulation. La référence Mobile Money, unique, reste à l'original.
  db.insert(schema.paiement)
    .values({
      idFacture: paiement.idFacture,
      mode: paiement.mode,
      montant: -paiement.montant,
      utilisateurId: params.userId,
      banque: paiement.banque,
      numeroCheque: paiement.numeroCheque,
      titulaireCheque: paiement.titulaireCheque,
      dateCheque: paiement.dateCheque,
      referenceVirement: paiement.referenceVirement,
      annulationDe: paiement.idPaiement,
    })
    .run();

  const facture = db.select().from(schema.facture).where(eq(schema.facture.idFacture, paiement.idFacture)).get()!;
  const resteUnEncaissement = db.select().from(schema.paiement).where(and(eq(schema.paiement.idFacture, paiement.idFacture), paiementActif(db))).get() !== undefined;
  // une vente déjà corrigée par un avoir reste VALIDEE : la sortir des ventes en laissant son avoir retirerait deux fois le même montant
  const corrigeeParAvoir = db.select().from(schema.facture).where(eq(schema.facture.factureOrigineId, paiement.idFacture)).get() !== undefined;

  let statutFacture = facture.statut;
  if (!resteUnEncaissement && !corrigeeParAvoir && statutFacture === "VALIDEE") {
    devaliderFacture(db, paiement.idFacture);
    statutFacture = "BROUILLON";
  }

  return { idFacture: paiement.idFacture, totalPaye, statutFacture };
}
