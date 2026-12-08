import { calculerDateFin, type ModeDuree } from "./validite-abonnement.js";

// Un client peut payer plusieurs périodes d'avance (6 mois, un an) : la formule et ses options sont facturées autant de fois, le matériel
// d'un kit une seule.
export const NOMBRE_PERIODES_MAX = 36;

// Périodes de la formule qui ne sont pas encore terminées aujourd'hui, celle en cours comprise : ce sur quoi porte l'écart de prix quand un
// client passe à une formule supérieure après avoir payé d'avance.
export function periodesRestantes(aujourdHui: string, dateFin: string, dureeCycles: number, modeDuree: ModeDuree): number {
  let periodes = 1;
  while (periodes < NOMBRE_PERIODES_MAX * 2 && calculerDateFin(aujourdHui, periodes * dureeCycles, modeDuree) < dateFin) periodes++;
  return periodes;
}

// libellé d'une ligne vendue pour plusieurs périodes, le même à la caisse et sur le duplicata
export function libelleAvecDuree(libelle: string, nombrePeriodes: number, dureeCycles: number): string {
  if (nombrePeriodes <= 1) return libelle;
  return dureeCycles === 1 ? `${libelle} — ${nombrePeriodes} mois` : `${libelle} × ${nombrePeriodes}`;
}
