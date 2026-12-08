import { describe, it, expect } from "vitest";
import { libelleAvecDuree, periodesRestantes } from "./duree-vente.js";

describe("périodes d'un abonnement encore non terminées", () => {
  it("compte la période entamée, en cycles de 30 jours", () => {
    // 6 mois à partir du 01/01 : fin le 29/06
    expect(periodesRestantes("2027-01-01", "2027-06-29", 1, "STRICT_30J")).toBe(6);
    expect(periodesRestantes("2027-01-30", "2027-06-29", 1, "STRICT_30J")).toBe(6);
    expect(periodesRestantes("2027-01-31", "2027-06-29", 1, "STRICT_30J")).toBe(5);
    expect(periodesRestantes("2027-06-29", "2027-06-29", 1, "STRICT_30J")).toBe(1);
  });

  it("suit les mois civils et les formules de plusieurs mois", () => {
    expect(periodesRestantes("2027-01-01", "2027-12-31", 1, "MOIS_CIVIL")).toBe(12);
    expect(periodesRestantes("2027-01-01", "2027-06-29", 3, "STRICT_30J")).toBe(2);
  });
});

describe("libellé d'une ligne vendue pour plusieurs périodes", () => {
  it("dit les mois, ou le nombre de périodes d'une formule longue", () => {
    expect(libelleAvecDuree("ACCESS", 1, 1)).toBe("ACCESS");
    expect(libelleAvecDuree("ACCESS", 6, 1)).toBe("ACCESS — 6 mois");
    expect(libelleAvecDuree("12 mois", 2, 12)).toBe("12 mois × 2");
  });
});
