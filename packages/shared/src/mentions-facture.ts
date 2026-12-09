// Ce que la facture dit en plus des montants : les repères de l'abonnement et la promotion en cours. Une seule rédaction, reprise par le
// ticket à l'écran, la feuille A5 et l'imprimante réseau.

export const MESSAGE_PROMO_MAX = 300;

export interface ReperesFacture {
  // n° d'abonné attribué par CANAL+ ; null tant qu'il n'est pas connu (la ligne n'est alors pas imprimée)
  numeroAbonne: string | null;
  numerosDecodeur: string[];
  numerosCarte: string[];
  // fin de la période payée (AAAA-MM-JJ) ; null pour une vente sans abonnement
  dateFin: string | null;
}

const jourFrancais = (date: string) => date.split("-").reverse().join("/");

// `duplicata` : l'échéance est celle du jour de la réimpression, un réabonnement a pu la déplacer depuis la vente
export function lignesReperes(reperes: ReperesFacture, options: { duplicata?: boolean } = {}): string[] {
  return [
    reperes.numeroAbonne !== null ? `N° abonné : ${reperes.numeroAbonne}` : null,
    reperes.numerosDecodeur.length > 0 ? `N° décodeur : ${reperes.numerosDecodeur.join(", ")}` : null,
    reperes.numerosCarte.length > 0 ? `N° carte : ${reperes.numerosCarte.join(", ")}` : null,
    reperes.dateFin !== null ? `${options.duplicata ? "Échéance actuelle" : "Échéance abonnement"} : ${jourFrancais(reperes.dateFin)}` : null,
  ].filter((ligne): ligne is string => ligne !== null);
}

// vrai tant que le dernier jour d'affichage n'est pas passé (texte et image)
export const promoEnCours = (jusquau: string | null | undefined, aujourdHui: string): boolean => !jusquau || aujourdHui <= jusquau;

// le texte à imprimer aujourd'hui, ou null : sans texte, ou une fois passé le dernier jour de la promotion
export function promoAAfficher(message: string | null | undefined, jusquau: string | null | undefined, aujourdHui: string): string | null {
  const texte = message?.trim();
  if (!texte || !promoEnCours(jusquau, aujourdHui)) return null;
  return texte;
}
