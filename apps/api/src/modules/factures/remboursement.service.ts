import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import type { Db } from "../../db/types.js";
import * as schema from "../../db/schema.js";
import { verifierEntier } from "../../lib/validation.js";
import { creerPaiement } from "./paiement.repository.js";

export const MODES_REMBOURSEMENT = ["CASH", "CHEQUE", "VIREMENT", "MOBILE_MONEY"] as const;

export interface RemboursementInput {
  mode: (typeof MODES_REMBOURSEMENT)[number];
  // absent = tout ce qui est dû au client (ou, avec un avoir, le montant de l'avoir dans cette limite)
  montant?: number;
}

type Facture = typeof schema.facture.$inferSelect;

function totalPaiements(db: Db, idFacture: number): number {
  return Number(db.select({ total: sql<number>`coalesce(sum(${schema.paiement.montant}), 0)` }).from(schema.paiement).where(eq(schema.paiement.idFacture, idFacture)).get()?.total ?? 0);
}

function totalAvoirs(db: Db, idFacture: number): number {
  return Number(db.select({ total: sql<number>`coalesce(sum(${schema.facture.montantTotal}), 0)` }).from(schema.facture).where(eq(schema.facture.factureOrigineId, idFacture)).get()?.total ?? 0);
}

// ce que le client a payé au-delà de ce que la facture lui coûte encore, une fois ses avoirs déduits
export function montantARembourser(db: Db, facture: Facture): number {
  if (facture.annuleeLe || facture.type !== "VENTE") return 0;
  return Math.max(0, totalPaiements(db, facture.idFacture) - (facture.montantTotal + totalAvoirs(db, facture.idFacture)));
}

// Le remboursement est un paiement NÉGATIF sur la facture d'origine : il ramène son solde à 0 et se déduit du théorique de la clôture
// de caisse, par mode de paiement. Plafonné à ce que le client a réellement payé en trop.
export function enregistrerRemboursement(db: Db, facture: Facture, remboursement: RemboursementInput, userId: number, parDefautAuPlus = Infinity): number {
  if (!(MODES_REMBOURSEMENT as readonly string[]).includes(remboursement.mode)) {
    throw new Error(`Mode de remboursement inconnu — attendu : ${MODES_REMBOURSEMENT.join(", ")}`);
  }
  verifierEntier(remboursement.montant, "Le montant remboursé", { min: 1, nullable: false, message: "Le montant remboursé doit être un entier positif en FCFA" });

  const remboursable = montantARembourser(db, facture);
  if (remboursable <= 0) {
    throw new Error("Aucun remboursement n'est dû sur cette facture : elle n'a pas été payée ou a déjà été remboursée");
  }
  const montant = remboursement.montant ?? Math.min(parDefautAuPlus, remboursable);
  if (montant > remboursable) {
    throw new Error(`Le remboursement (${montant}) dépasse ce qui est dû au client sur cette facture (${remboursable})`);
  }

  creerPaiement(db, { idFacture: facture.idFacture, mode: remboursement.mode, montant: -montant, utilisateurId: userId });
  return montant;
}

// remboursement fait après l'avoir : le client revient, ou l'argent n'était pas disponible ce jour-là
export function rembourserFacture(db: Db, params: { idFacture: number; remboursement: RemboursementInput; userId: number }): { montantRembourse: number; resteARembourser: number } {
  return db.transaction(() => {
    const facture = db.select().from(schema.facture).where(eq(schema.facture.idFacture, params.idFacture)).get();
    if (!facture) throw new Error(`Facture ${params.idFacture} introuvable`);
    const montantRembourse = enregistrerRemboursement(db, facture, params.remboursement, params.userId);
    return { montantRembourse, resteARembourser: montantARembourser(db, facture) };
  });
}

function nomClient(db: Db, idAbonne: number | null): string | null {
  const abonne = idAbonne === null ? undefined : db.select().from(schema.abonne).where(eq(schema.abonne.idAbonne, idAbonne)).get();
  return abonne ? `${abonne.prenom} ${abonne.nom}`.trim() : null;
}

// tout ce que la boutique doit encore rendre, de la facture la plus récente à la plus ancienne : seule une facture qui porte un avoir peut
// avoir été payée au-delà de ce qu'elle coûte
export function listerARembourser(db: Db, siteId: number) {
  const corrigees = db
    .select()
    .from(schema.facture)
    .where(
      and(
        eq(schema.facture.siteId, siteId),
        eq(schema.facture.type, "VENTE"),
        isNull(schema.facture.annuleeLe),
        sql`exists (select 1 from facture a where a.facture_origine_id = ${schema.facture.idFacture})`,
      ),
    )
    .orderBy(desc(schema.facture.idFacture))
    .all();

  return corrigees
    .map((facture) => ({
      idFacture: facture.idFacture,
      dateCreation: facture.dateCreation,
      client: nomClient(db, facture.idAbonne),
      montantARembourser: montantARembourser(db, facture),
    }))
    .filter((f) => f.montantARembourser > 0);
}

const NOMBRE_VENTES_RECENTES = 10;

// les ventes du comptoir sans client : aucune fiche ne les montre, c'est d'ici qu'elles se corrigent. Les impayées ont leur propre liste
// (« Ventes sans encaissement »). `numero` retrouve une vente ancienne à partir de son reçu.
export function listerVentesSansClient(db: Db, siteId: number, numero?: string) {
  const requete = db
    .select()
    .from(schema.facture)
    .where(
      and(
        eq(schema.facture.siteId, siteId),
        eq(schema.facture.type, "VENTE"),
        eq(schema.facture.statut, "VALIDEE"),
        isNull(schema.facture.idAbonne),
        isNull(schema.facture.annuleeLe),
        // « 1226-1 » ; un reçu antérieur à ce format porte le numéro d'origine
        numero === undefined ? undefined : or(eq(schema.facture.numero, numero), and(isNull(schema.facture.numero), eq(schema.facture.idFacture, Number(numero) || -1))),
      ),
    )
    .orderBy(desc(schema.facture.idFacture))
    .limit(NOMBRE_VENTES_RECENTES);

  return requete.all().map((facture) => ({
    idFacture: facture.idFacture,
    dateCreation: facture.dateCreation,
    montantTotal: facture.montantTotal,
    montantAvoirs: totalAvoirs(db, facture.idFacture),
    montantARembourser: montantARembourser(db, facture),
    paiements: db.select().from(schema.paiement).where(eq(schema.paiement.idFacture, facture.idFacture)).all(),
  }));
}
