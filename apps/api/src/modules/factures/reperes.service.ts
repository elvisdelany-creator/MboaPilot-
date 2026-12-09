import { and, asc, eq, isNotNull } from "drizzle-orm";
import type { ReperesFacture } from "@mboapilot/shared";
import type { Db } from "../../db/types.js";
import * as schema from "../../db/schema.js";
import { numeroAbonneCanalDe } from "../abonnes/numero-abonne-canal.service.js";

// 3.2.2, 6.7 : repères que le client retrouve sur sa facture — son n° d'abonné CANAL+ (absent tant que CANAL+ ne l'a pas donné), le matériel installé aujourd'hui sur l'abonnement
// vendu et la fin de la période payée. Lus en base, jamais repris de ce qu'enverrait la caisse.
export function reperesFacture(db: Db, idFacture: number): ReperesFacture {
  const facture = db.select().from(schema.facture).where(eq(schema.facture.idFacture, idFacture)).get();
  if (!facture) throw new Error(`Facture ${idFacture} introuvable`);

  const numeroAbonnement = db
    .select({ numero: schema.ligneVente.numeroAbonnement })
    .from(schema.ligneVente)
    .where(and(eq(schema.ligneVente.idFacture, idFacture), isNotNull(schema.ligneVente.numeroAbonnement)))
    .orderBy(asc(schema.ligneVente.idLigne))
    .get()?.numero;
  const abonnement = numeroAbonnement == null ? undefined : db.select().from(schema.abonnement).where(eq(schema.abonnement.numeroAbonnement, numeroAbonnement)).get();

  const materiels = abonnement
    ? db.select().from(schema.materielAbonne).where(and(eq(schema.materielAbonne.numeroAbonnement, abonnement.numeroAbonnement), eq(schema.materielAbonne.statut, "ACTIF"))).all()
    : [];
  const series = (type: string) => materiels.filter((m) => m.typeMateriel === type && m.numeroSerie).map((m) => m.numeroSerie!);

  return {
    numeroAbonne: facture.idAbonne === null ? null : numeroAbonneCanalDe(db, facture.idAbonne),
    numerosDecodeur: series("DECODEUR"),
    numerosCarte: series("CARTE_ACCES"),
    dateFin: abonnement?.dateFin ?? null,
  };
}
