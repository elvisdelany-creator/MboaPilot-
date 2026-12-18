import { and, eq } from "drizzle-orm";
import { calculerDateFin, calculerPrixKitHorsFormule, materielAuTarifNormal, extraireTaxeDuTTC } from "@mboapilot/shared";
import type { Db } from "../../db/types.js";
import * as schema from "../../db/schema.js";
import { creerAbonne, type AbonneInput } from "../abonnes/abonne.repository.js";
import { construireKitCalcul } from "../catalogue/kit-mapper.js";
import { exigerComptePartageDisponible } from "../comptes-partages/compte-partage.repository.js";
import { exigerApporteurActif, trouverApporteur } from "../apporteurs/apporteur.repository.js";
import { exigerRemiseAutorisee, trouverTauxCommissionVendeurParSite, trouverTauxTvaParSite } from "../entreprise/entreprise.repository.js";
import { decrementerComposantsKit } from "../stock/stock.service.js";
import { creerPaiement } from "../factures/paiement.repository.js";
import { creerSuiviCommissionCanalplus } from "./suivi-commission-canalplus.repository.js";
import { exigerNumeroSerieLibre, normaliserNumeroSerie } from "./numero-serie.js";
import { appliquerNumeroAbonneCanalAuRecrutement } from "../abonnes/numero-abonne-canal.service.js";
import { verifierEncaissementSaisi, verifierTotalAttendu, lireNombrePeriodes } from "../../lib/validation.js";

export interface RecruterAbonneParams {
  siteId: number;
  userId: number;
  aujourdHui: string; // horloge injectée pour testabilité (4.2 : date du jour par défaut)
  abonne: { idAbonne: number } | Omit<AbonneInput, "siteId">;
  idFormule: number;
  idKit?: number;
  // 3.2.2, 7.1 : "Décodeur/carte d'accès effectivement installés chez un
  // abonné (numéros de série)" — uniquement pertinent si idKit est fourni
  // (recrutement TV satellite avec matériel physique, pas un compte streaming)
  typeMateriel?: string; // ex. DECODEUR, PARABOLE, CARTE_ACCES — "DECODEUR" par défaut
  numeroSerie?: string;
  // n° d'abonné attribué par CANAL+, s'il est déjà connu au moment de la vente (sinon saisi plus tard sur la fiche du client)
  numeroAbonneCanal?: string;
  // 3.2.2, 5.4.2 : options complémentaires (ex. Option English Plus) —
  // chacune doit être compatible avec la formule choisie (formule_option_compat)
  idsOptions?: number[];
  dateDebut?: string;
  montantEncaisse: number;
  // total affiché à la caisse : le recrutement est refusé si un prix a changé entre-temps (verifierTotalAttendu)
  totalAttendu?: number;
  apporteurId?: number;
  idComptePartage?: number; // 5.9 : écran/profil affecté sur un compte streaming mutualisé
  // 6.4, 7.1 : "remise ponctuelle" ou "tarif préférentiel apporteur" — montant
  // en FCFA déduit du prix de la formule (jamais du kit, qui a sa propre
  // règle de prix dynamique, 5.1.1)
  remise?: number;
  // périodes de la formule payées en une fois (6 mois, un an) ; absent = une seule
  nombrePeriodes?: number;
  // 6.5 : moyen de paiement de l'encaissement — comptant par défaut ; le
  // Mobile Money suit son propre parcours dédié (paiement-mobile), jamais ici
  modePaiement?: "CASH" | "CHEQUE" | "VIREMENT";
  banque?: string; // chèque : "Banque" ; virement : "Banque émettrice"
  numeroCheque?: string;
  titulaireCheque?: string;
  dateCheque?: string;
  referenceVirement?: string;
}

export interface RecrutementResultat {
  numeroAbonnement: number;
  idFacture: number;
  // 13.1 : "QR code de vérification sur factures et tickets" — jeton de la
  // facture nouvellement créée, transmis au ticket imprimé (RecuVentePrintable.tsx)
  jetonVerification: string;
  statutFacture: "BROUILLON" | "VALIDEE";
  montantTaxe: number;
}

const DUREE_PROBATION_CANALPLUS_CYCLES = 4; // 4 mois = 119 jours (6.2)
const LIBELLE_FAMILLE_CANALPLUS = "CANAL+";

// 7.1 : création d'un nouvel abonnement, pour un abonné nouveau ou existant.
// Atomique : l'abonné et l'abonnement sont créés avant la validation du kit et
// des options — une erreur à ce stade (option incompatible, kit introuvable ou
// sans prix configuré) laissait un abonnement ACTIF sans facture ni paiement.
export function recruterAbonne(db: Db, params: RecruterAbonneParams): RecrutementResultat {
  verifierEncaissementSaisi(params);
  return db.transaction(() => recruterAbonneSansTransaction(db, params));
}

function recruterAbonneSansTransaction(db: Db, params: RecruterAbonneParams): RecrutementResultat {
  // 6.3 : le lien apporteur↔abonné n'est renseigné qu'à la création de l'abonné,
  // jamais modifié ensuite par un recrutement — seul un abonné existant transmet
  // son lien permanent (hérité) au recrutement en cours si aucun n'est précisé.
  let apporteurIdEffectif = params.apporteurId;
  if (params.apporteurId !== undefined) exigerApporteurActif(db, params.apporteurId);

  const idAbonne =
    "idAbonne" in params.abonne
      ? params.abonne.idAbonne
      : creerAbonne(db, { siteId: params.siteId, ...params.abonne, apporteurId: params.apporteurId }).idAbonne;

  if (params.numeroAbonneCanal !== undefined && params.numeroAbonneCanal !== null && String(params.numeroAbonneCanal).trim() !== "") {
    appliquerNumeroAbonneCanalAuRecrutement(db, { idAbonne, numero: params.numeroAbonneCanal, userId: params.userId });
  }

  if ("idAbonne" in params.abonne && apporteurIdEffectif === undefined) {
    const abonneExistant = db.select().from(schema.abonne).where(eq(schema.abonne.idAbonne, idAbonne)).get();
    apporteurIdEffectif = abonneExistant?.apporteurId ?? undefined;
  }

  const formule = db.select().from(schema.formule).where(eq(schema.formule.idFormule, params.idFormule)).get();
  if (!formule) throw new Error(`Formule ${params.idFormule} introuvable`);
  // 8.8 : une formule désactivée disparaît du catalogue de vente — l'API la refuse aussi (appel direct, page non rafraîchie)
  if (formule.actif !== 1) throw new Error(`La formule "${formule.libelle}" n'est plus en vente`);

  const remise = params.remise ?? 0;
  if (remise < 0) throw new Error("La remise ne peut pas être négative");
  const nombrePeriodes = lireNombrePeriodes(params.nombrePeriodes);
  const prixFormule = formule.prix * nombrePeriodes;
  if (remise > prixFormule) throw new Error(`La remise (${remise}) dépasse le prix de la formule (${prixFormule})`);
  exigerRemiseAutorisee(db, params.userId, remise, prixFormule);

  const famille = db
    .select()
    .from(schema.familleAbonnement)
    .where(eq(schema.familleAbonnement.idFamille, formule.idFamille))
    .get();

  const dateDebut = params.dateDebut ?? params.aujourdHui;
  const dateFin = calculerDateFin(dateDebut, formule.dureeCycles * nombrePeriodes, formule.modeDuree);

  // 5.9 : alerte de capacité — un compte partagé streaming ne peut pas
  // accueillir plus d'écrans simultanés que sa limite fournisseur
  if (params.idComptePartage !== undefined) {
    exigerComptePartageDisponible(db, { idComptePartage: params.idComptePartage, siteId: params.siteId, idFamille: formule.idFamille });
  }

  const abonnement = db
    .insert(schema.abonnement)
    .values({
      idAbonne,
      idFormule: formule.idFormule,
      siteId: params.siteId,
      dateDebut,
      dateFin,
      apporteurId: apporteurIdEffectif,
      creePar: params.userId,
      idComptePartage: params.idComptePartage,
    })
    .returning()
    .get();

  let kitRow: typeof schema.kit.$inferSelect | undefined;
  // 5.1.1 : part matériel du kit — le kit embarque sa formule de départ (sauf
  // PRIX_FIXE), qui figure déjà sur la ligne formule : jamais comptée deux fois
  let prixKitHorsFormule = 0;
  let remisePromoKit = 0;
  if (params.idKit !== undefined) {
    kitRow = db.select().from(schema.kit).where(eq(schema.kit.idKit, params.idKit)).get();
    if (!kitRow) throw new Error(`Kit ${params.idKit} introuvable`);
    // 5.1, 6.2 : la commission CANAL+ dépend de la famille de la formule et de la vente d'un kit — un kit d'une
    // autre famille déclencherait une commission sur un matériel qui n'est pas de cette famille
    if (kitRow.idFamille !== formule.idFamille) throw new Error(`Le kit "${kitRow.libelle}" doit appartenir à la même famille que la formule "${formule.libelle}"`);
    const calcul = construireKitCalcul(db, kitRow, params.aujourdHui);
    const choisie = { idFormule: formule.idFormule, prix: formule.prix };
    prixKitHorsFormule = calculerPrixKitHorsFormule(calcul, choisie);
    remisePromoKit = materielAuTarifNormal(calcul, choisie) - prixKitHorsFormule;
  }

  // 3.2.2, 5.4.2 : "Complément payant rattachable à une ou plusieurs
  // formules... avec règles de compatibilité et de tarif différencié selon
  // la formule support" — prix_surcharge remplace le prix par défaut de
  // l'option quand renseigné pour la paire (formule, option).
  // une option ne se vend qu'une fois par abonnement : un doublon est ignoré
  const optionsAppliquees = [...new Set(params.idsOptions ?? [])].map((idOption) => {
    const option = db.select().from(schema.optionComplement).where(eq(schema.optionComplement.idOption, idOption)).get();
    if (!option) throw new Error(`Option ${idOption} introuvable`);
    const compat = db
      .select()
      .from(schema.formuleOptionCompat)
      .where(and(eq(schema.formuleOptionCompat.idFormule, formule.idFormule), eq(schema.formuleOptionCompat.idOption, idOption)))
      .get();
    if (!compat) throw new Error(`Option "${option.libelle}" non compatible avec la formule "${formule.libelle}"`);
    return { idOption, prixApplique: (compat.prixSurcharge ?? option.prix) * nombrePeriodes };
  });
  const prixOptions = optionsAppliquees.reduce((total, o) => total + o.prixApplique, 0);

  // La ligne formule garde son prix (CA par famille, remise 6.4) et la ligne
  // kit ne porte que le matériel : la somme des lignes égale le total facturé.
  const prixFormuleApplique = prixFormule - remise;
  const montantTotal = prixFormuleApplique + prixKitHorsFormule + prixOptions;
  verifierTotalAttendu(montantTotal, params.totalAttendu);

  // 3.2.3, 6.1, 8.8 : "porte le total, la TVA/taxes le cas échéant" — figée
  // au taux en vigueur à cet instant, jamais recalculée après coup
  const montantTaxe = extraireTaxeDuTTC(montantTotal, trouverTauxTvaParSite(db, params.siteId));

  const facture = db
    .insert(schema.facture)
    .values({ siteId: params.siteId, idAbonne, creePar: params.userId, montantTotal, montantTaxe })
    .returning()
    .get();

  db.insert(schema.ligneVente)
    .values({ idFacture: facture.idFacture, numeroAbonnement: abonnement.numeroAbonnement, quantite: nombrePeriodes, prixApplique: prixFormuleApplique, remise })
    .run();

  if (kitRow) {
    db.insert(schema.ligneVente).values({ idFacture: facture.idFacture, idKit: kitRow.idKit, prixApplique: prixKitHorsFormule, remise: remisePromoKit }).run();
    // 5.1, 5.2 : le kit est un "produit composé" — décrémente le stock de chacun de ses composants
    decrementerComposantsKit(db, { idKit: kitRow.idKit, siteId: params.siteId, userId: params.userId });
    // 3.2.2, 7.1 : matériel effectivement installé (décodeur/carte d'accès)
    // — capturé dès le premier équipement, pas seulement lors d'un échange
    // ultérieur (7.3, echange-materiel.service.ts)
    const numeroSerie = normaliserNumeroSerie(params.numeroSerie);
    exigerNumeroSerieLibre(db, numeroSerie, abonnement.numeroAbonnement);
    db.insert(schema.materielAbonne)
      .values({ numeroAbonnement: abonnement.numeroAbonnement, typeMateriel: params.typeMateriel ?? "DECODEUR", numeroSerie })
      .run();
  }

  // sans kit, le client a déjà son décodeur : son numéro s'enregistre quand même, sans sortie de stock
  const serieDejaPossede = kitRow ? undefined : normaliserNumeroSerie(params.numeroSerie);
  if (serieDejaPossede) {
    exigerNumeroSerieLibre(db, serieDejaPossede, abonnement.numeroAbonnement);
    db.insert(schema.materielAbonne).values({ numeroAbonnement: abonnement.numeroAbonnement, typeMateriel: "DECODEUR", numeroSerie: serieDejaPossede }).run();
  }

  for (const o of optionsAppliquees) {
    db.insert(schema.ligneVente)
      .values({ idFacture: facture.idFacture, idOption: o.idOption, numeroAbonnement: abonnement.numeroAbonnement, quantite: nombrePeriodes, prixApplique: o.prixApplique })
      .run();
  }

  let statutFacture: "BROUILLON" | "VALIDEE" = "BROUILLON";

  // 6.2 : "lorsqu'un kit CANAL+ est vendu à l'occasion d'un recrutement...
  // une commission est due" — uniquement un recrutement CANAL+ avec un kit
  // effectivement vendu, jamais un réabonnement ni un recrutement sans kit
  // (simple activation d'une formule sur un décodeur déjà possédé). Calculée
  // dès maintenant (taux/montant ne dépendent pas du mode de paiement), mais
  // seulement suivie "à la validation" de la facture — ci-dessous si
  // l'encaissement est immédiat, ou plus tard via commission_canalplus_en_attente
  // si différé (6.6, Mobile Money) : voir paiement-mobile.service.ts.
  let commissionCanalplus: { montantCommission: number; dateFinProbatoire: string } | null = null;
  // le lien client↔apporteur est permanent (6.3), mais un apporteur désactivé ne touche plus de commission sur
  // les nouveaux recrutements de ses anciens clients
  const apporteurEffectif = apporteurIdEffectif !== undefined ? trouverApporteur(db, apporteurIdEffectif) : undefined;
  const apporteurDesactive = apporteurEffectif !== undefined && apporteurEffectif.actif !== 1;
  if (famille?.libelle === LIBELLE_FAMILLE_CANALPLUS && kitRow && !apporteurDesactive) {
    const dateFinProbatoire = calculerDateFin(dateDebut, DUREE_PROBATION_CANALPLUS_CYCLES, "STRICT_30J");
    // 6.2, 8.8 : montant_commission = calculer_commission(...) — taux de
    // l'apporteur référent s'il est renseigné (et configuré), sinon taux
    // vendeur par défaut de l'entreprise ; 0 si rien n'est paramétré
    const tauxPourMille =
      (apporteurIdEffectif !== undefined ? trouverApporteur(db, apporteurIdEffectif)?.tauxCommissionDefaut : undefined) ??
      trouverTauxCommissionVendeurParSite(db, params.siteId) ??
      0;
    // payer d'avance ne multiplie pas la commission : sa base est le matériel plus une seule période de formule et d'options
    const baseCommission = prixKitHorsFormule + Math.round((prixFormuleApplique + prixOptions) / nombrePeriodes);
    commissionCanalplus = { montantCommission: Math.round((baseCommission * tauxPourMille) / 1000), dateFinProbatoire };
  }

  if (montantTotal === 0) {
    // recrutement offert (remise totale) : rien n'est dû, donc rien à encaisser — la facture serait sinon BROUILLON pour
    // toujours, ni encaissable (0 FCFA) ni imprimable (6.4). Aucune commission CANAL+ n'est suivie : rien n'a été vendu.
    db.update(schema.facture).set({ statut: "VALIDEE" }).where(eq(schema.facture.idFacture, facture.idFacture)).run();
    statutFacture = "VALIDEE";
  } else if (params.montantEncaisse > 0) {
    // 6.4 : dès qu'un encaissement (même partiel) est enregistré, la facture devient VALIDEE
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

    if (commissionCanalplus) {
      creerSuiviCommissionCanalplus(db, {
        numeroAbonnement: abonnement.numeroAbonnement,
        vendeurId: params.userId,
        apporteurId: apporteurIdEffectif,
        montantCommission: commissionCanalplus.montantCommission,
        dateFinProbatoire: commissionCanalplus.dateFinProbatoire,
      });
    }
  } else if (commissionCanalplus) {
    // 6.6 : paiement différé (Mobile Money) — la facture reste BROUILLON
    // pour l'instant ; le suivi réel n'est créé qu'à la confirmation du
    // paiement (paiement-mobile.service.ts), jamais avant, pour ne jamais
    // suivre une commission sur une vente qui ne s'est pas concrétisée.
    db.insert(schema.commissionCanalplusEnAttente)
      .values({
        idFacture: facture.idFacture,
        numeroAbonnement: abonnement.numeroAbonnement,
        vendeurId: params.userId,
        apporteurId: apporteurIdEffectif,
        montantCommission: commissionCanalplus.montantCommission,
        dateFinProbatoire: commissionCanalplus.dateFinProbatoire,
      })
      .run();
  }

  return { numeroAbonnement: abonnement.numeroAbonnement, idFacture: facture.idFacture, jetonVerification: facture.jetonVerification, statutFacture, montantTaxe };
}
