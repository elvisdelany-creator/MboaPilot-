import { and, asc, eq, sql } from "drizzle-orm";
import { ligneAvecRemise, type LigneMontant, libelleAvecDuree } from "@mboapilot/shared";
import type { Db } from "../../db/types.js";
import * as schema from "../../db/schema.js";
import { paiementActif } from "./paiement.repository.js";
import { libelleLigneVente } from "./libelle-ligne.js";

export interface PaiementRecu {
  mode: "CASH" | "CHEQUE" | "VIREMENT" | "MOBILE_MONEY";
  montant: number;
  dateHeure: string;
}

export interface RecuFacture {
  idFacture: number;
  dateHeure: string;
  numeroAbonnement: number | null;
  lignes: LigneMontant[];
  total: number;
  // figé sur la facture à sa création, jamais recalculé avec le taux courant
  montantTaxe: number;
  // 13.1 : QR code de vérification
  jetonVerification: string;
  paiements: PaiementRecu[];
  // ce qui a changé depuis la vente : avoirs émis (montants négatifs), argent rendu, et ce que le client doit aujourd'hui
  avoirs: { idFacture: number; dateHeure: string; montant: number }[];
  rembourse: number;
  soldeDu: number;
}

// 6.7 : un client qui a perdu son ticket revient avec sa facture : le reçu d'une facture DÉJÀ ENCAISSÉE se reconstitue à l'identique de celui
// de la caisse (mêmes libellés, prix catalogue puis remise, taxe figée, QR), pour être réimprimé avec la mention DUPLICATA.
// Jamais une facture sans encaissement (6.4, règle 2), ni un avoir : seul le reçu d'une vente se réimprime.
export function construireRecuFacture(db: Db, idFacture: number): RecuFacture {
  const facture = db.select().from(schema.facture).where(eq(schema.facture.idFacture, idFacture)).get();
  if (!facture) throw new Error(`Facture ${idFacture} introuvable`);
  if (facture.type !== "VENTE") throw new Error("Seul le reçu d'une vente peut être réimprimé");
  if (facture.statut !== "VALIDEE") throw new Error("Une facture sans encaissement ne s'imprime pas : encaissez-la d'abord");

  const lignes = db
    .select({
      ligne: schema.ligneVente,
      libelleProduit: schema.produit.libelle,
      libelleKit: schema.kit.libelle,
      libelleOption: schema.optionComplement.libelle,
      libelleFormule: schema.formule.libelle,
      dureeCycles: schema.formule.dureeCycles,
    })
    .from(schema.ligneVente)
    .leftJoin(schema.produit, eq(schema.ligneVente.idProduit, schema.produit.idProduit))
    .leftJoin(schema.kit, eq(schema.ligneVente.idKit, schema.kit.idKit))
    .leftJoin(schema.optionComplement, eq(schema.ligneVente.idOption, schema.optionComplement.idOption))
    .leftJoin(schema.abonnement, eq(schema.ligneVente.numeroAbonnement, schema.abonnement.numeroAbonnement))
    // la formule vendue, et non celle de l'abonnement aujourd'hui
    .leftJoin(schema.formule, eq(sql`coalesce(${schema.ligneVente.idFormule}, ${schema.abonnement.idFormule})`, schema.formule.idFormule))
    .where(eq(schema.ligneVente.idFacture, idFacture))
    .orderBy(asc(schema.ligneVente.idLigne))
    .all();

  const lignesRecu = lignes.flatMap(({ ligne, libelleProduit, libelleKit, libelleOption, libelleFormule, dureeCycles }) => {
    // mêmes libellés qu'à la caisse : article × quantité, « kit — matériel », option, sinon la formule de l'abonnement
    const libelle = libelleProduit
      ? ligne.quantite > 1
        ? `${libelleProduit} × ${ligne.quantite}`
        : libelleProduit
      : libelleKit
        ? `${libelleKit} — matériel`
        : libelleAvecDuree(libelleLigneVente({ produit: null, kit: null, option: libelleOption, formule: libelleFormule }), ligne.quantite, dureeCycles ?? 1);
    // prix_applique est le net facturé : le prix catalogue de la ligne est net + remise
    return ligneAvecRemise(libelle, ligne.prixApplique + ligne.remise, ligne.remise, libelleProduit ? `Remise — ${libelleProduit}` : libelleKit ? "Promotion" : "Remise");
  });

  const actifs = db
    .select()
    .from(schema.paiement)
    .where(and(eq(schema.paiement.idFacture, idFacture), paiementActif(db)))
    .orderBy(asc(schema.paiement.idPaiement))
    .all();
  // le remboursement d'un avoir est enregistré sur la facture d'origine, en négatif : il se montre à part des encaissements
  const paiements = actifs.filter((p) => p.montant > 0).map((p) => ({ mode: p.mode, montant: p.montant, dateHeure: p.datePaiement }));
  const rembourse = actifs.filter((p) => p.montant < 0).reduce((total, p) => total - p.montant, 0);
  const avoirs = db
    .select({ idFacture: schema.facture.idFacture, dateHeure: schema.facture.dateCreation, montant: schema.facture.montantTotal })
    .from(schema.facture)
    .where(eq(schema.facture.factureOrigineId, idFacture))
    .orderBy(asc(schema.facture.idFacture))
    .all();
  const encaisse = paiements.reduce((total, p) => total + p.montant, 0) - rembourse;
  const soldeDu = Math.max(0, facture.montantTotal + avoirs.reduce((total, a) => total + a.montant, 0) - encaisse);

  return {
    idFacture: facture.idFacture,
    dateHeure: facture.dateCreation,
    numeroAbonnement: lignes.find((l) => l.ligne.numeroAbonnement !== null)?.ligne.numeroAbonnement ?? null,
    lignes: lignesRecu,
    total: facture.montantTotal,
    montantTaxe: facture.montantTaxe,
    jetonVerification: facture.jetonVerification,
    paiements,
    avoirs,
    rembourse,
    soldeDu,
  };
}
