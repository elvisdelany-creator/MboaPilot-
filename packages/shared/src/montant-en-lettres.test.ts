import { describe, it, expect } from "vitest";
import { montantEnLettres } from "./montant-en-lettres.js";

describe("montant en lettres", () => {
  it("les petits nombres", () => {
    expect(montantEnLettres(0)).toBe("zéro");
    expect(montantEnLettres(1)).toBe("un");
    expect(montantEnLettres(16)).toBe("seize");
    expect(montantEnLettres(21)).toBe("vingt et un");
    expect(montantEnLettres(22)).toBe("vingt-deux");
    expect(montantEnLettres(71)).toBe("soixante et onze");
    expect(montantEnLettres(77)).toBe("soixante-dix-sept");
    expect(montantEnLettres(80)).toBe("quatre-vingts");
    expect(montantEnLettres(81)).toBe("quatre-vingt-un");
    expect(montantEnLettres(91)).toBe("quatre-vingt-onze");
    expect(montantEnLettres(99)).toBe("quatre-vingt-dix-neuf");
  });

  it("les centaines : cent prend un s seulement s'il est seul au bout", () => {
    expect(montantEnLettres(100)).toBe("cent");
    expect(montantEnLettres(101)).toBe("cent un");
    expect(montantEnLettres(200)).toBe("deux cents");
    expect(montantEnLettres(280)).toBe("deux cent quatre-vingts");
    expect(montantEnLettres(305)).toBe("trois cent cinq");
  });

  it("les milliers : mille ne change pas, vingt et cent gardent leur s devant lui seulement pour cent", () => {
    expect(montantEnLettres(1000)).toBe("mille");
    expect(montantEnLettres(5000)).toBe("cinq mille");
    expect(montantEnLettres(10500)).toBe("dix mille cinq cents");
    expect(montantEnLettres(80000)).toBe("quatre-vingt mille");
    expect(montantEnLettres(200000)).toBe("deux cent mille");
    expect(montantEnLettres(21000)).toBe("vingt et un mille");
    expect(montantEnLettres(18350)).toBe("dix-huit mille trois cent cinquante");
  });

  it("les millions et au-delà", () => {
    expect(montantEnLettres(1_000_000)).toBe("un million");
    expect(montantEnLettres(2_000_000)).toBe("deux millions");
    expect(montantEnLettres(1_250_000)).toBe("un million deux cent cinquante mille");
    expect(montantEnLettres(3_000_080)).toBe("trois millions quatre-vingts");
    expect(montantEnLettres(1_000_000_000)).toBe("un milliard");
  });

  it("un montant négatif ou non entier n'invente rien", () => {
    expect(montantEnLettres(-5000)).toBe("moins cinq mille");
    expect(montantEnLettres(1234.6)).toBe("mille deux cent trente-cinq");
  });
});
