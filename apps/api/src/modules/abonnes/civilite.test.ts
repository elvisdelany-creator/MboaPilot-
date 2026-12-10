import { describe, it, expect, beforeEach } from "vitest";
import { creerDbTest, type Db } from "../../test-utils/db.js";
import { creerAbonne, modifierAbonne, trouverAbonne } from "./abonne.repository.js";
import { anonymiserAbonne } from "./anonymisation.service.js";
import { definirNumeroAbonneCanal } from "./numero-abonne-canal.service.js";
import { recruterAbonne } from "../abonnements/recrutement.service.js";
import { executerJobQuotidien } from "../jobs/job-quotidien.service.js";
import * as schema from "../../db/schema.js";

// La relance dit « M. NGA » ou « Mme NGA » : la civilité se renseigne sur la fiche (facultative), jamais devinée.
let db: Db;
let siteId: number;
let userId: number;
let idFormule: number;

beforeEach(() => {
  db = creerDbTest();
  const ent = db.insert(schema.entreprise).values({ nom: "NEXT SERVICES" }).returning().get();
  siteId = db.insert(schema.site).values({ idEntreprise: ent.idEntreprise, nom: "Site A" }).returning().get().idSite;
  userId = db.insert(schema.utilisateur).values({ siteId, nom: "A", prenom: "B", identifiant: "ab", motDePasseHash: "h", role: "ADMINISTRATEUR" }).returning().get().idUser;
  const fam = db.insert(schema.familleAbonnement).values({ libelle: "CANAL+" }).returning().get();
  idFormule = db.insert(schema.formule).values({ idFamille: fam.idFamille, libelle: "ACCESS", prix: 5000, rang: 1 }).returning().get().idFormule;
});

const client = (extra: object = {}) => creerAbonne(db, { siteId, nom: "NGA", prenom: "Jean", telephone: "690000000", ...extra });

describe("civilité du client", () => {
  it("est facultative, se renseigne à la création, se corrige et s'efface", () => {
    expect(client().civilite).toBeNull();
    const c = client({ civilite: "M" });
    expect(c.civilite).toBe("M");
    expect(modifierAbonne(db, c.idAbonne, { civilite: "MME" }).civilite).toBe("MME");
    expect(modifierAbonne(db, c.idAbonne, { nom: "Nouveau" }).civilite).toBe("MME");
    expect(modifierAbonne(db, c.idAbonne, { civilite: null }).civilite).toBeNull();
  });

  it("refuse toute autre valeur", () => {
    expect(() => client({ civilite: "Docteur" })).toThrow(/civilité/);
    expect(() => modifierAbonne(db, client().idAbonne, { civilite: "x" as "M" })).toThrow(/civilité/);
  });

  it("est effacée par l'anonymisation", () => {
    const c = client({ civilite: "MME" });
    anonymiserAbonne(db, { idAbonne: c.idAbonne, userId });
    expect(trouverAbonne(db, c.idAbonne)!.civilite).toBeNull();
  });

  it("le rappel envoyé par le traitement du jour nomme le client, sa formule et son n° d'abonné", () => {
    const c = client({ civilite: "M" });
    definirNumeroAbonneCanal(db, { idAbonne: c.idAbonne, numero: "15290946", userId });
    recruterAbonne(db, { siteId, userId, aujourdHui: "2026-11-01", abonne: { idAbonne: c.idAbonne }, idFormule, montantEncaisse: 5000 });

    executerJobQuotidien(db, "2026-11-27");

    const message = db.select().from(schema.notification).all()[0].message;
    expect(message).toContain("NEXT SERVICES : ");
    expect(message).toContain("M. NGA");
    expect(message).toContain("CANAL+ ACCESS");
    expect(message).toContain("(abonné n° 15290946)");
  });
});
