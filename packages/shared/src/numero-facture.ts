// « 1226-1 » (mois, année, rang) ; les factures antérieures à ce format gardent leur numéro d'origine
export function numeroDeFacture(facture: { idFacture: number; numeroFacture?: string | null }): string {
  return facture.numeroFacture ?? String(facture.idFacture);
}
