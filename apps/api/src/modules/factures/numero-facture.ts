import { inArray } from "drizzle-orm";
import type { Db } from "../../db/types.js";
import * as schema from "../../db/schema.js";

// Le numéro présenté au client (« 1226-1 ») est attribué par la base à la création de la facture ; les factures antérieures n'en ont pas et gardent
// leur numéro d'origine (id_facture).
export function numerosFactures(db: Db, ids: number[]): Map<number, string> {
  const numeros = new Map<number, string>();
  // par tranches : le nombre de variables d'une requête SQLite est limité
  for (let i = 0; i < ids.length; i += 500) {
    const lignes = db
      .select({ idFacture: schema.facture.idFacture, numero: schema.facture.numero })
      .from(schema.facture)
      .where(inArray(schema.facture.idFacture, ids.slice(i, i + 500)))
      .all();
    for (const l of lignes) if (l.numero) numeros.set(l.idFacture, l.numero);
  }
  return numeros;
}

export const numeroFactureDe = (db: Db, idFacture: number): string => numerosFactures(db, [idFacture]).get(idFacture) ?? String(idFacture);

const estObjetSimple = (valeur: unknown): valeur is Record<string, unknown> =>
  typeof valeur === "object" && valeur !== null && (Object.getPrototypeOf(valeur) === Object.prototype || Object.getPrototypeOf(valeur) === null);

// Ajoute à chaque objet d'une réponse qui cite une facture son numéro (« numeroFacture », et « numeroFactureOrigine » pour un avoir) : une seule
// règle pour toutes les routes, aucune ne peut l'oublier.
export function ajouterNumerosFacture(db: Db, reponse: unknown): unknown {
  const ids = new Set<number>();
  const collecter = (valeur: unknown) => {
    if (Array.isArray(valeur)) valeur.forEach(collecter);
    else if (estObjetSimple(valeur)) {
      for (const [cle, v] of Object.entries(valeur)) {
        if ((cle === "idFacture" || cle === "factureOrigineId") && typeof v === "number") ids.add(v);
        else collecter(v);
      }
    }
  };
  collecter(reponse);
  if (ids.size === 0) return reponse;

  const numeros = numerosFactures(db, [...ids]);
  const completer = (valeur: unknown): unknown => {
    if (Array.isArray(valeur)) return valeur.map(completer);
    if (!estObjetSimple(valeur)) return valeur;
    const copie: Record<string, unknown> = {};
    for (const [cle, v] of Object.entries(valeur)) {
      copie[cle] = completer(v);
      if (cle === "idFacture" && typeof v === "number" && numeros.has(v)) copie.numeroFacture = numeros.get(v);
      if (cle === "factureOrigineId" && typeof v === "number" && numeros.has(v)) copie.numeroFactureOrigine = numeros.get(v);
    }
    return copie;
  };
  return completer(reponse);
}
