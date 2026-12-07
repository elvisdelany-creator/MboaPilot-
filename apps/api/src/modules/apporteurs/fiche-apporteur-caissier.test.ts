import { describe, it, expect, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { creerDbTest, type Db } from "../../test-utils/db.js";
import { buildApp } from "../../app.js";
import { creerUtilisateur } from "../utilisateurs/utilisateur.repository.js";
import * as schema from "../../db/schema.js";

// Constaté en test des rôles : la fiche lue par un caissier masquait le solde mais renvoyait le chiffre d'affaires, le montant de chaque
// commission et les clients recrutés (n° de CNI, adresse compris). Aucun écran du caissier ne les affiche.
const JWT_SECRET_TEST = "secret-de-test-ne-jamais-utiliser-en-prod";

let db: Db;
let app: FastifyInstance;
let idApporteur: number;

beforeEach(() => {
  db = creerDbTest();
  const ent = db.insert(schema.entreprise).values({ nom: "Boutique Test" }).returning().get();
  const siteId = db.insert(schema.site).values({ idEntreprise: ent.idEntreprise, nom: "Site A" }).returning().get().idSite;
  const userGerant = creerUtilisateur(db, { siteId, nom: "Mbia", prenom: "Luc", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" }).idUser;
  creerUtilisateur(db, { siteId, nom: "Caisse", prenom: "Lea", identifiant: "caisse1", motDePasse: "motdepasse-secret", role: "CAISSIER" });
  idApporteur = db.insert(schema.sousDistributeur).values({ nom: "Jean-Claude Mbarga", telephone: "600000090", tauxCommissionDefaut: 100 }).returning().get().idApporteur;
  const famille = db.insert(schema.familleAbonnement).values({ libelle: "CANAL+" }).returning().get();
  const formule = db.insert(schema.formule).values({ idFamille: famille.idFamille, libelle: "EVASION", prix: 10500, rang: 2 }).returning().get();
  const abonne = db
    .insert(schema.abonne)
    .values({ siteId, nom: "Essomba", prenom: "Marie", telephone: "677000001", numeroCni: "CNI-SECRET", apporteurId: idApporteur })
    .returning()
    .get();
  const numero = db
    .insert(schema.abonnement)
    .values({ idAbonne: abonne.idAbonne, idFormule: formule.idFormule, siteId, dateDebut: "2026-10-01", dateFin: "2026-10-30", statut: "ACTIF", creePar: userGerant })
    .returning()
    .get().numeroAbonnement;
  db.insert(schema.facture).values({ siteId, idAbonne: abonne.idAbonne, creePar: userGerant, montantTotal: 10500, statut: "VALIDEE" }).run();
  db.insert(schema.suiviCommissionCanalplus).values({ numeroAbonnement: numero, vendeurId: userGerant, apporteurId: idApporteur, montantCommission: 1050, dateFinProbatoire: "2027-02-01", statut: "CONFIRMEE" }).run();
  db.insert(schema.reglementCommission).values({ apporteurId: idApporteur, montant: 500, modePaiement: "VIREMENT", reference: "VIR-77", utilisateurId: userGerant }).run();
  app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
});

const fiche = async (identifiant: string) => {
  const connexion = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { identifiant, motDePasse: "motdepasse-secret" } });
  return app.inject({ method: "GET", url: `/api/v1/apporteurs/${idApporteur}/fiche`, headers: { authorization: `Bearer ${connexion.json().token as string}` } });
};

describe("fiche d'un apporteur vue par un caissier", () => {
  it("ne porte que l'apporteur : ni chiffre d'affaires, ni client, ni commission, ni règlement", async () => {
    const reponse = await fiche("caisse1");

    expect(reponse.statusCode).toBe(200);
    expect(reponse.json()).toMatchObject({
      apporteur: { idApporteur, nom: "Jean-Claude Mbarga" },
      motifMasquage: "ROLE",
      chiffreAffaires: 0,
      abonnes: [],
      commissionsCanalplus: [],
      reglements: [],
      montantCommissionConfirmee: 0,
      montantCommissionRegle: 0,
      soldeCommissionDu: 0,
    });
    for (const secret of ["CNI-SECRET", "677000001", "Essomba", "VIR-77"]) expect(reponse.body).not.toContain(secret);
  });

  it("le gérant garde la fiche complète", async () => {
    const reponse = (await fiche("gerant1")).json();

    expect(reponse).toMatchObject({ motifMasquage: null, chiffreAffaires: 10500, montantCommissionConfirmee: 1050, soldeCommissionDu: 550 });
    expect(reponse.abonnes).toHaveLength(1);
    expect(reponse.commissionsCanalplus).toHaveLength(1);
  });
});
