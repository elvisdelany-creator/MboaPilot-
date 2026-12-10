import { numerosFactures } from "../factures/numero-facture.js";
import { and, asc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { bornesJourDouala, construireCsv, heureDouala, jourDouala } from "@mboapilot/shared";
import type { Db } from "../../db/types.js";
import * as schema from "../../db/schema.js";
import { ecrituresNettes, facturesAyantEcriture } from "../factures/ecritures-vente.js";
import { libelleLigneVente } from "../factures/libelle-ligne.js";

// Export comptable (offre Pro du cahier des charges) : deux journaux CSV pour la clôture du mois — les ventes (avec la TVA figée à la
// vente) et les encaissements (avec de quoi les retrouver sur le relevé bancaire). Le jour est celui de Douala, comme le tableau de
// bord : le comptable doit y retrouver les mêmes totaux que l'écran.

export interface PeriodeExport {
  du: string; // AAAA-MM-JJ, inclus
  au: string; // AAAA-MM-JJ, inclus
}

const JOURS_MAX = 366;
const MS_PAR_JOUR = 86_400_000;

function instantDuJour(valeur: unknown, nom: string): number {
  const correspondance = typeof valeur === "string" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(valeur) : null;
  const instant = correspondance ? Date.UTC(Number(correspondance[1]), Number(correspondance[2]) - 1, Number(correspondance[3])) : NaN;
  // aller-retour : 2026-02-30 est « bien formée » mais n'existe pas
  if (!correspondance || new Date(instant).toISOString().slice(0, 10) !== valeur) {
    throw new Error(`La date de ${nom} de la période doit être une date valide au format AAAA-MM-JJ`);
  }
  return instant;
}

export function verifierPeriodeExport(periode: PeriodeExport): void {
  const debut = instantDuJour(periode?.du, "début");
  const fin = instantDuJour(periode?.au, "fin");
  if (fin < debut) throw new Error("La période est inversée : la date de fin précède la date de début");
  if ((fin - debut) / MS_PAR_JOUR + 1 > JOURS_MAX) throw new Error(`La période est trop longue (${JOURS_MAX} jours au plus) : exportez année par année`);
}

// [debut, fin[ en UTC, au format des horodatages SQLite : couvre du premier au dernier jour de Douala
export function plage(periode: PeriodeExport) {
  return { debut: bornesJourDouala(periode.du).debut, fin: bornesJourDouala(periode.au).fin };
}

const dateFr = (horodatage: string) => jourDouala(horodatage).split("-").reverse().join("/");
const nomComplet = (prenom: string | null, nom: string | null) => (nom === null ? "Sans client" : `${prenom} ${nom}`);

export function paiementsDeLaPeriode(siteId: number, periode: PeriodeExport) {
  const { debut, fin } = plage(periode);
  return and(eq(schema.facture.siteId, siteId), gte(schema.paiement.datePaiement, debut), lt(schema.paiement.datePaiement, fin));
}

// Journal des ventes : une ligne par vente le jour où elle est validée (les ventes en attente de paiement n'en font pas partie, comme du
// chiffre d'affaires), les avoirs en négatif avec la facture qu'ils corrigent, et une ligne en négatif le jour où une vente est annulée. Un
// jour terminé ne change plus. Le plus ancien en premier.
export interface LigneJournalVentes {
  idFacture: number;
  // numéro présenté (« 1226-1 »), et celui de la facture corrigée pour un avoir
  numero: string;
  numeroOrigine: string;
  date: string; // AAAA-MM-JJ, jour de Douala
  type: "VENTE" | "AVOIR" | "ANNULATION";
  factureOrigineId: number | null;
  idAbonne: number | null;
  client: string;
  detail: string;
  totalTtc: number;
  taxe: number;
  totalHt: number;
  encaisse: number;
  resteAPayer: number;
}

// Les lignes du journal avant leur mise en forme : l'export comptable (CSV) et l'état des ventes s'appuient sur ce seul calcul.
export function listerJournalVentes(db: Db, siteId: number, periode: PeriodeExport): { lignes: LigneJournalVentes[] } {
  verifierPeriodeExport(periode);
  const filtre = facturesAyantEcriture(db, siteId, plage(periode));

  const ecritures = ecrituresNettes(db, plage(periode));
  const factures = db
    .select({
      facture: schema.facture,
      prenom: schema.abonne.prenom,
      nom: schema.abonne.nom,
      jour: ecritures.jour,
      sens: ecritures.sens,
      // dernier jour où la vente a compté : c'est sur cette ligne que se lisent l'encaissé et le reste à payer d'aujourd'hui. Sans écriture
      // après la fin de ce jour (23 h UTC = minuit à Douala), c'est lui : la recherche complète n'a lieu que pour les ventes reprises depuis
      dernierJourDeVente: sql<string | null>`case
        when not exists (select 1 from ecriture_vente x where x.id_facture = ${schema.facture}.id_facture and x.date_ecriture >= ${ecritures.jour} || ' 23:00:00') then ${ecritures.jour}
        else (select max(j) from (select date(y.date_ecriture, '+1 hour') as j from ecriture_vente y where y.id_facture = ${schema.facture}.id_facture group by j having sum(y.sens) > 0))
      end`,
    })
    .from(ecritures)
    .innerJoin(schema.facture, eq(ecritures.idFacture, schema.facture.idFacture))
    .leftJoin(schema.abonne, eq(schema.facture.idAbonne, schema.abonne.idAbonne))
    .where(eq(schema.facture.siteId, siteId))
    .orderBy(asc(ecritures.jour), asc(ecritures.instant), asc(schema.facture.idFacture))
    .all();

  // en une requête pour toute la période, jamais une par facture ni une liste de numéros (limite de variables de SQLite)
  const lignesDeVente = db
    .select({
      idFacture: schema.ligneVente.idFacture,
      quantite: schema.ligneVente.quantite,
      produit: schema.produit.libelle,
      kit: schema.kit.libelle,
      option: schema.optionComplement.libelle,
      formule: schema.formule.libelle,
    })
    .from(schema.ligneVente)
    .innerJoin(schema.facture, eq(schema.ligneVente.idFacture, schema.facture.idFacture))
    .leftJoin(schema.produit, eq(schema.ligneVente.idProduit, schema.produit.idProduit))
    .leftJoin(schema.kit, eq(schema.ligneVente.idKit, schema.kit.idKit))
    .leftJoin(schema.optionComplement, eq(schema.ligneVente.idOption, schema.optionComplement.idOption))
    .leftJoin(schema.abonnement, eq(schema.ligneVente.numeroAbonnement, schema.abonnement.numeroAbonnement))
    // la formule vendue, et non celle de l'abonnement aujourd'hui
    .leftJoin(schema.formule, eq(sql`coalesce(${schema.ligneVente.idFormule}, ${schema.abonnement.idFormule})`, schema.formule.idFormule))
    .where(filtre)
    .orderBy(asc(schema.ligneVente.idLigne))
    .all();
  const detailParFacture = new Map<number, string[]>();
  for (const l of lignesDeVente) {
    const libelle = libelleLigneVente(l);
    detailParFacture.set(l.idFacture, [...(detailParFacture.get(l.idFacture) ?? []), `${l.quantite} × ${libelle}`]);
  }

  const encaisse = new Map(
    db
      .select({ idFacture: schema.paiement.idFacture, total: sql<number>`sum(${schema.paiement.montant})` })
      .from(schema.paiement)
      .innerJoin(schema.facture, eq(schema.paiement.idFacture, schema.facture.idFacture))
      .where(filtre)
      .groupBy(schema.paiement.idFacture)
      .all()
      .map((p) => [p.idFacture, p.total]),
  );

  // avoirs de ces ventes, émis à n'importe quelle date : comme les encaissements, le reste à payer est celui d'aujourd'hui
  const avoirsParVente = new Map(
    db
      .select({ idOrigine: schema.facture.factureOrigineId, total: sql<number>`sum(${schema.facture.montantTotal})` })
      .from(schema.facture)
      .where(
        and(
          eq(schema.facture.type, "AVOIR"),
          inArray(schema.facture.factureOrigineId, db.select({ id: schema.facture.idFacture }).from(schema.facture).where(filtre)),
        ),
      )
      .groupBy(schema.facture.factureOrigineId)
      .all()
      .map((a) => [a.idOrigine, a.total]),
  );

  const numerosOrigine = numerosFactures(db, factures.flatMap(({ facture: f }) => (f.factureOrigineId === null ? [] : [f.factureOrigineId])));
  const lignes = factures.map(({ facture: f, prenom, nom, jour, sens, dernierJourDeVente }): LigneJournalVentes => {
    // une seule ligne porte la situation actuelle d'une vente : jamais comptée deux fois, ni sur une annulation
    const actuelle = sens > 0 && f.statut === "VALIDEE" && jour === dernierJourDeVente;
    const paye = actuelle ? (encaisse.get(f.idFacture) ?? 0) : 0;
    // même règle que l'application (solde = total + avoirs − encaissé) : une vente remboursée par avoir n'est pas une dette ; un avoir
    // non remboursé est un crédit du client (négatif). L'avoir lui-même est déjà déduit de sa vente : jamais une dette.
    const reste = !actuelle || f.type === "AVOIR" ? 0 : f.montantTotal + (avoirsParVente.get(f.idFacture) ?? 0) - paye;
    // « || 0 » : pas de « -0 » dans les fichiers
    const signe = (montant: number) => sens * montant || 0;
    return {
      idFacture: f.idFacture,
      numero: f.numero ?? String(f.idFacture),
      numeroOrigine: f.factureOrigineId === null ? "" : (numerosOrigine.get(f.factureOrigineId) ?? String(f.factureOrigineId)),
      date: jour,
      type: sens < 0 ? "ANNULATION" : f.type,
      factureOrigineId: f.factureOrigineId,
      idAbonne: f.idAbonne,
      client: nomComplet(prenom, nom),
      detail: (detailParFacture.get(f.idFacture) ?? []).join(" + "),
      totalTtc: signe(f.montantTotal),
      taxe: signe(f.montantTaxe),
      totalHt: signe(f.montantTotal - f.montantTaxe),
      encaisse: paye,
      resteAPayer: reste,
    };
  });
  return { lignes };
}

const dateFrancaise = (jour: string) => jour.split("-").reverse().join("/");

export function exporterJournalVentesCsv(db: Db, siteId: number, periode: PeriodeExport): { csv: string; nombre: number } {
  const { lignes } = listerJournalVentes(db, siteId, periode);
  const donnees = lignes.map(ligneCsvVentes);
  return { csv: construireCsv(ENTETES_VENTES, donnees, ";"), nombre: donnees.length };
}

export const ENTETES_VENTES = ["Date", "N° facture", "Type", "Facture d'origine", "N° client", "Client", "Détail", "Total TTC", "dont TVA", "Total HT", "Encaissé", "Reste à payer"];

export const LIBELLE_TYPE_JOURNAL = { VENTE: "Vente", AVOIR: "Avoir", ANNULATION: "Annulation" } as const;

export const ligneCsvVentes = (l: LigneJournalVentes) => [
  dateFrancaise(l.date),
  l.numero,
  LIBELLE_TYPE_JOURNAL[l.type],
  l.numeroOrigine,
  l.idAbonne ?? "",
  l.client,
  l.detail,
  l.totalTtc,
  l.taxe,
  l.totalHt,
  l.encaisse,
  l.resteAPayer,
];

const LIBELLE_MODE = { CASH: "Espèces", CHEQUE: "Chèque", VIREMENT: "Virement", MOBILE_MONEY: "Mobile Money" } as const;
const LIBELLE_RAPPROCHEMENT = { EN_ATTENTE: "En attente", RAPPROCHE: "Rapproché" } as const;

// Journal des encaissements : un paiement par ligne, sur sa propre date (un acompte et son solde tombent chacun dans leur mois).
// Un remboursement (avoir) est en négatif, comme l'annulation d'un encaissement, à sa date. La banque et la référence servent à le retrouver
// sur le relevé.
export function exporterJournalEncaissementsCsv(db: Db, siteId: number, periode: PeriodeExport): { csv: string; nombre: number } {
  verifierPeriodeExport(periode);
  const lignes = lignesEncaissements(db, siteId, periode);
  return { csv: construireCsv(ENTETES_ENCAISSEMENTS, lignes, ";"), nombre: lignes.length };
}

export const ENTETES_ENCAISSEMENTS = ["Date", "Heure", "N° paiement", "N° facture", "Client", "Mode", "Montant", "Banque", "Référence", "Rapprochement", "Encaissé par"];

// Les lignes du journal des encaissements d'une période (sans contrôle de la période : l'appelant l'a vérifiée, ou découpe une période vérifiée)
export function lignesEncaissements(db: Db, siteId: number, periode: PeriodeExport) {
  const annulation = alias(schema.paiement, "annulation");
  const paiements = db
    .select({ paiement: schema.paiement, numeroFacture: schema.facture.numero, idAnnulation: annulation.idPaiement, prenom: schema.abonne.prenom, nom: schema.abonne.nom, auteurPrenom: schema.utilisateur.prenom, auteurNom: schema.utilisateur.nom })
    .from(schema.paiement)
    .leftJoin(annulation, eq(annulation.annulationDe, schema.paiement.idPaiement))
    .innerJoin(schema.facture, eq(schema.paiement.idFacture, schema.facture.idFacture))
    .leftJoin(schema.abonne, eq(schema.facture.idAbonne, schema.abonne.idAbonne))
    .leftJoin(schema.utilisateur, eq(schema.paiement.utilisateurId, schema.utilisateur.idUser))
    .where(paiementsDeLaPeriode(siteId, periode))
    .orderBy(asc(schema.paiement.datePaiement), asc(schema.paiement.idPaiement))
    .all();

  const reference = (p: typeof schema.paiement.$inferSelect) =>
    (p.mode === "CHEQUE" ? p.numeroCheque : p.mode === "VIREMENT" ? p.referenceVirement : p.mode === "MOBILE_MONEY" ? p.referenceTransaction : null) ?? "";
  return paiements.map(({ paiement: p, numeroFacture, idAnnulation, prenom, nom, auteurPrenom, auteurNom }) => [
    dateFr(p.datePaiement),
    heureDouala(p.datePaiement),
    p.idPaiement,
    numeroFacture ?? String(p.idFacture),
    nomComplet(prenom, nom),
    LIBELLE_MODE[p.mode],
    p.montant,
    p.banque ?? "",
    p.annulationDe === null ? reference(p) : [`Annulation de l'encaissement n° ${p.annulationDe}`, reference(p)].filter(Boolean).join(" — "),
    idAnnulation !== null ? "Annulé" : p.statutRapprochement ? LIBELLE_RAPPROCHEMENT[p.statutRapprochement] : "—",
    auteurNom === null ? "" : `${auteurPrenom} ${auteurNom}`,
  ]);
}

export interface ApercuExportComptable {
  ventes: { nombre: number; totalTtc: number; totalTva: number };
  encaissements: { nombre: number; total: number };
}

// ce que contiendront les deux fichiers, avant de les télécharger : le comptable le compare à ses propres totaux
export function apercuExportComptable(db: Db, siteId: number, periode: PeriodeExport): ApercuExportComptable {
  verifierPeriodeExport(periode);
  const ecritures = ecrituresNettes(db, plage(periode));
  const ventes = db
    .select({
      nombre: sql<number>`count(*)`,
      totalTtc: sql<number>`coalesce(sum(${ecritures.sens} * ${schema.facture.montantTotal}), 0)`,
      totalTva: sql<number>`coalesce(sum(${ecritures.sens} * ${schema.facture.montantTaxe}), 0)`,
    })
    .from(ecritures)
    .innerJoin(schema.facture, eq(ecritures.idFacture, schema.facture.idFacture))
    .where(eq(schema.facture.siteId, siteId))
    .get()!;
  const encaissements = db
    .select({ nombre: sql<number>`count(*)`, total: sql<number>`coalesce(sum(${schema.paiement.montant}), 0)` })
    .from(schema.paiement)
    .innerJoin(schema.facture, eq(schema.paiement.idFacture, schema.facture.idFacture))
    .where(paiementsDeLaPeriode(siteId, periode))
    .get()!;
  return { ventes, encaissements };
}
