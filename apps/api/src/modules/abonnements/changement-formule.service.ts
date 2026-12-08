import { and, eq } from "drizzle-orm";
import { evaluerExpiration, extraireTaxeDuTTC, validerMigrationFormule, periodesRestantes } from "@mboapilot/shared";
import type { Db } from "../../db/types.js";
import * as schema from "../../db/schema.js";
import { trouverTauxTvaParSite } from "../entreprise/entreprise.repository.js";
import { creerPaiement } from "../factures/paiement.repository.js";
import { verifierEncaissementSaisi, verifierTotalAttendu } from "../../lib/validation.js";
import { dernierIdHistorique, enregistrerOperationEnAttente, etatAbonnement } from "./operation-en-attente.repository.js";

export interface ChangerFormuleParams {
  siteId: number;
  userId: number;
  // 4.3, 7.4 : horloge injectée — nécessaire pour vérifier que l'abonnement
  // n'est pas déjà expiré par la date, indépendamment du statut stocké (voir
  // plus bas), sur le même modèle que recrutement/réabonnement.
  aujourdHui: string;
  numeroAbonnement: number;
  idNouvelleFormule: number;
  // 3.2.2, 5.4.2, 7.4 : "l'historique du changement de formule (et des
  // compléments associés) est conservé" — chaque option doit être
  // compatible avec la nouvelle formule (formule_option_compat)
  idsOptions?: number[];
  montantEncaisse: number;
  // total affiché à la caisse : la migration est refusée si un prix a changé entre-temps (verifierTotalAttendu)
  totalAttendu?: number;
  // 6.5 : moyen de paiement de l'encaissement — comptant par défaut ; le
  // Mobile Money suit son propre parcours dédié (paiement-mobile), jamais ici
  modePaiement?: "CASH" | "CHEQUE" | "VIREMENT";
  banque?: string; // chèque : "Banque" ; virement : "Banque émettrice"
  numeroCheque?: string;
  titulaireCheque?: string;
  dateCheque?: string;
  referenceVirement?: string;
}

export interface ChangerFormuleResultat {
  numeroAbonnement: number;
  idFacture: number;
  // 13.1 : "QR code de vérification" — voir recrutement.service.ts
  jetonVerification: string;
  montantDifferentiel: number;
  statutFacture: "BROUILLON" | "VALIDEE";
  montantTaxe: number;
}

// 7.4 : changement de formule (migration) — ne s'applique qu'à un abonnement
// ACTIF, vers une formule de rang strictement supérieur dans la même
// famille. Contrairement au réabonnement (7.2), les dates de la période en
// cours ne sont jamais recalculées : seule la formule change.
export function changerFormule(db: Db, params: ChangerFormuleParams): ChangerFormuleResultat {
  verifierEncaissementSaisi(params);
  // atomique : la formule était modifiée et journalisée avant la validation des
  // options — une option incompatible changeait la gamme sans facture
  return db.transaction(() => changerFormuleSansTransaction(db, params));
}

function changerFormuleSansTransaction(db: Db, params: ChangerFormuleParams): ChangerFormuleResultat {
  const abonnement = db.select().from(schema.abonnement).where(eq(schema.abonnement.numeroAbonnement, params.numeroAbonnement)).get();
  if (!abonnement) throw new Error(`Abonnement ${params.numeroAbonnement} introuvable`);
  // 4.3, 7.4 : le job quotidien qui bascule le statut à EXPIRE ne tourne
  // qu'une fois par jour — un abonnement dont la date de fin est déjà
  // dépassée mais dont le statut affiche encore ACTIF ne doit pas pouvoir
  // migrer comme s'il s'agissait d'une période toujours en cours. Réévalué
  // ici avec la même logique que le job (evaluerExpiration), jamais en se
  // fiant seulement au statut stocké.
  if (evaluerExpiration(abonnement.statut, abonnement.dateFin, params.aujourdHui) !== "ACTIF") {
    throw new Error("Le changement de formule (migration) ne s'applique qu'à un abonnement actif (7.4)");
  }

  const formuleActuelle = db.select().from(schema.formule).where(eq(schema.formule.idFormule, abonnement.idFormule)).get();
  if (!formuleActuelle) throw new Error(`Formule ${abonnement.idFormule} introuvable`);
  const nouvelleFormule = db.select().from(schema.formule).where(eq(schema.formule.idFormule, params.idNouvelleFormule)).get();
  if (!nouvelleFormule) throw new Error(`Formule ${params.idNouvelleFormule} introuvable`);
  // 8.8 : une formule retirée de la vente ne se vend plus, migration comprise
  if (nouvelleFormule.actif !== 1) throw new Error(`La formule "${nouvelleFormule.libelle}" n'est plus en vente`);

  const validation = validerMigrationFormule(formuleActuelle, nouvelleFormule);
  if (!validation.autorise) throw new Error(validation.motif);
  // payé d'avance : l'écart, options comprises, est dû pour chaque période non terminée. Entre deux formules de durées différentes, les
  // prix ne se comparent pas période par période : un seul écart, comme avant
  const periodes =
    formuleActuelle.dureeCycles === nouvelleFormule.dureeCycles
      ? periodesRestantes(params.aujourdHui, abonnement.dateFin, formuleActuelle.dureeCycles, formuleActuelle.modeDuree)
      : 1;
  const montantDifferentiel = validation.montantDifferentiel * periodes;

  // de quoi défaire le changement s'il n'est jamais payé (annulation-facture.service.ts)
  const etatAvant = etatAbonnement(db, params.numeroAbonnement);
  const reperHistorique = dernierIdHistorique(db);

  db.insert(schema.historiqueAbonnement)
    .values({
      numeroAbonnement: params.numeroAbonnement,
      typeChangement: "FORMULE",
      valeurAvant: String(abonnement.idFormule),
      valeurApres: String(params.idNouvelleFormule),
      motif: "migration",
      utilisateurId: params.userId,
    })
    .run();

  db.update(schema.abonnement)
    .set({ idFormule: params.idNouvelleFormule })
    .where(eq(schema.abonnement.numeroAbonnement, params.numeroAbonnement))
    .run();

  // 3.2.2, 5.4.2, 7.4 : "ajuster ses options" lors de la migration — mêmes
  // règles de compatibilité et de tarif différencié que pour le
  // recrutement/réabonnement, vis-à-vis de la nouvelle formule
  // une option ne se vend qu'une fois par abonnement : un doublon est ignoré
  const optionsAppliquees = [...new Set(params.idsOptions ?? [])].map((idOption) => {
    const option = db.select().from(schema.optionComplement).where(eq(schema.optionComplement.idOption, idOption)).get();
    if (!option) throw new Error(`Option ${idOption} introuvable`);
    const compat = db
      .select()
      .from(schema.formuleOptionCompat)
      .where(and(eq(schema.formuleOptionCompat.idFormule, params.idNouvelleFormule), eq(schema.formuleOptionCompat.idOption, idOption)))
      .get();
    if (!compat) throw new Error(`Option "${option.libelle}" non compatible avec la formule "${nouvelleFormule.libelle}"`);
    return { idOption, prixApplique: (compat.prixSurcharge ?? option.prix) * periodes };
  });
  const prixOptions = optionsAppliquees.reduce((total, o) => total + o.prixApplique, 0);
  const montantTotal = montantDifferentiel + prixOptions;
  // la transaction annule la formule et l'historique déjà écrits plus haut
  verifierTotalAttendu(montantTotal, params.totalAttendu);

  // 3.2.3, 6.1, 8.8 : "porte le total, la TVA/taxes le cas échéant" — figée
  // au taux en vigueur à cet instant, jamais recalculée après coup
  const montantTaxe = extraireTaxeDuTTC(montantTotal, trouverTauxTvaParSite(db, params.siteId));

  const facture = db
    .insert(schema.facture)
    .values({ siteId: params.siteId, idAbonne: abonnement.idAbonne, creePar: params.userId, montantTotal, montantTaxe })
    .returning()
    .get();

  db.insert(schema.ligneVente)
    .values({ idFacture: facture.idFacture, numeroAbonnement: params.numeroAbonnement, quantite: periodes, prixApplique: montantDifferentiel })
    .run();

  for (const o of optionsAppliquees) {
    db.insert(schema.ligneVente)
      .values({ idFacture: facture.idFacture, idOption: o.idOption, numeroAbonnement: params.numeroAbonnement, quantite: periodes, prixApplique: o.prixApplique })
      .run();
  }

  let statutFacture: "BROUILLON" | "VALIDEE" = "BROUILLON";
  if (montantTotal === 0) {
    // rien à encaisser : une facture à 0 FCFA resterait sinon BROUILLON pour toujours (ni encaissable, ni imprimable — 6.4)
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
  enregistrerOperationEnAttente(db, { idFacture: facture.idFacture, numeroAbonnement: params.numeroAbonnement, type: "CHANGEMENT_FORMULE", avant: etatAvant, idHistoriqueAvant: reperHistorique });

  return {
    numeroAbonnement: params.numeroAbonnement,
    idFacture: facture.idFacture,
    jetonVerification: facture.jetonVerification,
    montantDifferentiel,
    statutFacture,
    montantTaxe,
  };
}
