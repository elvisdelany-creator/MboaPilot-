import { describe, it, expect } from "vitest";
import { lignesReperes, promoAAfficher } from "./mentions-facture.js";

describe("repères d'abonnement imprimés sur la facture", () => {
  it("donne le n° abonné, le décodeur, la carte et l'échéance", () => {
    expect(lignesReperes({ numeroAbonne: "15290946", numerosDecodeur: ["SN-001"], numerosCarte: ["C-9"], dateFin: "2027-07-05" })).toEqual([
      "N° abonné : 15290946",
      "N° décodeur : SN-001",
      "N° carte : C-9",
      "Échéance abonnement : 05/07/2027",
    ]);
  });

  it("n'écrit que ce qui est connu, et nomme l'échéance d'un duplicata « actuelle »", () => {
    expect(lignesReperes({ numeroAbonne: "15290946/1", numerosDecodeur: [], numerosCarte: [], dateFin: null })).toEqual(["N° abonné : 15290946/1"]);
    expect(lignesReperes({ numeroAbonne: null, numerosDecodeur: [], numerosCarte: [], dateFin: null })).toEqual([]);
    expect(lignesReperes({ numeroAbonne: null, numerosDecodeur: ["A", "B"], numerosCarte: [], dateFin: "2027-01-31" }, { duplicata: true })).toEqual([
      "N° décodeur : A, B",
      "Échéance actuelle : 31/01/2027",
    ]);
  });
});

describe("promotion imprimée sur la facture", () => {
  it("s'affiche jusqu'au dernier jour compris, ou sans limite", () => {
    expect(promoAAfficher("  Noël : -10 %  ", "2026-12-31", "2026-12-31")).toBe("Noël : -10 %");
    expect(promoAAfficher("Noël", null, "2030-01-01")).toBe("Noël");
  });

  it("disparaît une fois la date passée, ou sans texte", () => {
    expect(promoAAfficher("Noël", "2026-12-31", "2027-01-01")).toBeNull();
    expect(promoAAfficher("   ", null, "2026-12-01")).toBeNull();
    expect(promoAAfficher(null, null, "2026-12-01")).toBeNull();
  });
});
