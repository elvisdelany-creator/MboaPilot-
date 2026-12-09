import { describe, it, expect, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { creerDbTest, type Db } from "../../test-utils/db.js";
import { buildApp } from "../../app.js";
import { creerUtilisateur } from "../utilisateurs/utilisateur.repository.js";
import * as schema from "../../db/schema.js";

// Constaté en test des droits : un caissier lisait le montant des commissions sur la fiche client, le taux de commission de chaque
// apporteur et le taux de commission vendeur de l'entreprise. Aucun écran de caisse ne les affiche ; ils restent à l'encadrement.
const JWT_SECRET_TEST = "secret-de-test-ne-jamais-utiliser-en-prod";

let db: Db;
let app: FastifyInstance;
let idAbonne: number;

beforeEach(() => {
  db = creerDbTest();
  const ent = db.insert(schema.entreprise).values({ nom: "Boutique Test", tauxCommissionVendeurDefaut: 123 }).returning().get();
  const siteId = db.insert(schema.site).values({ idEntreprise: ent.idEntreprise, nom: "Site A" }).returning().get().idSite;
  const userGerant = creerUtilisateur(db, { siteId, nom: "Mbia", prenom: "Luc", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" }).idUser;
  creerUtilisateur(db, { siteId, nom: "Caisse", prenom: "Lea", identifiant: "caisse1", motDePasse: "motdepasse-secret", role: "CAISSIER" });
  const idApporteur = db.insert(schema.sousDistributeur).values({ nom: "Jean-Claude Mbarga", telephone: "600000090", tauxCommissionDefaut: 137 }).returning().get().idApporteur;
  const famille = db.insert(schema.familleAbonnement).values({ libelle: "CANAL+" }).returning().get();
  const formule = db.insert(schema.formule).values({ idFamille: famille.idFamille, libelle: "EVASION", prix: 10500, rang: 2 }).returning().get();
  idAbonne = db.insert(schema.abonne).values({ siteId, nom: "Essomba", prenom: "Marie", telephone: "677000001", apporteurId: idApporteur }).returning().get().idAbonne;
  const numero = db
    .insert(schema.abonnement)
    .values({ idAbonne, idFormule: formule.idFormule, siteId, dateDebut: "2026-10-01", dateFin: "2026-10-30", statut: "ACTIF", creePar: userGerant })
    .returning()
    .get().numeroAbonnement;
  db.insert(schema.suiviCommissionCanalplus).values({ numeroAbonnement: numero, vendeurId: userGerant, apporteurId: idApporteur, montantCommission: 1234, dateFinProbatoire: "2027-02-01", statut: "EN_COURS" }).run();
  app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
});

const lire = async (identifiant: string, url: string) => {
  const connexion = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { identifiant, motDePasse: "motdepasse-secret" } });
  return app.inject({ method: "GET", url: `/api/v1${url}`, headers: { authorization: `Bearer ${connexion.json().token as string}` } });
};

describe("fiche client vue par un caissier", () => {
  it("ne montre aucune commission", async () => {
    const reponse = await lire("caisse1", `/abonnes/${idAbonne}/fiche-360`);

    expect(reponse.statusCode).toBe(200);
    expect(reponse.json().commissionsCanalplus).toEqual([]);
    expect(reponse.json().abonnements).toHaveLength(1);
    expect(reponse.body).not.toContain("1234");
  });

  it("le gérant garde le suivi des commissions", async () => {
    const reponse = await lire("gerant1", `/abonnes/${idAbonne}/fiche-360`);

    expect(reponse.json().commissionsCanalplus).toHaveLength(1);
    expect(reponse.json().commissionsCanalplus[0].montantCommission).toBe(1234);
  });
});

describe("taux de commission vus par un caissier", () => {
  it("la liste des apporteurs reste utilisable mais sans leur taux", async () => {
    const reponse = await lire("caisse1", "/apporteurs");

    expect(reponse.statusCode).toBe(200);
    expect(reponse.json()).toHaveLength(1);
    expect(reponse.json()[0]).toMatchObject({ nom: "Jean-Claude Mbarga", actif: 1, tauxCommissionDefaut: null });
    expect(reponse.body).not.toContain("137");
  });

  it("les informations de l'entreprise n'indiquent pas le taux vendeur", async () => {
    const reponse = await lire("caisse1", "/entreprise");

    expect(reponse.statusCode).toBe(200);
    expect(reponse.json().entreprise.nom).toBe("Boutique Test");
    expect(reponse.json().entreprise.tauxCommissionVendeurDefaut).toBeNull();
  });

  it("le gérant voit les deux taux", async () => {
    expect((await lire("gerant1", "/apporteurs")).json()[0].tauxCommissionDefaut).toBe(137);
    expect((await lire("gerant1", "/entreprise")).json().entreprise.tauxCommissionVendeurDefaut).toBe(123);
  });
});
