import { describe, it, expect, beforeEach } from "vitest";
import { creerDbTest, type Db } from "../../test-utils/db.js";
import { creerFamille, creerFormule, creerOption, lierOptionFormule, listerOptions, modifierOption } from "./catalogue.repository.js";
import { chargerCatalogueDepart } from "./catalogue-depart.js";

// Demandé par la boutique : une option DStv ne s'attribue pas à une formule CANAL+.
let db: Db;
let canal: number;
let dstv: number;
let formuleCanal: number;
let formuleDstv: number;
const formule = (idFamille: number, libelle: string) => creerFormule(db, { idFamille, libelle, prix: 5000, rang: 1, modeDuree: "STRICT_30J", dureeCycles: 1 }).idFormule;
const operateur = (idOption: number) => listerOptions(db).find((o) => o.idOption === idOption)!.idFamille;

beforeEach(() => {
  db = creerDbTest();
  canal = creerFamille(db, { libelle: "CANAL+" }).idFamille;
  dstv = creerFamille(db, { libelle: "DStv" }).idFamille;
  formuleCanal = formule(canal, "ACCESS");
  formuleDstv = formule(dstv, "PADI");
});

describe("une option appartient à un seul opérateur", () => {
  it("refuse de rattacher une option à la formule d'un autre opérateur", () => {
    const { idOption } = creerOption(db, { libelle: "Extra DStv", prix: 3000, idFamille: dstv });
    expect(() => lierOptionFormule(db, { idFormule: formuleCanal, idOption })).toThrow(/DStv/);
    expect(() => lierOptionFormule(db, { idFormule: formuleDstv, idOption })).not.toThrow();
  });

  it("sans opérateur choisi, le premier rattachement le fixe", () => {
    const { idOption } = creerOption(db, { libelle: "Libre", prix: 3000 });
    lierOptionFormule(db, { idFormule: formuleCanal, idOption });
    expect(operateur(idOption)).toBe(canal);
    expect(() => lierOptionFormule(db, { idFormule: formuleDstv, idOption })).toThrow(/CANAL/);
  });

  it("ne change pas d'opérateur tant qu'une formule d'un autre y est rattachée", () => {
    const { idOption } = creerOption(db, { libelle: "Libre", prix: 3000, idFamille: canal });
    lierOptionFormule(db, { idFormule: formuleCanal, idOption });
    expect(() => modifierOption(db, idOption, { idFamille: dstv })).toThrow();
    expect(operateur(idOption)).toBe(canal);
  });

  it("refuse un opérateur inexistant", () => {
    expect(() => creerOption(db, { libelle: "X", prix: 1, idFamille: 999 })).toThrow();
  });

  it("le catalogue de départ range chaque option chez son opérateur, même sans formule", () => {
    chargerCatalogueDepart(db, ["canal-plus"]);
    expect(listerOptions(db).length).toBeGreaterThan(0);
    expect(listerOptions(db).every((o) => o.idFamille !== null)).toBe(true);
  });
});
