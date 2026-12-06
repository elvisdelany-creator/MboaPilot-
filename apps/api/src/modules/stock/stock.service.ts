import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { calculerCoutMoyenPondere, joursAvantEcheance } from "@mboapilot/shared";
import type { Db } from "../../db/types.js";
import * as schema from "../../db/schema.js";
import { enregistrerMouvement } from "./stock.repository.js";
import { articleEquivalent, cleArticle, creerArticleDansBoutique } from "./article-par-boutique.js";
import { verifierEntier } from "../../lib/validation.js";

export interface ReceptionnerAchatParams {
  idProduit: number;
  siteId: number;
  quantite: number;
  coutUnitaire: number;
  userId: number;
}

// 5.2 : réception d'achat — incrémente le stock et recalcule le coût de
// revient en coût moyen pondéré (CUMP) plutôt que de l'écraser par le
// dernier prix d'achat.
export function receptionnerAchat(db: Db, params: ReceptionnerAchatParams) {
  // atomique : le mouvement d'achat était écrit avant le recalcul du coût moyen — un échec laissait du stock entré
  // au coût d'avant
  return db.transaction(() => receptionnerAchatSansTransaction(db, params));
}

function receptionnerAchatSansTransaction(db: Db, params: ReceptionnerAchatParams) {
  verifierEntier(params.quantite, "La quantité reçue", { min: 1, requis: true, nullable: false, message: "La quantité reçue doit être positive" });
  verifierEntier(params.coutUnitaire, "Le coût unitaire d'achat", { requis: true, nullable: false });

  const produitAvant = db.select().from(schema.produit).where(eq(schema.produit.idProduit, params.idProduit)).get();
  if (!produitAvant) throw new Error(`Produit ${params.idProduit} introuvable`);

  const nouveauCout = calculerCoutMoyenPondere(produitAvant.quantiteStock, produitAvant.coutRevient, params.quantite, params.coutUnitaire);

  enregistrerMouvement(db, {
    idProduit: params.idProduit,
    siteId: params.siteId,
    typeMouvement: "ACHAT",
    quantite: params.quantite,
    utilisateurId: params.userId,
  });

  return db
    .update(schema.produit)
    .set({ coutRevient: nouveauCout })
    .where(eq(schema.produit.idProduit, params.idProduit))
    .returning()
    .get();
}

export interface EnregistrerCasseParams {
  idProduit: number;
  siteId: number;
  quantite: number;
  motif: string;
  userId: number;
}

// 5.2 : casse / perte / retour fournisseur — motif obligatoire, non rattaché à une vente
export function enregistrerCasse(db: Db, params: EnregistrerCasseParams) {
  if (typeof params.motif !== "string" || !params.motif.trim()) throw new Error("Un motif est obligatoire pour une casse ou une perte");
  // 5.2 : CASSE applique toujours une soustraction (signe -1 sur la
  // magnitude, stock.repository.ts) — une quantité négative inverserait ce
  // signe et augmenterait le stock au lieu de constater une perte
  verifierEntier(params.quantite, "La quantité de casse ou de perte", { min: 1, requis: true, nullable: false, message: "La quantité de casse ou de perte doit être positive" });

  return enregistrerMouvement(db, {
    idProduit: params.idProduit,
    siteId: params.siteId,
    typeMouvement: "CASSE",
    quantite: params.quantite,
    motif: params.motif,
    utilisateurId: params.userId,
  });
}

export interface AjusterInventaireParams {
  idProduit: number;
  siteId: number;
  quantiteComptee: number;
  motif: string;
  userId: number;
}

// 5.2 : ajustement d'inventaire — écart constaté vs stock théorique, avec
// justification obligatoire (le rôle habilité à valider est imposé côté
// route via RBAC, pas ici).
export function ajusterInventaire(db: Db, params: AjusterInventaireParams) {
  if (typeof params.motif !== "string" || !params.motif.trim()) throw new Error("Un motif est obligatoire pour un ajustement d'inventaire");
  // 5.2 : contrairement au stock théorique (qui peut légitimement devenir
  // négatif — vente au-delà du stock disponible), un comptage physique
  // négatif n'a aucun sens : on ne compte jamais "-5 articles" sur une étagère
  verifierEntier(params.quantiteComptee, "La quantité comptée", { requis: true, nullable: false, message: "La quantité comptée ne peut pas être négative" });

  const produit = db.select().from(schema.produit).where(eq(schema.produit.idProduit, params.idProduit)).get();
  if (!produit) throw new Error(`Produit ${params.idProduit} introuvable`);

  const ecart = params.quantiteComptee - produit.quantiteStock;

  return enregistrerMouvement(db, {
    idProduit: params.idProduit,
    siteId: params.siteId,
    typeMouvement: "INVENTAIRE",
    quantite: ecart,
    motif: params.motif,
    utilisateurId: params.userId,
  });
}

export interface DecrementerComposantsKitParams {
  idKit: number;
  siteId: number;
  userId: number;
}

type Produit = typeof schema.produit.$inferSelect;

interface PieceDuKit {
  modele: Produit; // la fiche nommée dans la composition, quelle que soit sa boutique
  article: Produit | undefined; // l'article de même nom dans la boutique qui vend
  quantite: number;
}

// 2.5.2, 5.1 : la composition d'un kit est commune à l'entreprise, le matériel appartient à la boutique qui vend. Chaque composant désigne
// donc l'article de même nom de cette boutique. Le même article nommé depuis plusieurs boutiques ne compte qu'une fois : la ligne de la
// boutique qui vend l'emporte, sinon la plus grande quantité.
export function piecesDuKit(db: Db, idKit: number, siteId: number): PieceDuKit[] {
  const pieces = new Map<string, PieceDuKit>();
  for (const composant of db.select().from(schema.kitComposant).where(eq(schema.kitComposant.idKit, idKit)).all()) {
    const modele = db.select().from(schema.produit).where(eq(schema.produit.idProduit, composant.idProduit)).get();
    if (!modele) continue;
    const article = articleEquivalent(db, modele, siteId);
    const cle = article ? `article:${article.idProduit}` : `absent:${cleArticle(modele)}`;
    const deja = pieces.get(cle);
    const propre = modele.siteId === siteId;
    const dejaPropre = deja?.modele.siteId === siteId;
    if (!deja || (propre && !dejaPropre) || (propre === dejaPropre && composant.quantite > deja.quantite)) {
      pieces.set(cle, { modele, article, quantite: composant.quantite });
    }
  }
  return [...pieces.values()];
}

// 5.1, 5.2 : un kit "produit composé" décrémente automatiquement le stock de
// chacun de ses composants à la vente — un composant sans suivi de stock
// (accessoire non tracé) est simplement ignoré, comme pour une vente directe.
export function decrementerComposantsKit(db: Db, params: DecrementerComposantsKitParams) {
  for (const { modele, article, quantite } of piecesDuKit(db, params.idKit, params.siteId)) {
    if (!article) {
      if (modele.suiviStock !== 1) continue;
      throw new Error(`Ce kit demande « ${modele.libelle} », que cette boutique n'a pas à son catalogue : créez l'article ou transférez-en depuis une autre boutique`);
    }
    if (article.suiviStock !== 1) continue;
    enregistrerMouvement(db, {
      idProduit: article.idProduit,
      siteId: params.siteId,
      typeMouvement: "VENTE",
      quantite,
      utilisateurId: params.userId,
    });
  }
}

export interface RestituerComposantsKitParams extends DecrementerComposantsKitParams {
  quantiteKits: number;
}

// 6.4, 5.1 : pendant exact de decrementerComposantsKit pour un avoir avec remise en stock — chaque composant suivi revient
// pour sa quantité de composition, multipliée par le nombre de kits crédités. Sans cela, le matériel d'un kit repris
// restait absent du stock alors qu'il est revenu au magasin.
export function restituerComposantsKit(db: Db, params: RestituerComposantsKitParams) {
  for (const { modele, article, quantite } of piecesDuKit(db, params.idKit, params.siteId)) {
    if ((article ?? modele).suiviStock !== 1) continue;
    // article renommé ou jamais tenu ici : le matériel revient quand même dans la boutique qui avait vendu, sur une fiche reprise
    const cible = article ?? creerArticleDansBoutique(db, modele, params.siteId);
    enregistrerMouvement(db, {
      idProduit: cible.idProduit,
      siteId: params.siteId,
      typeMouvement: "RETOUR_CLIENT",
      quantite: quantite * params.quantiteKits,
      utilisateurId: params.userId,
    });
  }
}

// 8.6, 9.3 : état des stocks du tableau de bord — produits suivis dont le
// stock est descendu au niveau ou en dessous de leur seuil d'alerte.
export function listerAlertesStock(db: Db, siteId: number) {
  return db
    .select()
    .from(schema.produit)
    .where(and(eq(schema.produit.siteId, siteId), eq(schema.produit.suiviStock, 1)))
    .all()
    .filter((p) => p.seuilAlerte !== null && p.quantiteStock <= p.seuilAlerte);
}

export interface ProduitRotationLente {
  produit: typeof schema.produit.$inferSelect;
  derniereVente: string | null; // null si jamais vendu — le cas le plus critique
  joursDepuisDerniereVente: number | null;
}

const SEUIL_ROTATION_LENTE_JOURS = 30;

// 8.6, 9.3 : "État des stocks — produits à rotation lente" — un produit
// suivi, avec du stock disponible, sans vente depuis au moins 30 jours (ou
// jamais vendu), immobilise du capital sans se convertir en chiffre d'affaires.
// Trié du plus critique (jamais vendu, ou invendu depuis le plus longtemps) au moins critique.
export function listerProduitsRotationLente(db: Db, siteId: number, aujourdHui: string): ProduitRotationLente[] {
  const produitsConcernes = and(eq(schema.produit.siteId, siteId), eq(schema.produit.suiviStock, 1), gt(schema.produit.quantiteStock, 0));
  const produits = db.select().from(schema.produit).where(produitsConcernes).all();

  // Les dates de dernière vente et de dernière réception de tous les articles en une seule lecture groupée (index
  // article/type/date) : relire les mouvements article par article prenait 83 secondes à 5 000 articles et 200 000 mouvements.
  const COLONNE_TYPE = schema.stockMouvement.typeMouvement;
  const COLONNE_DATE = schema.stockMouvement.dateMouvement;
  const datesParProduit = new Map(
    db
      .select({
        idProduit: schema.stockMouvement.idProduit,
        derniereVente: sql<string | null>`max(case when ${COLONNE_TYPE} = 'VENTE' then ${COLONNE_DATE} end)`,
        derniereReception: sql<string | null>`max(case when ${COLONNE_TYPE} in ('ACHAT', 'TRANSFERT_ENTREE') then ${COLONNE_DATE} end)`,
      })
      .from(schema.stockMouvement)
      .where(inArray(schema.stockMouvement.idProduit, db.select({ idProduit: schema.produit.idProduit }).from(schema.produit).where(produitsConcernes)))
      .groupBy(schema.stockMouvement.idProduit)
      .all()
      .map((d) => [d.idProduit, d]),
  );

  return produits
    .map((produit) => {
      const dates = datesParProduit.get(produit.idProduit);
      const derniereVente = dates?.derniereVente ?? null;
      const joursDepuis = (date: string | null) => (date !== null ? -joursAvantEcheance(date.slice(0, 10), aujourdHui) : null);
      const joursDepuisDerniereVente = joursDepuis(derniereVente);
      // un article réceptionné récemment n'est pas « immobilisé » : le délai de 30 jours repart de la
      // dernière entrée en stock (achat, transfert reçu) quand elle est plus récente que la dernière vente
      const joursDepuisReception = joursDepuis(dates?.derniereReception ?? null);
      const joursSansActivite =
        joursDepuisDerniereVente === null ? joursDepuisReception : joursDepuisReception === null ? joursDepuisDerniereVente : Math.min(joursDepuisDerniereVente, joursDepuisReception);
      return { produit, derniereVente, joursDepuisDerniereVente, joursSansActivite };
    })
    .filter((p) => p.joursSansActivite === null || p.joursSansActivite >= SEUIL_ROTATION_LENTE_JOURS)
    .sort((a, b) => (b.joursDepuisDerniereVente ?? Infinity) - (a.joursDepuisDerniereVente ?? Infinity))
    .map(({ produit, derniereVente, joursDepuisDerniereVente }) => ({ produit, derniereVente, joursDepuisDerniereVente }));
}
