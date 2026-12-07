import { describe, expect, it } from "vitest";
import { peutAccederVue, peutAdministrerInstallation, peutSuivreEcheances, vuesAccessibles, type RoleUtilisateur, type VueApplication } from "./acces-vues.js";

// 2.5.1 : matrice des rôles — l'interface ne propose que les écrans que l'API
// autorise (mêmes rôles que les gardes exigerRole de apps/api/src/app.ts).
// Constaté en test grandeur nature : un Comptable voyait l'écran de Caisse entier
// (« Valider et encaisser ») et recevait des toasts « Rôle non autorisé » à
// l'ouverture ; un Technicien SAV voyait la Caisse de la même façon.
describe("peutAccederVue (2.5.1)", () => {
  const ATTENDU: Record<RoleUtilisateur, VueApplication[]> = {
    ADMINISTRATEUR: ["dashboard", "caisse", "sav", "clients", "apporteurs", "stock", "etats", "administration"],
    GERANT: ["dashboard", "caisse", "sav", "clients", "apporteurs", "stock", "etats", "administration"],
    CAISSIER: ["dashboard", "caisse", "sav", "clients"],
    TECHNICIEN_SAV: ["dashboard", "sav"],
    COMPTABLE: ["dashboard", "clients", "etats"],
    APPORTEUR: [],
  };

  for (const [role, vues] of Object.entries(ATTENDU) as [RoleUtilisateur, VueApplication[]][]) {
    it(`${role} accède exactement à : ${vues.join(", ") || "aucun écran (fiche apporteur dédiée)"}`, () => {
      expect(vuesAccessibles(role)).toEqual(vues);
    });
  }

  it("refuse la Caisse au Comptable et au Technicien SAV", () => {
    expect(peutAccederVue("COMPTABLE", "caisse")).toBe(false);
    expect(peutAccederVue("TECHNICIEN_SAV", "caisse")).toBe(false);
  });

  it("refuse le SAV au Comptable", () => {
    expect(peutAccederVue("COMPTABLE", "sav")).toBe(false);
  });

  it("réserve les États au pilotage financier : refusés au Caissier, au Technicien SAV et à l'Apporteur", () => {
    expect(peutAccederVue("CAISSIER", "etats")).toBe(false);
    expect(peutAccederVue("TECHNICIEN_SAV", "etats")).toBe(false);
    expect(peutAccederVue("APPORTEUR", "etats")).toBe(false);
    expect(peutAccederVue("COMPTABLE", "etats")).toBe(true);
  });

  it("un rôle inconnu n'accède à rien", () => {
    expect(peutAccederVue("PIRATE" as never, "dashboard")).toBe(false);
    expect(vuesAccessibles("PIRATE" as never)).toEqual([]);
  });
});

// Constaté en test grandeur nature : le tableau de bord demandait les échéances pour tout le monde ; le Technicien SAV recevait « Rôle non
// autorisé » et la liste restait sur « Chargement… ».
describe("peutSuivreEcheances (2.5.1 : abonnements à échéance et expirés, lecture financière)", () => {
  it.each([
    ["ADMINISTRATEUR", true],
    ["GERANT", true],
    ["CAISSIER", true],
    ["COMPTABLE", true],
    ["TECHNICIEN_SAV", false],
    ["APPORTEUR", false],
    ["PIRATE", false],
  ])("%s : %s", (role, attendu) => {
    expect(peutSuivreEcheances(role as RoleUtilisateur)).toBe(attendu);
  });
});

// licence, sauvegardes : le serveur les réserve à l'Administrateur (gardes « admin ») ; constaté : le Gérant voyait les boutons et recevait « Rôle non autorisé »
describe("peutAdministrerInstallation", () => {
  it("réserve la prolongation de licence et l'export des données à l'Administrateur", () => {
    const roles: RoleUtilisateur[] = ["ADMINISTRATEUR", "GERANT", "CAISSIER", "TECHNICIEN_SAV", "COMPTABLE", "APPORTEUR"];
    expect(roles.filter(peutAdministrerInstallation)).toEqual(["ADMINISTRATEUR"]);
  });
});
