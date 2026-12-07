import { and, asc, eq, inArray, isNotNull } from "drizzle-orm";
import type { Db } from "../../db/types.js";
import * as schema from "../../db/schema.js";
import { creerSuiviCommissionCanalplus } from "../abonnements/suivi-commission-canalplus.repository.js";

// Ce qui accompagne le passage d'une facture existante à VALIDEE (premier encaissement) et son retour à BROUILLON (encaissement annulé). Les
// écritures de vente, elles, sont posées par la base (déclencheurs, migration 0040). À appeler dans la transaction de l'encaissement.

export function validerFacture(db: Db, idFacture: number): void {
  db.update(schema.facture).set({ statut: "VALIDEE" }).where(eq(schema.facture.idFacture, idFacture)).run();

  // 6.2, 6.6 : recrutement dont le paiement était différé — la commission calculée alors devient un vrai suivi, la vente s'étant concrétisée
  const enAttente = db.select().from(schema.commissionCanalplusEnAttente).where(eq(schema.commissionCanalplusEnAttente.idFacture, idFacture)).get();
  if (enAttente) {
    // résilié avant d'avoir payé : l'encaissement tardif solde la dette, il n'ouvre pas de commission
    const resilie = db.select().from(schema.abonnement).where(eq(schema.abonnement.numeroAbonnement, enAttente.numeroAbonnement)).get()?.statut === "RESILIE";
    if (!resilie) creerSuiviCommissionCanalplus(db, {
      numeroAbonnement: enAttente.numeroAbonnement,
      vendeurId: enAttente.vendeurId,
      apporteurId: enAttente.apporteurId ?? undefined,
      montantCommission: enAttente.montantCommission,
      dateFinProbatoire: enAttente.dateFinProbatoire,
    });
    db.delete(schema.commissionCanalplusEnAttente).where(eq(schema.commissionCanalplusEnAttente.idFacture, idFacture)).run();
  }
  suspendreCommissions(db, idFacture, 0);
}

export function devaliderFacture(db: Db, idFacture: number): void {
  db.update(schema.facture).set({ statut: "BROUILLON" }).where(eq(schema.facture.idFacture, idFacture)).run();
  // aucune commission sur une vente qui n'est plus payée
  suspendreCommissions(db, idFacture, 1);
}

// abonnements dont cette facture est le RECRUTEMENT (la première vente qui les porte) : le réabonnement impayé d'un client ne remet pas en cause
// la commission de son recrutement
export function abonnementsRecrutesPar(db: Db, idFacture: number): number[] {
  const numeros = db
    .selectDistinct({ numero: schema.ligneVente.numeroAbonnement })
    .from(schema.ligneVente)
    .where(and(eq(schema.ligneVente.idFacture, idFacture), isNotNull(schema.ligneVente.numeroAbonnement)))
    .all()
    .map((l) => l.numero!);
  return numeros.filter((numero) => {
    const premiere = db
      .select({ idFacture: schema.facture.idFacture })
      .from(schema.ligneVente)
      .innerJoin(schema.facture, eq(schema.ligneVente.idFacture, schema.facture.idFacture))
      .where(and(eq(schema.ligneVente.numeroAbonnement, numero), eq(schema.facture.type, "VENTE")))
      .orderBy(asc(schema.facture.idFacture))
      .limit(1)
      .get();
    return premiere?.idFacture === idFacture;
  });
}

function suspendreCommissions(db: Db, idFacture: number, suspendue: 0 | 1): void {
  const numeros = abonnementsRecrutesPar(db, idFacture);
  if (numeros.length === 0) return;
  db.update(schema.suiviCommissionCanalplus).set({ suspendue }).where(inArray(schema.suiviCommissionCanalplus.numeroAbonnement, numeros)).run();
}
