import { and, eq } from "drizzle-orm";
import { normaliserLibelle, type Kit as KitCalcul } from "@mboapilot/shared";
import type { Db } from "../../db/types.js";
import * as schema from "../../db/schema.js";
import { construireKitCalcul } from "./kit-mapper.js";
import { materielAuTarifNormal } from "@mboapilot/shared";
import { articleEquivalent, cleArticle } from "../stock/article-par-boutique.js";
import { exigerCorpsObjet, verifierEntier } from "../../lib/validation.js";
import { texteObligatoire } from "../../lib/champs-texte.js";
import { differencesAudit, journaliserAudit } from "../utilisateurs/audit.repository.js";

// libellé de catalogue : nettoyé (espaces réduits) et borné — un libellé de 100 000 caractères
// ou deux libellés identiques rendent le choix du caissier ambigu
function libelleCatalogue(valeur: unknown, libelle: string): string {
  return texteObligatoire(valeur, libelle, 100).replace(/\s+/g, " ");
}

function exigerLibelleUnique(existants: { id: number; libelle: string }[], libelle: string, message: string, idIgnore?: number) {
  if (existants.some((e) => e.id !== idIgnore && normaliserLibelle(e.libelle) === normaliserLibelle(libelle))) throw new Error(message);
}

export type CatalogueKit = KitCalcul & { idKit: number; idFamille: number; libelle: string; compositionVide: boolean };

export interface CatalogueFamille {
  idFamille: number;
  libelle: string;
  formules: (typeof schema.formule.$inferSelect)[];
  kits: CatalogueKit[];
}

// 5.1 : catalogue entièrement paramétrable, organisé par famille d'abonnement.
// Les kits sont enrichis avec les données nécessaires au calcul de prix (5.1.1),
// pour que le frontend réutilise le même moteur (packages/shared) que le backend.
export function listerCatalogue(db: Db): CatalogueFamille[] {
  const familles = db.select().from(schema.familleAbonnement).all();

  return familles.map((famille) => {
    const kits = db.select().from(schema.kit).where(eq(schema.kit.idFamille, famille.idFamille)).all();

    return {
      idFamille: famille.idFamille,
      libelle: famille.libelle,
      formules: db
        .select()
        .from(schema.formule)
        .where(eq(schema.formule.idFamille, famille.idFamille))
        .all()
        .filter((f) => f.actif === 1),
      kits: kits.map((kit) => ({
        idKit: kit.idKit,
        idFamille: kit.idFamille,
        libelle: kit.libelle,
        // sans composition, la vente ne retire rien du stock : la caisse le dit
        compositionVide: listerComposantsKit(db, kit.idKit).length === 0,
        ...construireKitCalcul(db, kit),
      })),
    };
  });
}

// --- 8.8 : back-office catalogue — familles, formules, options, sans
// intervention développeur (l'édition des règles de prix dynamique des kits
// reste, pour l'instant, réservée aux scripts d'initialisation). Réservé à
// l'Administrateur/Gérant (guard gestionCatalogue, comme pour les produits).

export interface CreerFamilleInput {
  libelle: string;
}

export function creerFamille(db: Db, input: CreerFamilleInput) {
  const libelle = libelleCatalogue(input.libelle, "Le libellé de la famille");
  exigerLibelleUnique(listerFamilles(db).map((f) => ({ id: f.idFamille, libelle: f.libelle })), libelle, "Une famille porte déjà ce libellé");
  return db.insert(schema.familleAbonnement).values({ libelle }).returning().get();
}

export function listerFamilles(db: Db) {
  return db.select().from(schema.familleAbonnement).all();
}

export interface CreerFormuleInput {
  idFamille: number;
  libelle: string;
  prix: number;
  rang: number;
  modeDuree?: "STRICT_30J" | "MOIS_CIVIL";
  dureeCycles?: number;
}

export function creerFormule(db: Db, input: CreerFormuleInput, acteurId: number | null = null) {
  const libelle = libelleCatalogue(input.libelle, "Le libellé de la formule");
  exigerLibelleUnique(listerFormules(db, input.idFamille).map((f) => ({ id: f.idFormule, libelle: f.libelle })), libelle, "Une formule de cette famille porte déjà ce libellé");
  // 7.4 : un prix négatif se propage tel quel dans le différentiel de
  // migration (cible.prix - actuelle.prix), sans garde-fou de ce côté
  verifierEntier(input.prix, "Le prix de la formule", { requis: true, nullable: false });
  verifierEntier(input.rang, "Le rang de la formule", { requis: true, nullable: false });
  verifierEntier(input.dureeCycles, "La durée en cycles de la formule", { min: 1, nullable: false, message: "La durée en cycles de la formule doit être d'au moins 1" });

  return db.transaction(() => {
    const formule = db
      .insert(schema.formule)
      .values({
        idFamille: input.idFamille,
        libelle,
        prix: input.prix,
        rang: input.rang,
        ...(input.modeDuree !== undefined && { modeDuree: input.modeDuree }),
        ...(input.dureeCycles !== undefined && { dureeCycles: input.dureeCycles }),
      })
      .returning()
      .get();
    journaliserAudit(db, {
      acteurId,
      action: "CREATION",
      tableCible: "formule",
      idCible: formule.idFormule,
      apres: { idFamille: formule.idFamille, libelle: formule.libelle, prix: formule.prix, rang: formule.rang },
    });
    return formule;
  });
}

export interface ModifierFormuleInput {
  libelle?: string;
  prix?: number;
  rang?: number;
  modeDuree?: "STRICT_30J" | "MOIS_CIVIL";
  dureeCycles?: number;
  actif?: boolean;
}

// une formule désactivée reste dans l'historique (abonnements déjà vendus)
// mais disparaît du catalogue de vente (listerCatalogue filtre actif = 1)
export function modifierFormule(db: Db, idFormule: number, input: ModifierFormuleInput, acteurId: number | null = null) {
  const libelle = input.libelle === undefined ? undefined : libelleCatalogue(input.libelle, "Le libellé de la formule");
  if (libelle !== undefined) {
    const existante = db.select().from(schema.formule).where(eq(schema.formule.idFormule, idFormule)).get();
    if (existante) {
      exigerLibelleUnique(listerFormules(db, existante.idFamille).map((f) => ({ id: f.idFormule, libelle: f.libelle })), libelle, "Une formule de cette famille porte déjà ce libellé", idFormule);
    }
  }
  verifierEntier(input.prix, "Le prix de la formule", { nullable: false });
  verifierEntier(input.rang, "Le rang de la formule", { nullable: false });
  verifierEntier(input.dureeCycles, "La durée en cycles de la formule", { min: 1, nullable: false, message: "La durée en cycles de la formule doit être d'au moins 1" });

  return db.transaction(() => {
    const avant = db.select().from(schema.formule).where(eq(schema.formule.idFormule, idFormule)).get();
    const apres = db
      .update(schema.formule)
      .set({
        ...(libelle !== undefined && { libelle }),
        ...(input.prix !== undefined && { prix: input.prix }),
        ...(input.rang !== undefined && { rang: input.rang }),
        ...(input.modeDuree !== undefined && { modeDuree: input.modeDuree }),
        ...(input.dureeCycles !== undefined && { dureeCycles: input.dureeCycles }),
        ...(input.actif !== undefined && { actif: input.actif ? 1 : 0 }),
      })
      .where(eq(schema.formule.idFormule, idFormule))
      .returning()
      .get();
    if (avant && apres) {
      const diff = differencesAudit(avant, apres, ["libelle", "prix", "rang", "modeDuree", "dureeCycles", "actif"]);
      if (diff) journaliserAudit(db, { acteurId, action: "MODIFICATION", tableCible: "formule", idCible: idFormule, ...diff });
    }
    return apres;
  });
}

// 8.8 : toutes les formules d'une famille, y compris désactivées — pour le
// back-office (listerCatalogue, lui, filtre actif = 1 pour la vente)
export function listerFormules(db: Db, idFamille: number) {
  return db.select().from(schema.formule).where(eq(schema.formule.idFamille, idFamille)).all();
}

export interface CreerOptionInput {
  libelle: string;
  prix: number;
  idFamille?: number | null;
}

function exigerFamilleExistante(db: Db, idFamille: number | null | undefined) {
  if (idFamille === null || idFamille === undefined) return;
  verifierEntier(idFamille, "L'opérateur de l'option", { min: 1 });
  if (!db.select().from(schema.familleAbonnement).where(eq(schema.familleAbonnement.idFamille, idFamille)).get()) throw new Error("Opérateur introuvable");
}

// les opérateurs auxquels l'option est déjà rattachée par ses formules
function famillesRattachees(db: Db, idOption: number): number[] {
  const lignes = db
    .select({ idFamille: schema.formule.idFamille })
    .from(schema.formuleOptionCompat)
    .innerJoin(schema.formule, eq(schema.formuleOptionCompat.idFormule, schema.formule.idFormule))
    .where(eq(schema.formuleOptionCompat.idOption, idOption))
    .all();
  return [...new Set(lignes.map((l) => l.idFamille))];
}

const nomFamille = (db: Db, idFamille: number) => db.select().from(schema.familleAbonnement).where(eq(schema.familleAbonnement.idFamille, idFamille)).get()?.libelle;

export function creerOption(db: Db, input: CreerOptionInput, acteurId: number | null = null) {
  const libelle = libelleCatalogue(input.libelle, "Le libellé de l'option");
  exigerLibelleUnique(db.select().from(schema.optionComplement).all().map((o) => ({ id: o.idOption, libelle: o.libelle })), libelle, "Une option porte déjà ce libellé");
  verifierEntier(input.prix, "Le prix de l'option", { requis: true, nullable: false });
  exigerFamilleExistante(db, input.idFamille);
  return db.transaction(() => {
    const option = db.insert(schema.optionComplement).values({ libelle, prix: input.prix, idFamille: input.idFamille ?? null }).returning().get();
    journaliserAudit(db, { acteurId, action: "CREATION", tableCible: "option_complement", idCible: option.idOption, apres: { libelle: option.libelle, prix: option.prix } });
    return option;
  });
}

export interface ModifierOptionInput {
  libelle?: string;
  prix?: number;
  idFamille?: number;
}

export function modifierOption(db: Db, idOption: number, input: ModifierOptionInput, acteurId: number | null = null) {
  const libelle = input.libelle === undefined ? undefined : libelleCatalogue(input.libelle, "Le libellé de l'option");
  if (libelle !== undefined) {
    exigerLibelleUnique(db.select().from(schema.optionComplement).all().map((o) => ({ id: o.idOption, libelle: o.libelle })), libelle, "Une option porte déjà ce libellé", idOption);
  }
  verifierEntier(input.prix, "Le prix de l'option", { nullable: false });
  if (input.idFamille !== undefined) {
    exigerFamilleExistante(db, input.idFamille);
    const autre = famillesRattachees(db, idOption).find((f) => f !== input.idFamille);
    if (autre !== undefined) throw new Error(`Cette option est rattachée à une formule ${nomFamille(db, autre)} : détachez-la avant de changer son opérateur`);
  }

  return db.transaction(() => {
    const avant = db.select().from(schema.optionComplement).where(eq(schema.optionComplement.idOption, idOption)).get();
    const apres = db
      .update(schema.optionComplement)
      .set({
        ...(libelle !== undefined && { libelle }),
        ...(input.prix !== undefined && { prix: input.prix }),
        ...(input.idFamille !== undefined && { idFamille: input.idFamille }),
      })
      .where(eq(schema.optionComplement.idOption, idOption))
      .returning()
      .get();
    if (avant && apres) {
      const diff = differencesAudit(avant, apres, ["libelle", "prix", "idFamille"]);
      if (diff) journaliserAudit(db, { acteurId, action: "MODIFICATION", tableCible: "option_complement", idCible: idOption, ...diff });
    }
    return apres;
  });
}

export interface OptionAvecCompat {
  idOption: number;
  libelle: string;
  prix: number;
  idFamille: number | null;
  formulesCompatibles: { idFormule: number; prixSurcharge: number | null }[];
}

export function listerOptions(db: Db): OptionAvecCompat[] {
  const options = db.select().from(schema.optionComplement).all();
  const compats = db.select().from(schema.formuleOptionCompat).all();

  return options.map((option) => ({
    ...option,
    formulesCompatibles: compats
      .filter((c) => c.idOption === option.idOption)
      .map((c) => ({ idFormule: c.idFormule, prixSurcharge: c.prixSurcharge })),
  }));
}

export interface LierOptionFormuleInput {
  idFormule: number;
  idOption: number;
  prixSurcharge?: number;
}

// lie une option à une formule (le prix de surcharge, s'il est fourni,
// remplace le prix par défaut de l'option pour cette formule) — idempotent :
// relier une paire déjà liée met simplement à jour le prix de surcharge
export function lierOptionFormule(db: Db, input: LierOptionFormuleInput, acteurId: number | null = null) {
  // la base refusait une paire incomplète par un message générique : le champ en cause est maintenant nommé
  exigerCorpsObjet(input);
  verifierEntier(input.idFormule, "La formule", { min: 1, requis: true, nullable: false });
  verifierEntier(input.idOption, "L'option", { min: 1, requis: true, nullable: false });
  verifierEntier(input.prixSurcharge, "Le prix de surcharge de l'option");
  return db.transaction(() => lierOptionFormuleSansTransaction(db, input, acteurId));
}

function lierOptionFormuleSansTransaction(db: Db, input: LierOptionFormuleInput, acteurId: number | null) {
  const idCible = `${input.idFormule}:${input.idOption}`;
  const existant = db
    .select()
    .from(schema.formuleOptionCompat)
    .where(and(eq(schema.formuleOptionCompat.idFormule, input.idFormule), eq(schema.formuleOptionCompat.idOption, input.idOption)))
    .get();

  if (existant) {
    const apres = db
      .update(schema.formuleOptionCompat)
      .set({ prixSurcharge: input.prixSurcharge })
      .where(and(eq(schema.formuleOptionCompat.idFormule, input.idFormule), eq(schema.formuleOptionCompat.idOption, input.idOption)))
      .returning()
      .get();
    const diff = differencesAudit(existant, apres, ["prixSurcharge"]);
    if (diff) journaliserAudit(db, { acteurId, action: "MODIFICATION", tableCible: "formule_option_compat", idCible, ...diff });
    return apres;
  }

  // une option d'un opérateur ne s'attribue pas à la formule d'un autre
  const formule = db.select().from(schema.formule).where(eq(schema.formule.idFormule, input.idFormule)).get();
  const option = db.select().from(schema.optionComplement).where(eq(schema.optionComplement.idOption, input.idOption)).get();
  if (formule && option) {
    const autre = [option.idFamille, ...famillesRattachees(db, input.idOption)].find((f) => f !== null && f !== formule.idFamille);
    if (autre !== undefined && autre !== null) {
      throw new Error(`L'option « ${option.libelle} » est une option ${nomFamille(db, autre)} : elle ne s'attribue pas à une formule ${nomFamille(db, formule.idFamille)}`);
    }
    if (option.idFamille === null) db.update(schema.optionComplement).set({ idFamille: formule.idFamille }).where(eq(schema.optionComplement.idOption, input.idOption)).run();
  }

  const cree = db
    .insert(schema.formuleOptionCompat)
    .values({ idFormule: input.idFormule, idOption: input.idOption, prixSurcharge: input.prixSurcharge })
    .returning()
    .get();
  journaliserAudit(db, { acteurId, action: "CREATION", tableCible: "formule_option_compat", idCible, apres: { prixSurcharge: cree.prixSurcharge } });
  return cree;
}

export function delierOptionFormule(db: Db, idFormule: number, idOption: number, acteurId: number | null = null) {
  db.transaction(() => {
    const existant = db
      .select()
      .from(schema.formuleOptionCompat)
      .where(and(eq(schema.formuleOptionCompat.idFormule, idFormule), eq(schema.formuleOptionCompat.idOption, idOption)))
      .get();
    db.delete(schema.formuleOptionCompat)
      .where(and(eq(schema.formuleOptionCompat.idFormule, idFormule), eq(schema.formuleOptionCompat.idOption, idOption)))
      .run();
    if (existant) {
      journaliserAudit(db, { acteurId, action: "SUPPRESSION", tableCible: "formule_option_compat", idCible: `${idFormule}:${idOption}`, avant: { prixSurcharge: existant.prixSurcharge } });
    }
  });
}

// 5.1.1, 8.8 : règles de prix dynamique des kits — les trois variantes
// (PRIX_FIXE, PRIX_DECODEUR_VARIABLE_SELON_FORMULE, PRIX_KIT_FIXE_PAR_DIFFERENTIEL)
// portent chacune un sous-ensemble de champs différent, laissés optionnels ici.
export interface CreerKitInput {
  idFamille: number;
  libelle: string;
  reglePrix: "PRIX_FIXE" | "PRIX_DECODEUR_VARIABLE_SELON_FORMULE" | "PRIX_KIT_FIXE_PAR_DIFFERENTIEL";
  prixFixe?: number;
  prixParaboleAccessoires?: number;
  idFormuleReference?: number;
  prixKitReference?: number;
}

// 5.1.1 : un prix négatif sur l'un de ces champs se propage tel quel dans
// calculerPrixKit (packages/shared), quelle que soit la règle de prix
function validerPrixKit(input: { prixFixe?: number; prixParaboleAccessoires?: number; prixKitReference?: number }) {
  verifierEntier(input.prixFixe, "Le prix fixe du kit");
  verifierEntier(input.prixParaboleAccessoires, "Le prix de la parabole/des accessoires du kit");
  verifierEntier(input.prixKitReference, "Le prix de référence du kit");
}

const REGLES_PRIX_KIT = ["PRIX_FIXE", "PRIX_DECODEUR_VARIABLE_SELON_FORMULE", "PRIX_KIT_FIXE_PAR_DIFFERENTIEL"] as const;

function verifierReglePrixKit(valeur: unknown, requise: boolean) {
  if (valeur === undefined && !requise) return;
  if (valeur === undefined || valeur === null) throw new Error("La règle de prix du kit est obligatoire");
  if (typeof valeur !== "string" || !(REGLES_PRIX_KIT as readonly string[]).includes(valeur)) {
    throw new Error(`La règle de prix du kit est invalide (${REGLES_PRIX_KIT.join(", ")} attendu)`);
  }
}

export function creerKit(db: Db, input: CreerKitInput, acteurId: number | null = null) {
  exigerCorpsObjet(input);
  verifierEntier(input.idFamille, "La famille du kit", { min: 1, requis: true, nullable: false });
  const libelle = libelleCatalogue(input.libelle, "Le libellé du kit");
  verifierReglePrixKit(input.reglePrix, true);
  verifierEntier(input.idFormuleReference, "La formule de référence du kit", { min: 1 });
  exigerLibelleUnique(listerKits(db, input.idFamille).map((k) => ({ id: k.idKit, libelle: k.libelle })), libelle, "Un kit de cette famille porte déjà ce libellé");
  validerPrixKit(input);

  return db.transaction(() => {
    const kit = db
      .insert(schema.kit)
      .values({
        idFamille: input.idFamille,
        libelle,
        reglePrix: input.reglePrix,
        prixFixe: input.prixFixe,
        ...(input.prixParaboleAccessoires !== undefined && { prixParaboleAccessoires: input.prixParaboleAccessoires }),
        idFormuleReference: input.idFormuleReference,
        prixKitReference: input.prixKitReference,
      })
      .returning()
      .get();
    journaliserAudit(db, {
      acteurId,
      action: "CREATION",
      tableCible: "kit",
      idCible: kit.idKit,
      apres: { libelle: kit.libelle, reglePrix: kit.reglePrix, prixFixe: kit.prixFixe, prixParaboleAccessoires: kit.prixParaboleAccessoires, prixKitReference: kit.prixKitReference },
    });
    return kit;
  });
}

export interface ModifierKitInput {
  libelle?: string;
  reglePrix?: "PRIX_FIXE" | "PRIX_DECODEUR_VARIABLE_SELON_FORMULE" | "PRIX_KIT_FIXE_PAR_DIFFERENTIEL";
  prixFixe?: number;
  prixParaboleAccessoires?: number;
  idFormuleReference?: number;
  prixKitReference?: number;
}

export function modifierKit(db: Db, idKit: number, input: ModifierKitInput, acteurId: number | null = null) {
  exigerCorpsObjet(input);
  verifierReglePrixKit(input.reglePrix, false);
  verifierEntier(input.idFormuleReference, "La formule de référence du kit", { min: 1 });
  const libelle = input.libelle === undefined ? undefined : libelleCatalogue(input.libelle, "Le libellé du kit");
  if (libelle !== undefined) {
    const existant = db.select().from(schema.kit).where(eq(schema.kit.idKit, idKit)).get();
    if (existant) {
      exigerLibelleUnique(listerKits(db, existant.idFamille).map((k) => ({ id: k.idKit, libelle: k.libelle })), libelle, "Un kit de cette famille porte déjà ce libellé", idKit);
    }
  }
  validerPrixKit(input);

  return db.transaction(() => {
    const avant = db.select().from(schema.kit).where(eq(schema.kit.idKit, idKit)).get();
    const apres = db
      .update(schema.kit)
      .set({
        ...(libelle !== undefined && { libelle }),
        ...(input.reglePrix !== undefined && { reglePrix: input.reglePrix }),
        ...(input.prixFixe !== undefined && { prixFixe: input.prixFixe }),
        ...(input.prixParaboleAccessoires !== undefined && { prixParaboleAccessoires: input.prixParaboleAccessoires }),
        ...(input.idFormuleReference !== undefined && { idFormuleReference: input.idFormuleReference }),
        ...(input.prixKitReference !== undefined && { prixKitReference: input.prixKitReference }),
      })
      .where(eq(schema.kit.idKit, idKit))
      .returning()
      .get();
    if (avant && apres) {
      const diff = differencesAudit(avant, apres, ["libelle", "reglePrix", "prixFixe", "prixParaboleAccessoires", "idFormuleReference", "prixKitReference"]);
      if (diff) journaliserAudit(db, { acteurId, action: "MODIFICATION", tableCible: "kit", idCible: idKit, ...diff });
    }
    return apres;
  });
}

// 8.8 : kits d'une famille pour le back-office (lignes brutes, à la
// différence de listerCatalogue qui les enrichit pour le calcul de prix, 5.1.1)
export function listerKits(db: Db, idFamille: number) {
  return db.select().from(schema.kit).where(eq(schema.kit.idFamille, idFamille)).all();
}

export interface DefinirPrixDecodeurInput {
  idKit: number;
  idFormule: number;
  prixDecodeur: number;
}

// grille de prix décodeur par formule (règle PRIX_DECODEUR_VARIABLE_SELON_FORMULE) —
// idempotent, comme lierOptionFormule
export function definirPrixDecodeurKit(db: Db, input: DefinirPrixDecodeurInput, acteurId: number | null = null) {
  verifierEntier(input.prixDecodeur, "Le prix du décodeur", { requis: true, nullable: false });
  return db.transaction(() => definirPrixDecodeurKitSansTransaction(db, input, acteurId));
}

function definirPrixDecodeurKitSansTransaction(db: Db, input: DefinirPrixDecodeurInput, acteurId: number | null) {
  const idCible = `${input.idKit}:${input.idFormule}`;
  const existant = db
    .select()
    .from(schema.kitPrixDecodeur)
    .where(and(eq(schema.kitPrixDecodeur.idKit, input.idKit), eq(schema.kitPrixDecodeur.idFormule, input.idFormule)))
    .get();

  if (existant) {
    const apres = db
      .update(schema.kitPrixDecodeur)
      .set({ prixDecodeur: input.prixDecodeur })
      .where(and(eq(schema.kitPrixDecodeur.idKit, input.idKit), eq(schema.kitPrixDecodeur.idFormule, input.idFormule)))
      .returning()
      .get();
    const diff = differencesAudit(existant, apres, ["prixDecodeur"]);
    if (diff) journaliserAudit(db, { acteurId, action: "MODIFICATION", tableCible: "kit_prix_decodeur", idCible, ...diff });
    return apres;
  }

  const cree = db
    .insert(schema.kitPrixDecodeur)
    .values({ idKit: input.idKit, idFormule: input.idFormule, prixDecodeur: input.prixDecodeur })
    .returning()
    .get();
  journaliserAudit(db, { acteurId, action: "CREATION", tableCible: "kit_prix_decodeur", idCible, apres: { prixDecodeur: cree.prixDecodeur } });
  return cree;
}

export function supprimerPrixDecodeurKit(db: Db, idKit: number, idFormule: number, acteurId: number | null = null) {
  db.transaction(() => {
    const existant = db
      .select()
      .from(schema.kitPrixDecodeur)
      .where(and(eq(schema.kitPrixDecodeur.idKit, idKit), eq(schema.kitPrixDecodeur.idFormule, idFormule)))
      .get();
    db.delete(schema.kitPrixDecodeur)
      .where(and(eq(schema.kitPrixDecodeur.idKit, idKit), eq(schema.kitPrixDecodeur.idFormule, idFormule)))
      .run();
    if (existant) {
      journaliserAudit(db, { acteurId, action: "SUPPRESSION", tableCible: "kit_prix_decodeur", idCible: `${idKit}:${idFormule}`, avant: { prixDecodeur: existant.prixDecodeur } });
    }
  });
}

export interface ComposantKitInput {
  idKit: number;
  idProduit: number;
  quantite: number;
}

// 5.1, 5.2 : composition physique d'un kit ("produit composé") — idempotent,
// comme definirPrixDecodeurKit, mais concerne l'inventaire, jamais le prix.
export function definirComposantKit(db: Db, input: ComposantKitInput) {
  verifierEntier(input.quantite, "La quantité du composant", { min: 1, requis: true, nullable: false, message: "La quantité du composant doit être d'au moins 1" });
  // 2.5.2 : le même article nommé depuis une autre boutique est le même composant, pas une pièce de plus
  const source = db.select().from(schema.produit).where(eq(schema.produit.idProduit, input.idProduit)).get();
  const lignes = listerComposantsKit(db, input.idKit);
  const existant =
    lignes.find((l) => l.idProduit === input.idProduit) ??
    (source &&
      lignes.find((l) => {
        const autre = db.select().from(schema.produit).where(eq(schema.produit.idProduit, l.idProduit)).get();
        return autre !== undefined && autre.siteId !== source.siteId && cleArticle(autre) === cleArticle(source);
      }));

  if (existant) {
    return db
      .update(schema.kitComposant)
      .set({ quantite: input.quantite })
      .where(and(eq(schema.kitComposant.idKit, input.idKit), eq(schema.kitComposant.idProduit, existant.idProduit)))
      .returning()
      .get();
  }

  return db.insert(schema.kitComposant).values(input).returning().get();
}

export function supprimerComposantKit(db: Db, idKit: number, idProduit: number) {
  db.delete(schema.kitComposant).where(and(eq(schema.kitComposant.idKit, idKit), eq(schema.kitComposant.idProduit, idProduit))).run();
}

export function listerComposantsKit(db: Db, idKit: number) {
  return db.select().from(schema.kitComposant).where(eq(schema.kitComposant.idKit, idKit)).all();
}

// la composition telle qu'une boutique la lit : le nom de chaque article, et s'il lui manque au point d'empêcher la vente du kit
export function listerComposantsKitPourSite(db: Db, idKit: number, siteId: number) {
  return listerComposantsKit(db, idKit).map((ligne) => {
    const modele = db.select().from(schema.produit).where(eq(schema.produit.idProduit, ligne.idProduit)).get()!;
    return { ...ligne, libelle: modele.libelle, manqueIci: modele.suiviStock === 1 && articleEquivalent(db, modele, siteId) === undefined };
  });
}

// --- promotion sur le matériel d'un kit : la formule reste au tarif normal

export interface DefinirPromoKitInput {
  idKit: number;
  idFormule: number;
  prixMateriel: number;
  dateDebut: string;
  dateFin: string;
}

const estUnJour = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().startsWith(v);

export function listerPromosKit(db: Db, idKit: number) {
  return db.select().from(schema.kitPromo).where(eq(schema.kitPromo.idKit, idKit)).all();
}

export function definirPromoKit(db: Db, input: DefinirPromoKitInput, acteurId: number | null = null) {
  exigerCorpsObjet(input);
  verifierEntier(input.idKit, "Le kit", { min: 1, requis: true, nullable: false });
  verifierEntier(input.idFormule, "La formule", { min: 1, requis: true, nullable: false });
  verifierEntier(input.prixMateriel, "Le prix promotionnel", { requis: true, nullable: false });
  if (!estUnJour(input.dateDebut) || !estUnJour(input.dateFin)) throw new Error("Indiquez le premier et le dernier jour de la promotion");
  if (input.dateFin < input.dateDebut) throw new Error("La promotion se termine avant de commencer");

  const kit = db.select().from(schema.kit).where(eq(schema.kit.idKit, input.idKit)).get();
  if (!kit) throw new Error("Kit introuvable");
  const formule = db.select().from(schema.formule).where(eq(schema.formule.idFormule, input.idFormule)).get();
  if (!formule || formule.idFamille !== kit.idFamille) throw new Error("Cette formule n'est pas de l'opérateur du kit");
  // lève si le prix du matériel n'est pas configuré pour cette formule
  const normal = materielAuTarifNormal(construireKitCalcul(db, kit), { idFormule: formule.idFormule, prix: formule.prix });
  if (input.prixMateriel >= normal) throw new Error(`Le prix promotionnel doit être inférieur au prix normal du matériel (${normal} FCFA)`);

  const valeurs = { idKit: input.idKit, idFormule: input.idFormule, prixMateriel: input.prixMateriel, dateDebut: input.dateDebut, dateFin: input.dateFin };
  const idCible = `${input.idKit}:${input.idFormule}`;
  return db.transaction(() => {
    const avant = listerPromosKit(db, input.idKit).find((p) => p.idFormule === input.idFormule);
    db.insert(schema.kitPromo).values(valeurs).onConflictDoUpdate({ target: [schema.kitPromo.idKit, schema.kitPromo.idFormule], set: valeurs }).run();
    journaliserAudit(db, { acteurId, action: avant ? "MODIFICATION" : "CREATION", tableCible: "kit_promo", idCible, ...(avant && { avant }), apres: valeurs });
    return valeurs;
  });
}

export function supprimerPromoKit(db: Db, idKit: number, idFormule: number, acteurId: number | null = null) {
  db.transaction(() => {
    const avant = listerPromosKit(db, idKit).find((p) => p.idFormule === idFormule);
    if (!avant) return;
    db.delete(schema.kitPromo).where(and(eq(schema.kitPromo.idKit, idKit), eq(schema.kitPromo.idFormule, idFormule))).run();
    journaliserAudit(db, { acteurId, action: "SUPPRESSION", tableCible: "kit_promo", idCible: `${idKit}:${idFormule}`, avant });
  });
}
