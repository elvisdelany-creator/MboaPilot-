// Ce qu'une ligne de vente a vendu, sous le nom que le client a vu. Dans l'ordre : l'article, le kit, l'option, la formule au moment de la vente.
// Une ligne sans aucune de ces références est la main-d'œuvre d'une réparation (seul cas, sav.service.ts), ou l'avoir qui la reprend.
export const LIBELLE_MAIN_DOEUVRE = "Main-d'œuvre";

export interface ReferencesLigne {
  produit: string | null | undefined;
  kit: string | null | undefined;
  option: string | null | undefined;
  formule: string | null | undefined;
}

export const libelleLigneVente = ({ produit, kit, option, formule }: ReferencesLigne): string => produit ?? kit ?? option ?? formule ?? LIBELLE_MAIN_DOEUVRE;
