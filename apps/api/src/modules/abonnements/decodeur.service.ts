import { and, eq } from "drizzle-orm";
import type { Db } from "../../db/types.js";
import * as schema from "../../db/schema.js";
import { texteObligatoire } from "../../lib/champs-texte.js";
import { exigerNumeroSerieLibre, normaliserNumeroSerie } from "./numero-serie.js";

export function decodeurInstalle(db: Db, numeroAbonnement: number) {
  return db
    .select()
    .from(schema.materielAbonne)
    .where(and(eq(schema.materielAbonne.numeroAbonnement, numeroAbonnement), eq(schema.materielAbonne.typeMateriel, "DECODEUR"), eq(schema.materielAbonne.statut, "ACTIF")))
    .get();
}

// 3.2.2, 7.1 : saisie ou correction du numéro du décodeur d'un abonnement, sans vente ni mouvement de stock — un matériel réellement
// remplacé passe par l'échange (7.3), qui le facture. Le droit de corriger un numéro existant est vérifié par la route.
export function definirNumeroDecodeur(db: Db, params: { numeroAbonnement: number; numeroSerie: unknown; userId: number }): { numeroSerie: string } {
  const saisie = normaliserNumeroSerie(texteObligatoire(params.numeroSerie, "Le numéro du décodeur", 100))!;
  return db.transaction(() => {
    const abonnement = db.select().from(schema.abonnement).where(eq(schema.abonnement.numeroAbonnement, params.numeroAbonnement)).get();
    if (!abonnement) throw new Error(`Abonnement ${params.numeroAbonnement} introuvable`);
    if (abonnement.statut === "RESILIE") throw new Error("Cet abonnement est résilié : son matériel ne se modifie plus");

    const installe = decodeurInstalle(db, params.numeroAbonnement);
    if (installe?.numeroSerie === saisie) return { numeroSerie: saisie };
    exigerNumeroSerieLibre(db, saisie, params.numeroAbonnement);

    const idMateriel = installe
      ? (db.update(schema.materielAbonne).set({ numeroSerie: saisie }).where(eq(schema.materielAbonne.idMateriel, installe.idMateriel)).run(), installe.idMateriel)
      : db.insert(schema.materielAbonne).values({ numeroAbonnement: params.numeroAbonnement, typeMateriel: "DECODEUR", numeroSerie: saisie }).returning().get().idMateriel;

    // 11.5 : tracé au journal, pas dans l'historique de l'abonnement — celui-ci décrit les opérations vendues
    db.insert(schema.journalAudit)
      .values({
        utilisateurId: params.userId,
        action: installe?.numeroSerie ? "MODIFICATION" : "CREATION",
        tableCible: "materiel_abonne",
        idCible: String(idMateriel),
        valeurAvant: installe?.numeroSerie ? JSON.stringify({ numeroAbonnement: params.numeroAbonnement, numeroSerie: installe.numeroSerie }) : null,
        valeurApres: JSON.stringify({ numeroAbonnement: params.numeroAbonnement, numeroSerie: saisie }),
      })
      .run();
    return { numeroSerie: saisie };
  });
}
