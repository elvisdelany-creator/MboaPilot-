import { describe, it, expect } from "vitest";
import { calculerPrixKitHorsFormule, calculerPromoKit, type Kit } from "./prix-kit.js";

const kit: Kit = { reglePrix: "PRIX_DECODEUR_VARIABLE_SELON_FORMULE", prixParaboleAccessoires: 0, prixDecodeurParFormule: { 1: 10000, 2: 5000 } };
const acc = { idFormule: 1, prix: 5000 };

describe("promotion sur le matériel d'un kit", () => {
  it("remplace le prix du matériel pour la seule formule visée", () => {
    const enPromo = { ...kit, promosMateriel: { 1: 4000 } };
    expect(calculerPrixKitHorsFormule(enPromo, acc)).toBe(4000);
    expect(calculerPromoKit(enPromo, acc)).toEqual({ normal: 10000, promo: 4000 });
    expect(calculerPrixKitHorsFormule(enPromo, { idFormule: 2, prix: 8000 })).toBe(5000);
  });

  it("est ignorée quand le prix normal est descendu au niveau de la promotion", () => {
    const perimee = { ...kit, promosMateriel: { 1: 12000 } };
    expect(calculerPrixKitHorsFormule(perimee, acc)).toBe(10000);
    expect(calculerPromoKit(perimee, acc)).toBeNull();
  });
});
