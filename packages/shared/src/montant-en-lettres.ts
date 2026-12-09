// Un montant en toutes lettres, en français (« cinq mille »), pour la ligne sous le total d'une facture. Orthographe traditionnelle :
// « et » devant un (vingt et un, soixante et onze), vingt et cent prennent un s seulement quand rien ne les suit.

const UNITES = ["zéro", "un", "deux", "trois", "quatre", "cinq", "six", "sept", "huit", "neuf", "dix", "onze", "douze", "treize", "quatorze", "quinze", "seize"];
const DIZAINES = ["", "", "vingt", "trente", "quarante", "cinquante", "soixante"];

// 0 à 99 ; `final` : rien ne suit le nombre, donc quatre-vingts prend son s
function moinsDeCent(n: number, final: boolean): string {
  if (n <= 16) return UNITES[n]!;
  if (n < 20) return `dix-${UNITES[n - 10]}`;
  if (n < 70) {
    const reste = n % 10;
    const dizaine = DIZAINES[Math.floor(n / 10)]!;
    return reste === 0 ? dizaine : reste === 1 ? `${dizaine} et un` : `${dizaine}-${UNITES[reste]}`;
  }
  if (n < 80) return n === 71 ? "soixante et onze" : `soixante-${moinsDeCent(n - 60, final)}`;
  if (n === 80) return final ? "quatre-vingts" : "quatre-vingt";
  return `quatre-vingt-${moinsDeCent(n - 80, final)}`;
}

// 0 à 999
function moinsDeMille(n: number, final: boolean): string {
  const centaines = Math.floor(n / 100);
  const reste = n % 100;
  if (centaines === 0) return moinsDeCent(reste, final);
  const cent = centaines === 1 ? "cent" : `${UNITES[centaines]} cent${reste === 0 && final ? "s" : ""}`;
  return reste === 0 ? cent : `${cent} ${moinsDeCent(reste, final)}`;
}

const ECHELLES = [
  { valeur: 1_000_000_000, singulier: "milliard", pluriel: "milliards" },
  { valeur: 1_000_000, singulier: "million", pluriel: "millions" },
];

function positif(n: number): string {
  if (n === 0) return "zéro";
  const parties: string[] = [];
  let reste = n;
  for (const { valeur, singulier, pluriel } of ECHELLES) {
    const quotient = Math.floor(reste / valeur);
    if (quotient > 0) {
      // le multiplicateur d'un million est un nom : « deux cents millions », « quatre-vingts millions »
      parties.push(quotient === 1 ? `un ${singulier}` : `${moinsDeMille(quotient, true)} ${pluriel}`);
      reste -= quotient * valeur;
    }
  }
  const milliers = Math.floor(reste / 1000);
  if (milliers > 0) {
    parties.push(milliers === 1 ? "mille" : `${moinsDeMille(milliers, false)} mille`);
    reste -= milliers * 1000;
  }
  if (reste > 0) parties.push(moinsDeMille(reste, true));
  return parties.join(" ");
}

// arrondi à l'unité (le franc CFA n'a pas de centimes) ; un montant négatif commence par « moins »
export function montantEnLettres(montant: number): string {
  const arrondi = Math.round(montant);
  return arrondi < 0 ? `moins ${positif(-arrondi)}` : positif(arrondi);
}
