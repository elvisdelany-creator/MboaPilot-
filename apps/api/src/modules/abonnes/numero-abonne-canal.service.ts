import { and, eq, ne } from "drizzle-orm";
import type { Db } from "../../db/types.js";
import * as schema from "../../db/schema.js";

// Le n° d'abonné est attribué par CANAL+ après le recrutement : unique chez CANAL+, il ne change jamais. MboaPilot le garde sur la fiche du client
// (distinct de son numéro interne) pour l'imprimer sur la facture.
export class NumeroAbonneCanalPrisError extends Error {}

const FORME_NUMERO = /^[0-9A-Z][0-9A-Z/-]*$/;

// « 15290946 / 1 » devient « 15290946/1 » : espaces retirés, majuscules ; chiffres, lettres, « / » et « - » seulement
export function normaliserNumeroAbonneCanal(valeur: unknown): string {
  if (typeof valeur !== "string") throw new Error("Le n° d'abonné CANAL+ est obligatoire");
  const numero = valeur.replace(/\s+/g, "").toUpperCase();
  if (numero === "") throw new Error("Le n° d'abonné CANAL+ est obligatoire");
  if (numero.length < 4 || numero.length > 30 || !FORME_NUMERO.test(numero)) {
    throw new Error("Le n° d'abonné CANAL+ doit compter de 4 à 30 caractères : chiffres, lettres, « / » ou « - »");
  }
  return numero;
}

function exigerNumeroLibre(db: Db, numero: string, idAbonne: number) {
  const autre = db
    .select({ idAbonne: schema.abonne.idAbonne })
    .from(schema.abonne)
    .where(and(eq(schema.abonne.numeroAbonneCanal, numero), ne(schema.abonne.idAbonne, idAbonne)))
    .get();
  if (autre) throw new NumeroAbonneCanalPrisError("Ce n° d'abonné CANAL+ est déjà attribué à un autre client");
}

export function numeroAbonneCanalDe(db: Db, idAbonne: number): string | null {
  return db.select({ numero: schema.abonne.numeroAbonneCanal }).from(schema.abonne).where(eq(schema.abonne.idAbonne, idAbonne)).get()?.numero ?? null;
}

// Saisie du n° reçu de CANAL+, ou correction d'une faute de frappe. Le droit de corriger un numéro déjà enregistré est vérifié par la route.
// Sans transaction propre : appelable depuis un recrutement, qui ouvre la sienne.
export function definirNumeroAbonneCanal(db: Db, params: { idAbonne: number; numero: unknown; userId: number }): { numeroAbonneCanal: string } {
  const numero = normaliserNumeroAbonneCanal(params.numero);
  const abonne = db.select().from(schema.abonne).where(eq(schema.abonne.idAbonne, params.idAbonne)).get();
  if (!abonne) throw new Error(`Abonné ${params.idAbonne} introuvable`);
  if (abonne.numeroAbonneCanal === numero) return { numeroAbonneCanal: numero };
  exigerNumeroLibre(db, numero, params.idAbonne);

  db.update(schema.abonne).set({ numeroAbonneCanal: numero }).where(eq(schema.abonne.idAbonne, params.idAbonne)).run();
  // 11.5 : tracé au journal avec le numéro remplacé, pour retrouver une faute de frappe corrigée
  db.insert(schema.journalAudit)
    .values({
      utilisateurId: params.userId,
      action: abonne.numeroAbonneCanal ? "MODIFICATION" : "CREATION",
      tableCible: "abonne",
      idCible: String(params.idAbonne),
      valeurAvant: abonne.numeroAbonneCanal ? JSON.stringify({ numeroAbonneCanal: abonne.numeroAbonneCanal }) : null,
      valeurApres: JSON.stringify({ numeroAbonneCanal: numero }),
    })
    .run();
  return { numeroAbonneCanal: numero };
}

// Recrutement : le numéro déjà connu est enregistré sur le client ; un client qui en a déjà un autre ne peut pas le changer à l'occasion d'une
// vente (la correction passe par sa fiche, réservée à l'encadrement).
export function appliquerNumeroAbonneCanalAuRecrutement(db: Db, params: { idAbonne: number; numero: unknown; userId: number }) {
  const numero = normaliserNumeroAbonneCanal(params.numero);
  const actuel = numeroAbonneCanalDe(db, params.idAbonne);
  if (actuel && actuel !== numero) {
    throw new Error(`Ce client a déjà le n° d'abonné CANAL+ ${actuel} : il ne se change pas à la caisse`);
  }
  definirNumeroAbonneCanal(db, { idAbonne: params.idAbonne, numero, userId: params.userId });
}
