import { and, eq } from "drizzle-orm";
import { normaliserLibelle } from "@mboapilot/shared";
import type { Db } from "../../db/types.js";
import * as schema from "../../db/schema.js";
import { normaliserCodeBarres, trouverProduitParCodeBarres } from "../produits/produit.repository.js";

type Produit = typeof schema.produit.$inferSelect;

// 2.5.2 : le même article existe une fois par boutique. Deux fiches désignent le même quand elles ont le même type et le même libellé,
// sans tenir compte des majuscules, des accents ni des espaces (8.2, même repère qu'à l'import CSV).
export const cleArticle = (p: Pick<Produit, "type" | "libelle">) => `${p.type}:${normaliserLibelle(p.libelle)}`;

export function articleEquivalent(db: Db, source: Produit, siteId: number): Produit | undefined {
  if (source.siteId === siteId) return source;
  const cle = cleArticle(source);
  return db
    .select()
    .from(schema.produit)
    .where(and(eq(schema.produit.siteId, siteId), eq(schema.produit.type, source.type)))
    .all()
    .find((p) => cleArticle(p) === cle);
}

// la fiche reprise d'une autre boutique, sans stock : les mouvements qui suivent l'alimentent
export function creerArticleDansBoutique(db: Db, source: Produit, siteId: number): Produit {
  // un code-barres n'appartient qu'à un article par boutique : la nouvelle fiche ne reprend pas un code déjà porté par une autre
  const code = normaliserCodeBarres(source.codeBarres) ?? null;
  return db
    .insert(schema.produit)
    .values({
      siteId,
      type: source.type,
      libelle: source.libelle,
      categorie: source.categorie,
      codeBarres: code && !trouverProduitParCodeBarres(db, siteId, code) ? code : null,
      prixVente: source.prixVente,
      coutRevient: source.coutRevient,
      margeType: source.margeType,
      margeValeur: source.margeValeur,
      margePourcentage: source.margePourcentage,
      suiviStock: source.suiviStock,
      seuilAlerte: source.seuilAlerte,
    })
    .returning()
    .get();
}
