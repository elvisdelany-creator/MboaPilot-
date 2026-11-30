import { and, eq, gte, lt, sql } from "drizzle-orm";
import type { Db } from "../../db/types.js";
import * as schema from "../../db/schema.js";

// Le chiffre d'affaires se lit dans les écritures de vente (schema.ecritureVente), à leur date : un jour terminé ne change plus, même si une
// facture est validée ou annulée ensuite.

export interface BornesEcritures {
  debut: string; // inclus, au format des horodatages SQLite (UTC)
  fin?: string; // exclu ; absente = jusqu'à aujourd'hui
}

const dansLesBornes = ({ debut, fin }: BornesEcritures) =>
  and(gte(schema.ecritureVente.dateEcriture, debut), fin === undefined ? undefined : lt(schema.ecritureVente.dateEcriture, fin));

// Une ligne par facture et par jour de Douala (UTC+1), avec le sens net du jour : +1 (vente), −1 (annulation). Annuler puis encaisser de nouveau
// le même jour (correction du moyen de paiement) ne change rien : la facture ne figure pas.
export function ecrituresNettes(db: Db, bornes: BornesEcritures) {
  const jour = sql<string>`date(${schema.ecritureVente.dateEcriture}, '+1 hour')`;
  return db
    .select({
      idFacture: schema.ecritureVente.idFacture,
      jour: jour.as("jour"),
      sens: sql<number>`sum(${schema.ecritureVente.sens})`.as("sens"),
      instant: sql<string>`min(${schema.ecritureVente.dateEcriture})`.as("instant"),
    })
    .from(schema.ecritureVente)
    .where(dansLesBornes(bornes))
    .groupBy(schema.ecritureVente.idFacture, jour)
    .having(sql`sum(${schema.ecritureVente.sens}) <> 0`)
    .as("ecritures_nettes");
}

// les factures d'un site qui ont une écriture dans la période : pour lire leurs lignes, leurs encaissements et leurs avoirs
export function facturesAyantEcriture(db: Db, siteId: number, bornes: BornesEcritures) {
  return and(
    eq(schema.facture.siteId, siteId),
    sql`${schema.facture.idFacture} in ${db.select({ id: schema.ecritureVente.idFacture }).from(schema.ecritureVente).where(dansLesBornes(bornes))}`,
  );
}

// ordre de grandeur du travail à faire sur une période (découpage en tranches des états et exports volumineux)
export function nombreEcritures(db: Db, siteId: number, bornes: BornesEcritures): number {
  return db
    .select({ nombre: sql<number>`count(*)` })
    .from(schema.ecritureVente)
    .innerJoin(schema.facture, eq(schema.ecritureVente.idFacture, schema.facture.idFacture))
    .where(and(eq(schema.facture.siteId, siteId), dansLesBornes(bornes)))
    .get()!.nombre;
}
