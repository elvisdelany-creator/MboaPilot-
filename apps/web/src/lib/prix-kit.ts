import { calculerPrixKit, calculerPrixKitHorsFormule, calculerPromoKit, type Kit, type FormuleReference } from "@mboapilot/shared";

// 5.1.1 : calculerPrixKit lève une erreur si aucun prix décodeur n'est
// configuré pour la formule choisie (ex. formule tout juste ajoutée au
// catalogue) — jamais de NaN affiché ni envoyé au serveur.
export function calculerPrixKitSecurise(kit: Kit, formuleChoisie: FormuleReference): number | null {
  try {
    return calculerPrixKit(kit, formuleChoisie);
  } catch {
    return null;
  }
}

// 5.1.1 : part matériel du kit, à afficher et à facturer EN PLUS de la ligne
// formule (le prix du kit embarque déjà la formule de départ, sauf PRIX_FIXE)
export function calculerPrixKitHorsFormuleSecurise(kit: Kit, formuleChoisie: FormuleReference): number | null {
  try {
    return calculerPrixKitHorsFormule(kit, formuleChoisie);
  } catch {
    return null;
  }
}

// la promotion qui s'applique à ce kit pour cette formule (prix normal du matériel et prix promo), s'il y en a une
export function promoKitSecurisee(kit: Kit, formuleChoisie: FormuleReference): { normal: number; promo: number } | null {
  try {
    return calculerPromoKit(kit, formuleChoisie);
  } catch {
    return null;
  }
}
