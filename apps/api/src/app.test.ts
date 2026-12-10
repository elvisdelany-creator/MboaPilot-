import { numeroFactureDe } from "./modules/factures/numero-facture.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import Database from "better-sqlite3";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jourDouala } from "@mboapilot/shared";
import { creerDbTest, type Db } from "./test-utils/db.js";
import { JPEG_FACTICE, PNG_FACTICE } from "./test-utils/images.js";
import { buildApp } from "./app.js";
import { creerUtilisateur } from "./modules/utilisateurs/utilisateur.repository.js";
import { SimulateurImpression } from "./modules/impression/simulateur-impression.js";
import * as schema from "./db/schema.js";

// minuit à Douala (UTC+1) comme instant : le serveur compte les jours à l'heure de Douala, donc les dates relatives de ces tests
// aussi — calculées en UTC, elles décalaient d'un jour entre 23 h et minuit UTC
const dateDouala = () => new Date(`${jourDouala()}T00:00:00Z`);

const JWT_SECRET_TEST = "secret-de-test-ne-jamais-utiliser-en-prod";

let db: Db;
let siteId: number;
let userId: number;
let idFormule: number;

beforeEach(() => {
  db = creerDbTest();
  const ent = db.insert(schema.entreprise).values({ nom: "Boutique Test" }).returning().get();
  siteId = db.insert(schema.site).values({ idEntreprise: ent.idEntreprise, nom: "Site A" }).returning().get().idSite;
  userId = creerUtilisateur(db, {
    siteId,
    nom: "A",
    prenom: "B",
    identifiant: "caissier1",
    motDePasse: "motdepasse-secret",
    role: "CAISSIER",
  }).idUser;
  const fam = db.insert(schema.familleAbonnement).values({ libelle: "DSTV" }).returning().get();
  idFormule = db
    .insert(schema.formule)
    .values({ idFamille: fam.idFamille, libelle: "COMPAQ", prix: 13000, rang: 3 })
    .returning()
    .get().idFormule;
});

async function connecter(app: FastifyInstance, identifiant = "caissier1", motDePasse = "motdepasse-secret") {
  const reponse = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { identifiant, motDePasse } });
  return reponse.json().token as string;
}

function authHeader(token: string) {
  return { authorization: `Bearer ${token}` };
}

describe("POST /api/v1/auth/login (2.5.1)", () => {
  it("renvoie un jeton et le profil utilisateur (sans le hash) pour des identifiants valides", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { identifiant: "caissier1", motDePasse: "motdepasse-secret" },
    });

    expect(reponse.statusCode).toBe(200);
    const corps = reponse.json();
    expect(corps.token).toBeTypeOf("string");
    expect(corps.utilisateur.identifiant).toBe("caissier1");
    expect(corps.utilisateur).not.toHaveProperty("motDePasseHash");
  });

  // 11.2 : constaté en test grandeur nature — le jeton émis ne contenait aucune
  // date d'expiration : valide indéfiniment, conservé par l'interface dans le
  // navigateur. Un jeton volé, un poste partagé ou un mot de passe réinitialisé
  // après compromission restaient exploitables sans limite de durée.
  it("11.2 : le jeton émis expire au bout d'une journée de travail (12 h)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const charge = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());

    expect(charge.exp).toBeTypeOf("number");
    expect(charge.exp - charge.iat).toBe(12 * 60 * 60);
  });

  it("11.2 : un jeton expiré est refusé (401)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    await app.ready();
    const expire = app.jwt.sign({ idUser: userId, siteId, role: "CAISSIER", idApporteur: null }, { expiresIn: "1ms" });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const reponse = await app.inject({ method: "GET", url: "/api/v1/produits", headers: authHeader(expire) });

    expect(reponse.statusCode).toBe(401);
  });

  it("renvoie 401 pour un mot de passe incorrect", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { identifiant: "caissier1", motDePasse: "faux" },
    });

    expect(reponse.statusCode).toBe(401);
  });

  it("11.2 : verrouille le compte après 5 mots de passe incorrects, avec un message dédié", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });

    for (let i = 0; i < 5; i++) {
      await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { identifiant: "caissier1", motDePasse: "faux" } });
    }

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { identifiant: "caissier1", motDePasse: "motdepasse-secret" },
    });

    expect(reponse.statusCode).toBe(401);
    expect(reponse.json().erreur).toMatch(/verrouill/i);
  });
});

describe("Garde d'authentification (11.2 : RBAC de bout en bout, jamais uniquement côté interface)", () => {
  it("rejette une route métier sans jeton (401)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });

    const reponse = await app.inject({ method: "GET", url: "/api/v1/catalogue" });

    expect(reponse.statusCode).toBe(401);
  });

  it("rejette un jeton invalide (401)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });

    const reponse = await app.inject({
      method: "GET",
      url: "/api/v1/catalogue",
      headers: authHeader("jeton.invalide.forge"),
    });

    expect(reponse.statusCode).toBe(401);
  });

  it("rejette un rôle non autorisé sur une route de vente (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, {
      siteId,
      nom: "Tech",
      prenom: "SAV",
      identifiant: "sav1",
      motDePasse: "motdepasse-secret",
      role: "TECHNICIEN_SAV",
    });
    const token = await connecter(app, "sav1");

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: {
        siteId,
        userId,
        aujourdHui: "2025-11-16",
        abonne: { nom: "Nga Ndongo", prenom: "Valentin", telephone: "690000000" },
        idFormule,
        montantEncaisse: 13000,
      },
    });

    expect(reponse.statusCode).toBe(403);
  });

  // 11.2 : "Désactiver" un compte (Administration) doit couper l'accès
  // immédiatement — pas seulement empêcher une future connexion. Un jeton
  // émis avant la désactivation ne doit plus jamais passer les gardes.
  it("rejette un jeton dont le compte a été désactivé après son émission (401)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    db.update(schema.utilisateur).set({ actif: 0 }).where(eq(schema.utilisateur.idUser, userId)).run();

    const reponse = await app.inject({ method: "GET", url: "/api/v1/catalogue", headers: authHeader(token) });

    expect(reponse.statusCode).toBe(401);
  });

  // 11.2 : un changement de rôle doit aussi s'appliquer immédiatement — le
  // jeton ne doit jamais faire foi sur un rôle désormais périmé en base.
  it("applique le rôle courant en base, pas celui figé dans le jeton, après un changement de rôle (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app); // caissier1, rôle CAISSIER au moment de la connexion

    db.update(schema.utilisateur).set({ role: "TECHNICIEN_SAV" }).where(eq(schema.utilisateur.idUser, userId)).run();

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: {
        siteId,
        userId,
        aujourdHui: "2025-11-16",
        abonne: { nom: "Nga Ndongo", prenom: "Valentin", telephone: "690000000" },
        idFormule,
        montantEncaisse: 13000,
      },
    });

    expect(reponse.statusCode).toBe(403);
  });
});

// Jour 1 en boutique : les abonnés qui existaient avant l'application se reprennent avec leur vraie date de fin, sans fausse vente.
// Réservé à l'encadrement (une reprise crée un abonnement actif sans rien encaisser) ; site, auteur et jour viennent du serveur.
describe("POST /api/v1/abonnements/reprise (4.1, 7.1)", () => {
  async function gerant() {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const gerantId = creerUtilisateur(db, { siteId, nom: "Ger", prenom: "G", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" }).idUser;
    return { app, gerantId, token: await connecter(app, "gerant1") };
  }
  const corps = () => ({ abonne: { nom: "Ngo", prenom: "Paul", telephone: "677000555" }, idFormule, dateFin: new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10) });

  it("un gérant reprend un abonné existant : abonnement actif à la vraie date de fin, aucune facture", async () => {
    const { app, token, gerantId } = await gerant();

    const reponse = await app.inject({ method: "POST", url: "/api/v1/abonnements/reprise", headers: authHeader(token), payload: corps() });

    expect(reponse.statusCode).toBe(201);
    const abonnement = db.select().from(schema.abonnement).where(eq(schema.abonnement.numeroAbonnement, reponse.json().numeroAbonnement)).get()!;
    expect(abonnement).toMatchObject({ dateFin: corps().dateFin, statut: "ACTIF", siteId, creePar: gerantId });
    expect(db.select().from(schema.facture).all()).toHaveLength(0);
    expect(db.select().from(schema.paiement).all()).toHaveLength(0);
  });

  it("ignore le site, l'auteur et le jour envoyés par le poste", async () => {
    const { app, token, gerantId } = await gerant();
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;

    const reponse = await app.inject({ method: "POST", url: "/api/v1/abonnements/reprise", headers: authHeader(token), payload: { ...corps(), siteId: autreSite, userId, aujourdHui: "2020-01-01" } });

    expect(reponse.statusCode).toBe(201);
    const abonnement = db.select().from(schema.abonnement).where(eq(schema.abonnement.numeroAbonnement, reponse.json().numeroAbonnement)).get()!;
    expect(abonnement.siteId).toBe(siteId);
    expect(abonnement.creePar).toBe(gerantId);
    expect(abonnement.dateDebut).not.toBe("2020-01-01");
  });

  it("refuse un caissier (403) : une reprise crée un abonnement actif sans rien encaisser", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const reponse = await app.inject({ method: "POST", url: "/api/v1/abonnements/reprise", headers: authHeader(token), payload: corps() });

    expect(reponse.statusCode).toBe(403);
    expect(db.select().from(schema.abonnement).all()).toHaveLength(0);
  });

  it("refuse un abonné d'un autre site (403)", async () => {
    const { app, token } = await gerant();
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const idAbonne = db.insert(schema.abonne).values({ siteId: autreSite, nom: "Ailleurs", prenom: "A", telephone: "699000000" }).returning().get().idAbonne;

    const reponse = await app.inject({ method: "POST", url: "/api/v1/abonnements/reprise", headers: authHeader(token), payload: { ...corps(), abonne: { idAbonne } } });

    expect(reponse.statusCode).toBe(403);
  });

  it("refuse une date de fin invalide et une requête vide par un 400 explicite, jamais un 500", async () => {
    const { app, token } = await gerant();

    for (const payload of [{ ...corps(), dateFin: "25/11/2026" }, { ...corps(), dateFin: undefined }, {}, { ...corps(), abonne: undefined }]) {
      const reponse = await app.inject({ method: "POST", url: "/api/v1/abonnements/reprise", headers: authHeader(token), payload });
      expect(reponse.statusCode, JSON.stringify(payload)).toBe(400);
      expect(reponse.json().erreur).toEqual(expect.any(String));
    }
    expect(db.select().from(schema.abonnement).all()).toHaveLength(0);
  });
});

// Offre Pro : « export comptable ». Deux journaux CSV et un aperçu des totaux, pour l'encadrement et le comptable ; le site vient du
// jeton, jamais de la requête.
describe("GET /api/v1/export-comptable (journal des ventes et des encaissements)", () => {
  async function comptable() {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Compta", prenom: "C", identifiant: "compta1", motDePasse: "motdepasse-secret", role: "COMPTABLE" });
    return { app, token: await connecter(app, "compta1") };
  }
  function uneVenteDeNovembre() {
    const f = db.insert(schema.facture).values({ siteId, statut: "VALIDEE", montantTotal: 11900, montantTaxe: 1900, creePar: userId, dateCreation: "2026-11-03 09:00:00" }).returning().get();
    db.insert(schema.paiement).values({ idFacture: f.idFacture, mode: "VIREMENT", montant: 11900, utilisateurId: userId, banque: "Afriland", referenceVirement: "VIR-001", statutRapprochement: "EN_ATTENTE", datePaiement: "2026-11-03 09:05:00" }).run();
    return f;
  }
  const periode = "du=2026-11-01&au=2026-11-30";

  it("un comptable télécharge le journal des ventes en CSV, avec un nom de fichier qui dit la période", async () => {
    const { app, token } = await comptable();
    const f = uneVenteDeNovembre();

    const reponse = await app.inject({ method: "GET", url: `/api/v1/export-comptable/ventes?${periode}`, headers: authHeader(token) });

    expect(reponse.statusCode).toBe(200);
    expect(reponse.headers["content-type"]).toMatch(/text\/csv/);
    expect(reponse.headers["content-disposition"]).toContain("journal-ventes-2026-11-01-2026-11-30.csv");
    const [entete, ligne] = reponse.body.split("\r\n");
    expect(entete.startsWith("Date;N° facture;Type")).toBe(true);
    expect(ligne.startsWith(`03/11/2026;${numeroFactureDe(db, f.idFacture)};Vente`)).toBe(true);
  });

  it("télécharge le journal des encaissements, avec la référence du virement à chercher sur le relevé", async () => {
    const { app, token } = await comptable();
    uneVenteDeNovembre();

    const reponse = await app.inject({ method: "GET", url: `/api/v1/export-comptable/encaissements?${periode}`, headers: authHeader(token) });

    expect(reponse.statusCode).toBe(200);
    expect(reponse.headers["content-disposition"]).toContain("journal-encaissements-2026-11-01-2026-11-30.csv");
    expect(reponse.body).toContain("Virement;11900;Afriland;VIR-001;En attente");
  });

  it("l'aperçu annonce les nombres et les totaux des deux fichiers", async () => {
    const { app, token } = await comptable();
    uneVenteDeNovembre();

    const reponse = await app.inject({ method: "GET", url: `/api/v1/export-comptable/apercu?${periode}`, headers: authHeader(token) });

    expect(reponse.statusCode).toBe(200);
    expect(reponse.json()).toEqual({ ventes: { nombre: 1, totalTtc: 11900, totalTva: 1900 }, encaissements: { nombre: 1, total: 11900 } });
  });

  it("ne sort que le site de l'appelant, même si la requête en désigne un autre", async () => {
    const { app, token } = await comptable();
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    db.insert(schema.facture).values({ siteId: autreSite, statut: "VALIDEE", montantTotal: 5000, creePar: userId, dateCreation: "2026-11-03 09:00:00" }).run();

    const reponse = await app.inject({ method: "GET", url: `/api/v1/export-comptable/apercu?${periode}&siteId=${autreSite}`, headers: authHeader(token) });

    expect(reponse.json().ventes.nombre).toBe(0);
  });

  it("refuse un caissier (403) : un export de période livre toute la comptabilité", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    for (const chemin of ["ventes", "encaissements", "apercu"]) {
      const reponse = await app.inject({ method: "GET", url: `/api/v1/export-comptable/${chemin}?${periode}`, headers: authHeader(token) });
      expect(reponse.statusCode, chemin).toBe(403);
    }
  });

  it("refuse une période invalide ou absente par un 400 explicite", async () => {
    const { app, token } = await comptable();

    for (const requete of ["", "du=2026-11-30&au=2026-11-01", "du=n-importe-quoi&au=2026-11-30", "du=2025-01-01&au=2026-11-30"]) {
      const reponse = await app.inject({ method: "GET", url: `/api/v1/export-comptable/ventes?${requete}`, headers: authHeader(token) });
      expect(reponse.statusCode, requete).toBe(400);
      expect(reponse.json().erreur).toEqual(expect.any(String));
    }
  });

  it("refuse sans jeton (401)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    expect((await app.inject({ method: "GET", url: `/api/v1/export-comptable/ventes?${periode}` })).statusCode).toBe(401);
  });
});

describe("POST /api/v1/recrutements", () => {
  // constaté en test grandeur nature (balayage des routes avec un corps vide) :
  // l'absence du champ « abonne » faisait lever une TypeError hors du bloc
  // try/catch de la route, donc une réponse 500 au lieu d'un refus explicite
  it("refuse une requête sans informations d'abonné par un 400 explicite, jamais un 500", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const reponse = await app.inject({ method: "POST", url: "/api/v1/recrutements", headers: authHeader(token), payload: {} });

    expect(reponse.statusCode).toBe(400);
    expect(reponse.json().erreur).toMatch(/abonné/i);
  });

  it("crée un abonnement et renvoie 201", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: {
        siteId,
        userId,
        aujourdHui: "2025-11-16",
        abonne: { nom: "Nga Ndongo", prenom: "Valentin", telephone: "690000000" },
        idFormule,
        montantEncaisse: 13000,
      },
    });

    expect(reponse.statusCode).toBe(201);
    const corps = reponse.json();
    expect(corps.statutFacture).toBe("VALIDEE");
    expect(corps.numeroAbonnement).toBeTypeOf("number");
  });

  it("renvoie 404 si la formule n'existe pas", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: {
        siteId,
        userId,
        aujourdHui: "2025-11-16",
        abonne: { nom: "X", prenom: "Y", telephone: "600000000" },
        idFormule: 999999,
        montantEncaisse: 1000,
      },
    });

    expect(reponse.statusCode).toBe(404);
  });

  // 3.2.3, 6.1, 8.8 : "porte le total, la TVA/taxes le cas échéant" — figée
  // à la création, jamais recalculée si le taux change ensuite
  it("3.2.3, 6.1, 8.8 : renvoie le montant de taxe figé, insensible à un changement ultérieur du taux", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    db.update(schema.entreprise).set({ tauxTva: 2000 }).run(); // 20 %

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: {
        siteId,
        userId,
        aujourdHui: "2025-11-16",
        abonne: { nom: "Nga Ndongo", prenom: "Valentin", telephone: "690000000" },
        idFormule,
        montantEncaisse: 13000,
      },
    });

    expect(reponse.json().montantTaxe).toBe(2167); // 13000 TTC -> HT 10833, taxe 2167

    db.update(schema.entreprise).set({ tauxTva: 500 }).run(); // le taux change après coup

    const facture = db.select().from(schema.facture).where(eq(schema.facture.idFacture, reponse.json().idFacture)).get();
    expect(facture?.montantTaxe).toBe(2167);
  });

  // 3.2.2, 5.4.2 : options complémentaires, avec tarif différencié selon la formule
  it("3.2.2, 5.4.2 : facture une option complémentaire à son tarif différencié pour la formule choisie", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const option = db.insert(schema.optionComplement).values({ libelle: "Option English Plus", prix: 5000 }).returning().get();
    db.insert(schema.formuleOptionCompat).values({ idFormule, idOption: option.idOption, prixSurcharge: 2000 }).run();

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: {
        siteId,
        userId,
        aujourdHui: "2025-11-16",
        abonne: { nom: "Nga Ndongo", prenom: "Valentin", telephone: "690000000" },
        idFormule,
        idsOptions: [option.idOption],
        montantEncaisse: 15000,
      },
    });

    expect(reponse.statusCode).toBe(201);
    const facture = db.select().from(schema.facture).where(eq(schema.facture.idFacture, reponse.json().idFacture)).get();
    expect(facture?.montantTotal).toBe(15000); // 13000 (formule) + 2000 (tarif différencié)
  });

  it("rejette une option non compatible avec la formule choisie (400)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const option = db.insert(schema.optionComplement).values({ libelle: "Option Charme", prix: 7000 }).returning().get();

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: {
        siteId,
        userId,
        aujourdHui: "2025-11-16",
        abonne: { nom: "Nga Ndongo", prenom: "Valentin", telephone: "690000000" },
        idFormule,
        idsOptions: [option.idOption],
        montantEncaisse: 0,
      },
    });

    expect(reponse.statusCode).toBe(400);
  });

  // 2.5.2 : le siteId transmis dans le corps n'est qu'une indication client —
  // c'est toujours celui de l'appelant qui fait foi (sinon un caissier peut
  // recruter un abonné sur un autre site que le sien)
  it("ignore un siteId d'un autre site transmis dans le corps — recrute toujours sur le site de l'appelant", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: {
        siteId: autreSite,
        userId,
        aujourdHui: "2025-11-16",
        abonne: { nom: "SecretSiteB", prenom: "X", telephone: "699999999" },
        idFormule,
        montantEncaisse: 13000,
      },
    });

    expect(reponse.statusCode).toBe(201);
    const abonneCree = db.select().from(schema.abonne).where(eq(schema.abonne.nom, "SecretSiteB")).get();
    expect(abonneCree?.siteId).toBe(siteId);
    expect(abonneCree?.siteId).not.toBe(autreSite);
  });
});

describe("POST /api/v1/abonnements/:numeroAbonnement/reabonnements", () => {
  it("réabonne et renvoie 200", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const creation = await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: {
        siteId,
        userId,
        aujourdHui: "2025-11-16",
        abonne: { nom: "Nga Ndongo", prenom: "Valentin", telephone: "690000000" },
        idFormule,
        montantEncaisse: 13000,
      },
    });
    const { numeroAbonnement } = creation.json();

    const reponse = await app.inject({
      method: "POST",
      url: `/api/v1/abonnements/${numeroAbonnement}/reabonnements`,
      headers: authHeader(token),
      payload: { siteId, userId, aujourdHui: "2025-12-20", montantEncaisse: 13000 },
    });

    expect(reponse.statusCode).toBe(200);
    expect(reponse.json().statutFacture).toBe("VALIDEE");
  });

  // 3.2.2, 5.4.2, 7.2 : "ajuster ses options" au réabonnement
  it("3.2.2, 5.4.2, 7.2 : ajuste ses options au réabonnement, au tarif différencié pour la formule", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const creation = await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: {
        siteId,
        userId,
        aujourdHui: "2025-11-16",
        abonne: { nom: "Nga Ndongo", prenom: "Valentin", telephone: "690000000" },
        idFormule,
        montantEncaisse: 13000,
      },
    });
    const { numeroAbonnement } = creation.json();
    const option = db.insert(schema.optionComplement).values({ libelle: "French Plus", prix: 13000 }).returning().get();
    db.insert(schema.formuleOptionCompat).values({ idFormule, idOption: option.idOption, prixSurcharge: 6000 }).run();

    const reponse = await app.inject({
      method: "POST",
      url: `/api/v1/abonnements/${numeroAbonnement}/reabonnements`,
      headers: authHeader(token),
      payload: { siteId, userId, aujourdHui: "2025-12-20", idsOptions: [option.idOption], montantEncaisse: 19000 },
    });

    expect(reponse.statusCode).toBe(200);
    const facture = db.select().from(schema.facture).where(eq(schema.facture.idFacture, reponse.json().idFacture)).get();
    expect(facture?.montantTotal).toBe(19000); // 13000 (formule) + 6000 (tarif différencié)
  });

  it("renvoie 404 pour un numéro d'abonnement inconnu", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/abonnements/999999/reabonnements",
      headers: authHeader(token),
      payload: { siteId, userId, aujourdHui: "2025-12-20", montantEncaisse: 1000 },
    });

    expect(reponse.statusCode).toBe(404);
  });
});

describe("GET /api/v1/abonnes/:idAbonne/abonnements", () => {
  it("renvoie les abonnements de l'abonné, pour la détection recrutement vs réabonnement (9.2)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const creation = await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: {
        siteId,
        userId,
        aujourdHui: "2025-11-16",
        abonne: { nom: "Nga Ndongo", prenom: "Valentin", telephone: "690000000" },
        idFormule,
        montantEncaisse: 13000,
      },
    });
    const { numeroAbonnement } = creation.json();
    const abonnes = await app.inject({
      method: "GET",
      url: `/api/v1/abonnes?siteId=${siteId}&q=Ndongo`,
      headers: authHeader(token),
    });
    const idAbonne = abonnes.json()[0].idAbonne;

    const reponse = await app.inject({
      method: "GET",
      url: `/api/v1/abonnes/${idAbonne}/abonnements`,
      headers: authHeader(token),
    });

    expect(reponse.statusCode).toBe(200);
    expect(reponse.json()).toEqual([expect.objectContaining({ numeroAbonnement })]);
  });
});

describe("GET /api/v1/catalogue", () => {
  it("renvoie les familles avec leurs formules", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const reponse = await app.inject({ method: "GET", url: "/api/v1/catalogue", headers: authHeader(token) });

    expect(reponse.statusCode).toBe(200);
    const catalogue = reponse.json();
    expect(catalogue.some((f: { libelle: string }) => f.libelle === "DSTV")).toBe(true);
  });
});

describe("GET /api/v1/abonnes", () => {
  it("recherche unifiée par nom, cloisonnée par site", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: {
        siteId,
        userId,
        aujourdHui: "2025-11-16",
        abonne: { nom: "Nga Ndongo", prenom: "Valentin", telephone: "690000000" },
        idFormule,
        montantEncaisse: 13000,
      },
    });

    const reponse = await app.inject({
      method: "GET",
      url: `/api/v1/abonnes?siteId=${siteId}&q=Ndongo`,
      headers: authHeader(token),
    });

    expect(reponse.statusCode).toBe(200);
    const resultats = reponse.json();
    expect(resultats).toHaveLength(1);
    expect(resultats[0].nom).toBe("Nga Ndongo");
  });

  // 2.5.2 : le siteId transmis en paramètre n'est qu'une indication client —
  // c'est toujours celui de l'appelant (relu du jeton/de la base) qui fait foi
  it("ignore un siteId d'un autre site transmis en paramètre — recherche toujours cloisonnée sur son propre site", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    db.insert(schema.abonne).values({ siteId: autreSite, nom: "SecretSiteB", prenom: "X", telephone: "699999999" }).run();

    const reponse = await app.inject({ method: "GET", url: `/api/v1/abonnes?siteId=${autreSite}&q=SecretSiteB`, headers: authHeader(token) });

    expect(reponse.statusCode).toBe(200);
    expect(reponse.json()).toHaveLength(0);
  });

  // 2.5.1, 8.4 : un technicien SAV doit pouvoir rattacher un abonné existant
  // à un nouveau dossier (NouveauDossierDialog.tsx appelle cette recherche),
  // sans pour autant accéder à sa fiche financière (factures, paiements)
  it("un technicien SAV peut rechercher un abonné, mais pas consulter sa fiche 360°", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: { siteId, userId, aujourdHui: "2025-11-16", abonne: { nom: "Mballa", prenom: "Sylvie", telephone: "691111111" }, idFormule, montantEncaisse: 13000 },
    });
    const idAbonne = (await app.inject({ method: "GET", url: `/api/v1/abonnes?siteId=${siteId}&q=Mballa`, headers: authHeader(token) })).json()[0].idAbonne;

    creerUtilisateur(db, { siteId, nom: "Tech", prenom: "T", identifiant: "tech1", motDePasse: "motdepasse-secret", role: "TECHNICIEN_SAV" });
    const tokenTech = await connecter(app, "tech1");

    const recherche = await app.inject({ method: "GET", url: `/api/v1/abonnes?siteId=${siteId}&q=Mballa`, headers: authHeader(tokenTech) });
    expect(recherche.statusCode).toBe(200);
    expect(recherche.json()).toHaveLength(1);

    const fiche360 = await app.inject({ method: "GET", url: `/api/v1/abonnes/${idAbonne}/fiche-360`, headers: authHeader(tokenTech) });
    expect(fiche360.statusCode).toBe(403);
  });
});

describe("POST /api/v1/jobs/quotidien (4.3, 4.4, 6.2)", () => {
  it("réservé à l'administrateur : 403 pour un caissier", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const reponse = await app.inject({ method: "POST", url: "/api/v1/jobs/quotidien", headers: authHeader(token) });

    expect(reponse.statusCode).toBe(403);
  });

  it("exécute le job et renvoie le récapitulatif pour un administrateur", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, {
      siteId,
      nom: "Admin",
      prenom: "Démo",
      identifiant: "admin1",
      motDePasse: "motdepasse-secret",
      role: "ADMINISTRATEUR",
    });
    const token = await connecter(app, "admin1");

    const reponse = await app.inject({ method: "POST", url: "/api/v1/jobs/quotidien", headers: authHeader(token) });

    expect(reponse.statusCode).toBe(200);
    expect(reponse.json()).toEqual(
      expect.objectContaining({ abonnementsExpires: expect.any(Number), alertesCreees: expect.any(Number) })
    );
  });
});

describe("GET /api/v1/alertes-echeance", () => {
  it("renvoie la liste des alertes déclenchées pour le site", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const creation = await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: {
        siteId,
        userId,
        aujourdHui: "2025-10-01",
        abonne: { nom: "Nga Ndongo", prenom: "Valentin", telephone: "690000000" },
        idFormule,
        montantEncaisse: 13000,
      },
    });
    expect(creation.statusCode).toBe(201);

    await app.inject({ method: "POST", url: "/api/v1/jobs/quotidien", headers: authHeader(token) });

    const reponse = await app.inject({ method: "GET", url: `/api/v1/alertes-echeance?siteId=${siteId}`, headers: authHeader(token) });

    expect(reponse.statusCode).toBe(200);
    expect(Array.isArray(reponse.json())).toBe(true);
  });

  // 2.5.2 : cloisonnement — le siteId transmis en paramètre est ignoré, seul
  // celui de l'appelant fait foi (idem pour /abonnements-expires, même repository)
  it("ignore un siteId d'un autre site transmis en paramètre — n'expose pas ses alertes ni ses abonnements expirés", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const autreUserId = creerUtilisateur(db, { siteId: autreSite, nom: "B", prenom: "B", identifiant: "bsite", motDePasse: "motdepasse-secret", role: "CAISSIER" }).idUser;

    const dateFinProche = dateDouala();
    dateFinProche.setDate(dateFinProche.getDate() + 3);
    const abonneAutreSite = db.insert(schema.abonne).values({ siteId: autreSite, nom: "SecretSiteB", prenom: "X", telephone: "699999999" }).returning().get();
    db.insert(schema.abonnement)
      .values({
        idAbonne: abonneAutreSite.idAbonne,
        idFormule,
        siteId: autreSite,
        dateDebut: jourDouala(),
        dateFin: dateFinProche.toISOString().slice(0, 10),
        statut: "ACTIF",
        creePar: autreUserId,
      })
      .run();
    await app.inject({ method: "POST", url: "/api/v1/jobs/quotidien", headers: authHeader(token) });

    const alertes = await app.inject({ method: "GET", url: `/api/v1/alertes-echeance?siteId=${autreSite}`, headers: authHeader(token) });
    expect(alertes.statusCode).toBe(200);
    expect(alertes.json()).toHaveLength(0);

    const dateFinPassee = dateDouala();
    dateFinPassee.setDate(dateFinPassee.getDate() - 90);
    db.insert(schema.abonnement)
      .values({
        idAbonne: abonneAutreSite.idAbonne,
        idFormule,
        siteId: autreSite,
        dateDebut: "2020-01-01",
        dateFin: dateFinPassee.toISOString().slice(0, 10),
        statut: "EXPIRE",
        creePar: autreUserId,
      })
      .run();

    const expires = await app.inject({ method: "GET", url: `/api/v1/abonnements-expires?siteId=${autreSite}`, headers: authHeader(token) });
    expect(expires.statusCode).toBe(200);
    expect(expires.json()).toHaveLength(0);
  });

  // 8.6 : "Abonnements à échéance — Listes J-7/J-3/J-1... filtrable par famille et par site"
  it("8.6 : filtre par famille", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const familleCanal = db.insert(schema.familleAbonnement).values({ libelle: "CANAL+" }).returning().get();
    const formuleCanal = db.insert(schema.formule).values({ idFamille: familleCanal.idFamille, libelle: "ACCESS", prix: 5000, rang: 1 }).returning().get();

    const aujourdHui = dateDouala();
    const dateFin = new Date(aujourdHui);
    dateFin.setDate(dateFin.getDate() + 3);
    const abonneDstv = db.insert(schema.abonne).values({ siteId, nom: "Nga", prenom: "Paul", telephone: "690000000" }).returning().get();
    db.insert(schema.abonnement)
      .values({ idAbonne: abonneDstv.idAbonne, idFormule, siteId, dateDebut: aujourdHui.toISOString().slice(0, 10), dateFin: dateFin.toISOString().slice(0, 10), statut: "ACTIF", creePar: userId })
      .run();
    const abonneCanal = db.insert(schema.abonne).values({ siteId, nom: "Ekwalla", prenom: "Sarah", telephone: "690000001" }).returning().get();
    db.insert(schema.abonnement)
      .values({
        idAbonne: abonneCanal.idAbonne,
        idFormule: formuleCanal.idFormule,
        siteId,
        dateDebut: aujourdHui.toISOString().slice(0, 10),
        dateFin: dateFin.toISOString().slice(0, 10),
        statut: "ACTIF",
        creePar: userId,
      })
      .run();

    const reponse = await app.inject({
      method: "GET",
      url: `/api/v1/alertes-echeance?siteId=${siteId}&idFamille=${familleCanal.idFamille}`,
      headers: authHeader(token),
    });

    expect(reponse.statusCode).toBe(200);
    expect(reponse.json()).toHaveLength(1);
    expect(reponse.json()[0].abonne.nom).toBe("Ekwalla");
  });
});

describe("GET /api/v1/abonnements-expires (4.4, 8.8)", () => {
  it("liste un abonnement EXPIRE dans la fenêtre de rétention, avec le nombre de jours écoulés", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const abonne = db.insert(schema.abonne).values({ siteId, nom: "Nga", prenom: "Paul", telephone: "690000000" }).returning().get();
    const dateFin = dateDouala();
    dateFin.setDate(dateFin.getDate() - 10);
    db.insert(schema.abonnement)
      .values({
        idAbonne: abonne.idAbonne,
        idFormule,
        siteId,
        dateDebut: "2025-01-01",
        dateFin: dateFin.toISOString().slice(0, 10),
        statut: "EXPIRE",
        creePar: userId,
      })
      .run();

    const reponse = await app.inject({ method: "GET", url: `/api/v1/abonnements-expires?siteId=${siteId}`, headers: authHeader(token) });

    expect(reponse.statusCode).toBe(200);
    expect(reponse.json()).toHaveLength(1);
    expect(reponse.json()[0].joursDepuisExpiration).toBe(10);
  });

  it("8.8 : un administrateur réduit la durée de rétention, un abonnement expiré trop ancien disparaît de la liste", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");

    const abonne = db.insert(schema.abonne).values({ siteId, nom: "Nga", prenom: "Paul", telephone: "690000000" }).returning().get();
    const dateFin = dateDouala();
    dateFin.setDate(dateFin.getDate() - 10);
    db.insert(schema.abonnement)
      .values({
        idAbonne: abonne.idAbonne,
        idFormule,
        siteId,
        dateDebut: "2025-01-01",
        dateFin: dateFin.toISOString().slice(0, 10),
        statut: "EXPIRE",
        creePar: userId,
      })
      .run();

    const modification = await app.inject({
      method: "PATCH",
      url: "/api/v1/entreprise",
      headers: authHeader(tokenAdmin),
      payload: { dureeRetentionExpiresJours: 5 },
    });
    expect(modification.statusCode).toBe(200);
    expect(modification.json().dureeRetentionExpiresJours).toBe(5);

    const reponse = await app.inject({ method: "GET", url: `/api/v1/abonnements-expires?siteId=${siteId}`, headers: authHeader(tokenAdmin) });
    expect(reponse.statusCode).toBe(200);
    expect(reponse.json()).toHaveLength(0);
  });

  // 2.5.1 : "Comptable (lecture financière)" — consulte le même tableau de
  // bord (pilotage) que Gérant/Administrateur, échéances comprises
  it("2.5.1 : un comptable consulte les échéances et les abonnements expirés du tableau de bord", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Comptable", prenom: "C", identifiant: "compta1", motDePasse: "motdepasse-secret", role: "COMPTABLE" });
    const tokenComptable = await connecter(app, "compta1");

    const echeances = await app.inject({ method: "GET", url: `/api/v1/alertes-echeance?siteId=${siteId}`, headers: authHeader(tokenComptable) });
    expect(echeances.statusCode).toBe(200);

    const expires = await app.inject({ method: "GET", url: `/api/v1/abonnements-expires?siteId=${siteId}`, headers: authHeader(tokenComptable) });
    expect(expires.statusCode).toBe(200);
  });
});

describe("POST /api/v1/abonnements/:numeroAbonnement/echange-materiel (7.3)", () => {
  it("échange le matériel et renvoie 201", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const creation = await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: {
        siteId,
        userId,
        aujourdHui: "2025-11-16",
        abonne: { nom: "Nga Ndongo", prenom: "Valentin", telephone: "690000000" },
        idFormule,
        montantEncaisse: 13000,
      },
    });
    const { numeroAbonnement } = creation.json();
    const produit = db.insert(schema.produit).values({ siteId, type: "BIEN", libelle: "Décodeur", prixVente: 15000 }).returning().get();

    const reponse = await app.inject({
      method: "POST",
      url: `/api/v1/abonnements/${numeroAbonnement}/echange-materiel`,
      headers: authHeader(token),
      payload: { siteId, userId, idProduit: produit.idProduit, typeMateriel: "DECODEUR", sousGarantie: true, motif: "panne", montantEncaisse: 0 },
    });

    expect(reponse.statusCode).toBe(201);
    expect(reponse.json()).toEqual(expect.objectContaining({ montantFacture: 0, statutFacture: "VALIDEE" }));
  });

  it("renvoie 404 pour un numéro d'abonnement inconnu", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const produit = db.insert(schema.produit).values({ siteId, type: "BIEN", libelle: "Décodeur", prixVente: 15000 }).returning().get();

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/abonnements/999999/echange-materiel",
      headers: authHeader(token),
      payload: { siteId, userId, idProduit: produit.idProduit, typeMateriel: "DECODEUR", sousGarantie: true, motif: "panne", montantEncaisse: 0 },
    });

    expect(reponse.statusCode).toBe(404);
  });
});

describe("Module SAV (5.10, 8.4)", () => {
  it("cycle complet : ouverture, pièce, réparation, mise à disposition, restitution", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const ouverture = await app.inject({
      method: "POST",
      url: "/api/v1/sav/dossiers",
      headers: authHeader(token),
      payload: { siteId, descriptionPanne: "Ne s'allume plus", sousGarantie: false, userId },
    });
    expect(ouverture.statusCode).toBe(201);
    const { idDossierSav } = ouverture.json();

    const produit = db.insert(schema.produit).values({ siteId, type: "BIEN", libelle: "Alimentation", prixVente: 3000, quantiteStock: 5 }).returning().get();

    const piece = await app.inject({
      method: "POST",
      url: `/api/v1/sav/dossiers/${idDossierSav}/pieces`,
      headers: authHeader(token),
      payload: { idProduit: produit.idProduit, quantite: 1, userId },
    });
    expect(piece.statusCode).toBe(201);

    await app.inject({
      method: "POST",
      url: `/api/v1/sav/dossiers/${idDossierSav}/statut`,
      headers: authHeader(token),
      payload: { nouveauStatut: "DIAGNOSTIC", userId },
    });
    await app.inject({
      method: "POST",
      url: `/api/v1/sav/dossiers/${idDossierSav}/statut`,
      headers: authHeader(token),
      payload: { nouveauStatut: "REPARATION", userId },
    });
    const pret = await app.inject({
      method: "POST",
      url: `/api/v1/sav/dossiers/${idDossierSav}/statut`,
      headers: authHeader(token),
      payload: { nouveauStatut: "PRET", montantMainOeuvre: 1000, userId },
    });
    expect(pret.statusCode).toBe(200);
    expect(pret.json()).toEqual(expect.objectContaining({ montantFacture: 4000, statutFacture: "BROUILLON" }));

    const livre = await app.inject({
      method: "POST",
      url: `/api/v1/sav/dossiers/${idDossierSav}/statut`,
      headers: authHeader(token),
      payload: { nouveauStatut: "LIVRE", montantEncaisse: 4000, userId },
    });
    expect(livre.statusCode).toBe(200);
    expect(livre.json().statutFacture).toBe("VALIDEE");

    const detail = await app.inject({ method: "GET", url: `/api/v1/sav/dossiers/${idDossierSav}`, headers: authHeader(token) });
    expect(detail.statusCode).toBe(200);
    const corps = detail.json();
    expect(corps.statut).toBe("LIVRE");
    expect(corps.pieces).toHaveLength(1);
    expect(corps.historique.length).toBeGreaterThanOrEqual(5);
    expect(corps.facture).toEqual(expect.objectContaining({ statut: "VALIDEE", montantTotal: 4000 }));
  });

  // 6.4 point 5, 9.4 : un encaissement partiel au passage en LIVRE valide la
  // facture (geste standard) mais laisse un solde dû — le détail du dossier
  // doit exposer les paiements déjà reçus pour que le solde restant soit
  // calculable, sans quoi il est impossible de savoir combien reste à percevoir.
  it("expose les paiements reçus sur le dossier, pour calculer le solde restant après un encaissement partiel", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const ouverture = await app.inject({
      method: "POST",
      url: "/api/v1/sav/dossiers",
      headers: authHeader(token),
      payload: { siteId, clientNom: "Cliente ponctuelle", clientTelephone: "677000000", descriptionPanne: "Panne", sousGarantie: false, userId },
    });
    const { idDossierSav } = ouverture.json();

    await app.inject({
      method: "POST",
      url: `/api/v1/sav/dossiers/${idDossierSav}/statut`,
      headers: authHeader(token),
      payload: { nouveauStatut: "DIAGNOSTIC", userId },
    });
    await app.inject({
      method: "POST",
      url: `/api/v1/sav/dossiers/${idDossierSav}/statut`,
      headers: authHeader(token),
      payload: { nouveauStatut: "REPARATION", userId },
    });
    await app.inject({
      method: "POST",
      url: `/api/v1/sav/dossiers/${idDossierSav}/statut`,
      headers: authHeader(token),
      payload: { nouveauStatut: "PRET", montantMainOeuvre: 4000, userId },
    });

    const livre = await app.inject({
      method: "POST",
      url: `/api/v1/sav/dossiers/${idDossierSav}/statut`,
      headers: authHeader(token),
      payload: { nouveauStatut: "LIVRE", montantEncaisse: 1500, userId },
    });
    expect(livre.statusCode).toBe(200);
    const idFacture = livre.json().idFacture as number;

    const detail = await app.inject({ method: "GET", url: `/api/v1/sav/dossiers/${idDossierSav}`, headers: authHeader(token) });
    const corps = detail.json();
    expect(corps.paiements).toHaveLength(1);
    expect(corps.paiements[0]).toEqual(expect.objectContaining({ idFacture, montant: 1500 }));

    // le solde restant dû (4000 - 1500 = 2500) doit rester encaissable via le
    // même geste d'encaissement complémentaire que pour une facture abonné (9.4)
    const complement = await app.inject({
      method: "POST",
      url: `/api/v1/factures/${idFacture}/paiements`,
      headers: authHeader(token),
      payload: { userId, montant: 2500 },
    });
    expect(complement.statusCode).toBe(201);
    expect(complement.json().soldeRestant).toBe(0);
  });

  it("rejette un rôle non habilité (Comptable)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "C", prenom: "D", identifiant: "compta1", motDePasse: "motdepasse-secret", role: "COMPTABLE" });
    const token = await connecter(app, "compta1");

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/sav/dossiers",
      headers: authHeader(token),
      payload: { siteId, descriptionPanne: "Panne", sousGarantie: false, userId },
    });

    expect(reponse.statusCode).toBe(403);
  });

  // 5.10, 8.4 : "rattachement... à un client ponctuel non-abonné" + "notification
  // au client lorsque l'appareil passe au statut « Prêt »" — s'applique aussi
  // à ce client ponctuel, dès lors qu'un téléphone a été saisi à l'ouverture.
  it("5.10, 8.4 : ouvre un dossier pour un client ponctuel et le notifie au passage en Prêt", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const ouverture = await app.inject({
      method: "POST",
      url: "/api/v1/sav/dossiers",
      headers: authHeader(token),
      payload: { siteId, descriptionPanne: "Téléviseur en panne", sousGarantie: false, userId, clientNom: "Mendo Luc", clientTelephone: "677889900" },
    });
    expect(ouverture.statusCode).toBe(201);
    const { idDossierSav } = ouverture.json();
    expect(ouverture.json().clientNom).toBe("Mendo Luc");

    await app.inject({ method: "POST", url: `/api/v1/sav/dossiers/${idDossierSav}/statut`, headers: authHeader(token), payload: { nouveauStatut: "DIAGNOSTIC", userId } });
    await app.inject({ method: "POST", url: `/api/v1/sav/dossiers/${idDossierSav}/statut`, headers: authHeader(token), payload: { nouveauStatut: "REPARATION", userId } });
    const pret = await app.inject({ method: "POST", url: `/api/v1/sav/dossiers/${idDossierSav}/statut`, headers: authHeader(token), payload: { nouveauStatut: "PRET", userId } });
    expect(pret.statusCode).toBe(200);

    const notifications = db.select().from(schema.notification).where(eq(schema.notification.idDossierSav, idDossierSav)).all();
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({ idAbonne: null, canal: "SMS", evenement: "SAV_PRET", destinataire: "677889900" });
  });

  // 5.10 : "photos optionnelles" du dossier SAV
  it("5.10 : téléverse une photo jointe au dossier SAV, puis la retrouve dans le détail et via son URL directe", async () => {
    const dossierTemp = mkdtempSync(join(tmpdir(), "mboapilot-test-sav-photos-app-"));
    try {
      const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST, dossierPhotosSav: dossierTemp });
      const token = await connecter(app);

      const ouverture = await app.inject({
        method: "POST",
        url: "/api/v1/sav/dossiers",
        headers: authHeader(token),
        payload: { siteId, descriptionPanne: "Écran fissuré", sousGarantie: false, userId },
      });
      const { idDossierSav } = ouverture.json();

      const frontiere = "----mboapilot-test-boundary";
      const corpsMultipart = Buffer.concat([
        Buffer.from(`--${frontiere}\r\nContent-Disposition: form-data; name="file"; filename="avant.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`),
        JPEG_FACTICE,
        Buffer.from(`\r\n--${frontiere}--\r\n`),
      ]);

      const upload = await app.inject({
        method: "POST",
        url: `/api/v1/sav/dossiers/${idDossierSav}/photos`,
        headers: { ...authHeader(token), "content-type": `multipart/form-data; boundary=${frontiere}` },
        payload: corpsMultipart,
      });
      expect(upload.statusCode).toBe(201);
      const { idPhoto } = upload.json();

      const detail = await app.inject({ method: "GET", url: `/api/v1/sav/dossiers/${idDossierSav}`, headers: authHeader(token) });
      expect(detail.json().photos).toHaveLength(1);
      expect(detail.json().photos[0].nomFichierOriginal).toBe("avant.jpg");

      const fichier = await app.inject({ method: "GET", url: `/api/v1/sav/photos/${idPhoto}`, headers: authHeader(token) });
      expect(fichier.statusCode).toBe(200);
      expect(fichier.headers["content-type"]).toBe("image/jpeg");
      expect(fichier.rawPayload.equals(JPEG_FACTICE)).toBe(true);
    } finally {
      rmSync(dossierTemp, { recursive: true, force: true });
    }
  });

  // 5.10 : constaté en test grandeur nature — la limite par défaut du
  // multipart (≈ 1 Mo) refusait toute photo de téléphone (2 à 6 Mo, sans
  // réduction côté interface) avec un message technique anglais brut.
  async function televerserImage(app: ReturnType<typeof buildApp>, token: string, idDossierSav: number, tailleOctets: number) {
    const frontiere = "----mboapilot-test-boundary";
    const corps = Buffer.concat([
      Buffer.from(`--${frontiere}\r\nContent-Disposition: form-data; name="file"; filename="photo.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`),
      Buffer.concat([JPEG_FACTICE, Buffer.alloc(tailleOctets, 1)]),
      Buffer.from(`\r\n--${frontiere}--\r\n`),
    ]);
    return app.inject({
      method: "POST",
      url: `/api/v1/sav/dossiers/${idDossierSav}/photos`,
      headers: { ...authHeader(token), "content-type": `multipart/form-data; boundary=${frontiere}` },
      payload: corps,
    });
  }

  it("5.10 : accepte une photo de téléphone de 5 Mo", async () => {
    const dossierTemp = mkdtempSync(join(tmpdir(), "mboapilot-test-sav-photos-app-"));
    try {
      const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST, dossierPhotosSav: dossierTemp });
      const token = await connecter(app);
      const { idDossierSav } = (
        await app.inject({ method: "POST", url: "/api/v1/sav/dossiers", headers: authHeader(token), payload: { siteId, descriptionPanne: "Écran fissuré", sousGarantie: false, userId } })
      ).json();

      const upload = await televerserImage(app, token, idDossierSav, 5 * 1024 * 1024);

      expect(upload.statusCode).toBe(201);
    } finally {
      rmSync(dossierTemp, { recursive: true, force: true });
    }
  });

  it("5.10 : refuse une photo de plus de 10 Mo avec un message clair en français (413)", async () => {
    const dossierTemp = mkdtempSync(join(tmpdir(), "mboapilot-test-sav-photos-app-"));
    try {
      const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST, dossierPhotosSav: dossierTemp });
      const token = await connecter(app);
      const { idDossierSav } = (
        await app.inject({ method: "POST", url: "/api/v1/sav/dossiers", headers: authHeader(token), payload: { siteId, descriptionPanne: "Écran fissuré", sousGarantie: false, userId } })
      ).json();

      const upload = await televerserImage(app, token, idDossierSav, 11 * 1024 * 1024);

      expect(upload.statusCode).toBe(413);
      expect(upload.json().erreur).toMatch(/10 Mo/);
    } finally {
      rmSync(dossierTemp, { recursive: true, force: true });
    }
  });

  it("5.10 : une photo pour un dossier inexistant est refusée (404) sans laisser de fichier orphelin sur le disque", async () => {
    const dossierTemp = mkdtempSync(join(tmpdir(), "mboapilot-test-sav-photos-app-"));
    try {
      const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST, dossierPhotosSav: dossierTemp });
      const token = await connecter(app);

      const upload = await televerserImage(app, token, 999999, 1024);

      expect(upload.statusCode).toBe(404);
      expect(readdirSync(dossierTemp)).toHaveLength(0);
    } finally {
      rmSync(dossierTemp, { recursive: true, force: true });
    }
  });

  // 2.5.2 : cloisonnement multi-site — un caissier d'un autre site ne doit
  // jamais consulter ni agir sur un dossier SAV qui ne lui appartient pas,
  // que ce soit par la liste (siteId ignoré) ou en devinant directement l'ID.
  it("un caissier ne peut ni lister, ni consulter, ni modifier un dossier SAV d'un autre site (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const dossier = db
      .insert(schema.savDossier)
      .values({ siteId: autreSite, clientNom: "SecretSiteB", clientTelephone: "699999999", descriptionPanne: "Panne", sousGarantie: 0 })
      .returning()
      .get();
    const photo = db
      .insert(schema.savPhoto)
      .values({ idDossierSav: dossier.idDossierSav, nomFichier: "x.jpg", nomFichierOriginal: "x.jpg", typeMime: "image/jpeg" })
      .returning()
      .get();

    const liste = await app.inject({ method: "GET", url: `/api/v1/sav/dossiers?siteId=${autreSite}`, headers: authHeader(token) });
    expect(liste.statusCode).toBe(200);
    expect(liste.json()).toHaveLength(0);

    const detail = await app.inject({ method: "GET", url: `/api/v1/sav/dossiers/${dossier.idDossierSav}`, headers: authHeader(token) });
    expect(detail.statusCode).toBe(403);

    const pieces = await app.inject({
      method: "POST",
      url: `/api/v1/sav/dossiers/${dossier.idDossierSav}/pieces`,
      headers: authHeader(token),
      payload: { idProduit: 1, quantite: 1, userId },
    });
    expect(pieces.statusCode).toBe(403);

    const statut = await app.inject({
      method: "POST",
      url: `/api/v1/sav/dossiers/${dossier.idDossierSav}/statut`,
      headers: authHeader(token),
      payload: { nouveauStatut: "DIAGNOSTIC", userId },
    });
    expect(statut.statusCode).toBe(403);

    const photoFichier = await app.inject({ method: "GET", url: `/api/v1/sav/photos/${photo.idPhoto}`, headers: authHeader(token) });
    expect(photoFichier.statusCode).toBe(403);
  });
});

// 2.5.2 : l'ouverture d'un dossier SAV prenait le siteId et l'idAbonne du corps
// de la requête sans contrôle : un caissier pouvait ouvrir un dossier sur un
// autre site, ou le rattacher à un abonné d'un autre site.
describe("Module SAV — ouverture de dossier et cloisonnement multi-site (2.5.2)", () => {
  it("ignore un siteId d'un autre site transmis dans le corps — le dossier s'ouvre toujours sur le site de l'appelant", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;

    const ouverture = await app.inject({
      method: "POST",
      url: "/api/v1/sav/dossiers",
      headers: authHeader(token),
      payload: { siteId: autreSite, descriptionPanne: "Écran fissuré", sousGarantie: false, userId },
    });

    expect(ouverture.statusCode).toBe(201);
    expect(ouverture.json().siteId).toBe(siteId);
  });

  it("refuse de rattacher un dossier à un abonné d'un autre site (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const abonne = db.insert(schema.abonne).values({ siteId: autreSite, nom: "SecretSiteB", prenom: "Client", telephone: "699999999" }).returning().get();

    const ouverture = await app.inject({
      method: "POST",
      url: "/api/v1/sav/dossiers",
      headers: authHeader(token),
      payload: { siteId, idAbonne: abonne.idAbonne, descriptionPanne: "Écran fissuré", sousGarantie: false, userId },
    });

    expect(ouverture.statusCode).toBe(403);
    expect(db.select().from(schema.savDossier).all()).toHaveLength(0);
  });
});

// 2.5.2 : cloisonnement multi-site — constaté en test grandeur nature : un
// caissier de la Boutique Akwa renouvelait et faisait migrer un abonnement du
// Site principal (200), les factures étant comptabilisées sur son propre site, et
// listait les abonnements d'un abonné d'un autre site.
describe("Abonnements — cloisonnement multi-site (2.5.2)", () => {
  it("un caissier ne peut ni lister, ni recruter sur, ni renouveler, ni migrer, ni échanger le matériel d'un abonnement d'un autre site (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const abonne = db.insert(schema.abonne).values({ siteId: autreSite, nom: "SecretSiteB", prenom: "Client", telephone: "699999999" }).returning().get();
    const abonnement = db
      .insert(schema.abonnement)
      .values({ idAbonne: abonne.idAbonne, idFormule, siteId: autreSite, dateDebut: "2026-01-01", dateFin: "2026-01-30", creePar: userId })
      .returning()
      .get();
    const avant = db.select().from(schema.abonnement).where(eq(schema.abonnement.numeroAbonnement, abonnement.numeroAbonnement)).get();
    const facturesAvant = db.select().from(schema.facture).all().length;

    const liste = await app.inject({ method: "GET", url: `/api/v1/abonnes/${abonne.idAbonne}/abonnements`, headers: authHeader(token) });
    expect(liste.statusCode).toBe(403);

    const recrutement = await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: { userId, aujourdHui: "2026-10-01", abonne: { idAbonne: abonne.idAbonne }, idFormule, montantEncaisse: 13000 },
    });
    expect(recrutement.statusCode).toBe(403);

    const reabonnement = await app.inject({
      method: "POST",
      url: `/api/v1/abonnements/${abonnement.numeroAbonnement}/reabonnements`,
      headers: authHeader(token),
      payload: { userId, aujourdHui: "2026-10-01", montantEncaisse: 13000 },
    });
    expect(reabonnement.statusCode).toBe(403);

    const migration = await app.inject({
      method: "POST",
      url: `/api/v1/abonnements/${abonnement.numeroAbonnement}/changement-formule`,
      headers: authHeader(token),
      payload: { userId, aujourdHui: "2026-10-01", idNouvelleFormule: idFormule, montantEncaisse: 0 },
    });
    expect(migration.statusCode).toBe(403);

    const echange = await app.inject({
      method: "POST",
      url: `/api/v1/abonnements/${abonnement.numeroAbonnement}/echange-materiel`,
      headers: authHeader(token),
      payload: { userId, idProduit: 1, typeMateriel: "DECODEUR", sousGarantie: false, motif: "panne", montantEncaisse: 0 },
    });
    expect(echange.statusCode).toBe(403);

    expect(db.select().from(schema.abonnement).where(eq(schema.abonnement.numeroAbonnement, abonnement.numeroAbonnement)).get()).toEqual(avant);
    expect(db.select().from(schema.facture).all()).toHaveLength(facturesAvant);
  });

  it("un abonnement inconnu reste signalé en 404, pas en 403", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const reabonnement = await app.inject({
      method: "POST",
      url: "/api/v1/abonnements/999999/reabonnements",
      headers: authHeader(token),
      payload: { userId, aujourdHui: "2026-10-01", montantEncaisse: 0 },
    });

    expect(reabonnement.statusCode).toBe(404);
  });
});

// 2.5.1 : « Apporteur d'affaires (lecture restreinte à ses propres abonnés
// référés) » — constaté en test grandeur nature avec une matrice rôle × route :
// les routes protégées par la seule authentification (produits, stock, catalogue)
// restaient lisibles par ce partenaire externe (niveaux de stock, mouvements avec
// auteur et motif, rotation lente), alors que l'interface le dit « bloqué côté serveur ».
describe("Lecture restreinte du rôle APPORTEUR (2.5.1)", () => {
  const ROUTES_INTERNES = [
    "/api/v1/produits",
    "/api/v1/produits/1/historique-prix",
    "/api/v1/produits/1/mouvements",
    "/api/v1/stock/alertes",
    "/api/v1/stock/rotation-lente",
    "/api/v1/catalogue",
    "/api/v1/catalogue/familles",
    "/api/v1/catalogue/options",
    "/api/v1/catalogue/kits/1/composants",
  ];

  it("un apporteur ne peut lire ni produits, ni stock, ni catalogue (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "A", prenom: "P", identifiant: "apporteur1", motDePasse: "motdepasse-secret", role: "APPORTEUR" });
    const token = await connecter(app, "apporteur1");

    for (const url of ROUTES_INTERNES) {
      const reponse = await app.inject({ method: "GET", url, headers: authHeader(token) });
      expect(reponse.statusCode, url).toBe(403);
    }
  });

  it("un technicien SAV garde la lecture des produits, du stock et du catalogue", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "T", prenom: "S", identifiant: "tech1", motDePasse: "motdepasse-secret", role: "TECHNICIEN_SAV" });
    const token = await connecter(app, "tech1");

    for (const url of ["/api/v1/produits", "/api/v1/stock/alertes", "/api/v1/stock/rotation-lente", "/api/v1/catalogue", "/api/v1/catalogue/familles", "/api/v1/catalogue/options"]) {
      const reponse = await app.inject({ method: "GET", url, headers: authHeader(token) });
      expect(reponse.statusCode, url).toBe(200);
    }
  });
});

describe("Module apporteur d'affaires (6.3)", () => {
  it("un administrateur crée un apporteur, un caissier peut le lister (choix au recrutement)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");

    const creation = await app.inject({
      method: "POST",
      url: "/api/v1/apporteurs",
      headers: authHeader(tokenAdmin),
      payload: { nom: "Jean Apporteur", tauxCommissionDefaut: 500 },
    });
    expect(creation.statusCode).toBe(201);

    const tokenCaissier = await connecter(app);
    const liste = await app.inject({ method: "GET", url: "/api/v1/apporteurs", headers: authHeader(tokenCaissier) });
    expect(liste.statusCode).toBe(200);
    expect(liste.json()).toHaveLength(1);
  });

  it("un caissier ne peut pas créer d'apporteur (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/apporteurs",
      headers: authHeader(token),
      payload: { nom: "Jean Apporteur" },
    });

    expect(reponse.statusCode).toBe(403);
  });

  it("6.3 : un administrateur enregistre un règlement de commission, reflété sur la fiche apporteur", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");

    const apporteur = (
      await app.inject({ method: "POST", url: "/api/v1/apporteurs", headers: authHeader(tokenAdmin), payload: { nom: "Jean Apporteur", tauxCommissionDefaut: 500 } })
    ).json();

    const famille = db.insert(schema.familleAbonnement).values({ libelle: "CANAL+" }).returning().get();
    const evasion = db.insert(schema.formule).values({ idFamille: famille.idFamille, libelle: "EVASION", prix: 10500, rang: 2 }).returning().get();
    // 6.2 : "lorsqu'un kit CANAL+ est vendu" — condition du suivi de commission
    const kit = db.insert(schema.kit).values({ idFamille: famille.idFamille, libelle: "KIT", reglePrix: "PRIX_FIXE", prixFixe: 20500 }).returning().get();
    const recrutement = await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(tokenAdmin),
      payload: {
        siteId,
        userId,
        aujourdHui: "2025-11-16",
        abonne: { nom: "Nga", prenom: "Paul", telephone: "690000000" },
        idFormule: evasion.idFormule,
        idKit: kit.idKit,
        montantEncaisse: 20500, // prix fixe du kit, formule 10500 comprise (matériel 10000)
        apporteurId: apporteur.idApporteur,
      },
    });
    expect(recrutement.statusCode).toBe(201);
    // simule le passage à CONFIRMEE par le job quotidien (6.2), une fois la période probatoire écoulée
    db.update(schema.suiviCommissionCanalplus)
      .set({ statut: "CONFIRMEE" })
      .where(eq(schema.suiviCommissionCanalplus.numeroAbonnement, recrutement.json().numeroAbonnement))
      .run();

    const reglement = await app.inject({
      method: "POST",
      url: `/api/v1/apporteurs/${apporteur.idApporteur}/reglements`,
      headers: authHeader(tokenAdmin),
      payload: { montant: 3000, modePaiement: "CASH", utilisateurId: userId },
    });
    expect(reglement.statusCode).toBe(201);

    const fiche = await app.inject({ method: "GET", url: `/api/v1/apporteurs/${apporteur.idApporteur}/fiche`, headers: authHeader(tokenAdmin) });
    expect(fiche.json().montantCommissionConfirmee).toBe(10250); // 50 % de 20500
    expect(fiche.json().montantCommissionRegle).toBe(3000);
    expect(fiche.json().soldeCommissionDu).toBe(7250);
    expect(fiche.json().reglements).toHaveLength(1);
  });

  it("un caissier ne peut pas enregistrer de règlement de commission (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");
    const tokenCaissier = await connecter(app);
    const apporteur = (
      await app.inject({ method: "POST", url: "/api/v1/apporteurs", headers: authHeader(tokenAdmin), payload: { nom: "Jean Apporteur" } })
    ).json();

    const reponse = await app.inject({
      method: "POST",
      url: `/api/v1/apporteurs/${apporteur.idApporteur}/reglements`,
      headers: authHeader(tokenCaissier),
      payload: { montant: 1000, modePaiement: "CASH", utilisateurId: userId },
    });

    expect(reponse.statusCode).toBe(403);
  });

  it("un apporteur consulte sa propre fiche mais pas celle d'un autre apporteur", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");

    const apporteurA = (
      await app.inject({ method: "POST", url: "/api/v1/apporteurs", headers: authHeader(tokenAdmin), payload: { nom: "Apporteur A" } })
    ).json();
    const apporteurB = (
      await app.inject({ method: "POST", url: "/api/v1/apporteurs", headers: authHeader(tokenAdmin), payload: { nom: "Apporteur B" } })
    ).json();

    creerUtilisateur(db, {
      siteId,
      nom: "Compte",
      prenom: "ApporteurA",
      identifiant: "apporteurA",
      motDePasse: "motdepasse-secret",
      role: "APPORTEUR",
      idApporteur: apporteurA.idApporteur,
    });
    const tokenApporteurA = await connecter(app, "apporteurA");

    const propreFiche = await app.inject({
      method: "GET",
      url: `/api/v1/apporteurs/${apporteurA.idApporteur}/fiche`,
      headers: authHeader(tokenApporteurA),
    });
    expect(propreFiche.statusCode).toBe(200);

    const ficheAutrui = await app.inject({
      method: "GET",
      url: `/api/v1/apporteurs/${apporteurB.idApporteur}/fiche`,
      headers: authHeader(tokenApporteurA),
    });
    expect(ficheAutrui.statusCode).toBe(403);
  });

  // 2.5.1 : "Apporteur d'affaires (lecture restreinte à ses propres abonnés
  // référés)" — déjà appliqué à /fiche, mais pas au listing complet
  it("2.5.1 : un apporteur ne voit que sa propre fiche dans le listing, jamais les autres apporteurs", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");

    const apporteurA = (
      await app.inject({ method: "POST", url: "/api/v1/apporteurs", headers: authHeader(tokenAdmin), payload: { nom: "Apporteur A", tauxCommissionDefaut: 500 } })
    ).json();
    await app.inject({ method: "POST", url: "/api/v1/apporteurs", headers: authHeader(tokenAdmin), payload: { nom: "Apporteur B" } });

    creerUtilisateur(db, {
      siteId,
      nom: "Compte",
      prenom: "ApporteurA",
      identifiant: "apporteurA",
      motDePasse: "motdepasse-secret",
      role: "APPORTEUR",
      idApporteur: apporteurA.idApporteur,
    });
    const tokenApporteurA = await connecter(app, "apporteurA");

    const liste = await app.inject({ method: "GET", url: "/api/v1/apporteurs", headers: authHeader(tokenApporteurA) });

    expect(liste.statusCode).toBe(200);
    expect(liste.json()).toHaveLength(1);
    expect(liste.json()[0].idApporteur).toBe(apporteurA.idApporteur);
  });

  it("un recrutement CANAL+ calcule automatiquement la commission à partir du taux vendeur par défaut (6.2, 8.8)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");
    const famille = db.insert(schema.familleAbonnement).values({ libelle: "CANAL+" }).returning().get();
    const evasion = db.insert(schema.formule).values({ idFamille: famille.idFamille, libelle: "EVASION", prix: 10500, rang: 2 }).returning().get();
    // 6.2 : "lorsqu'un kit CANAL+ est vendu" — condition du suivi de commission
    const kit = db.insert(schema.kit).values({ idFamille: famille.idFamille, libelle: "KIT", reglePrix: "PRIX_FIXE", prixFixe: 20500 }).returning().get();

    await app.inject({
      method: "PATCH",
      url: "/api/v1/entreprise",
      headers: authHeader(tokenAdmin),
      payload: { tauxCommissionVendeurDefaut: 100 }, // 10 %
    });

    const recrutement = await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(tokenAdmin),
      payload: {
        siteId,
        userId,
        aujourdHui: "2025-11-16",
        abonne: { nom: "Nga", prenom: "Paul", telephone: "690000000" },
        idFormule: evasion.idFormule,
        idKit: kit.idKit,
        montantEncaisse: 20500, // prix fixe du kit, formule 10500 comprise (matériel 10000)
      },
    });
    expect(recrutement.statusCode).toBe(201);

    const abonnes = await app.inject({ method: "GET", url: `/api/v1/abonnes?siteId=${siteId}&q=690000000`, headers: authHeader(tokenAdmin) });
    const idAbonne = abonnes.json()[0].idAbonne;

    const fiche = await app.inject({ method: "GET", url: `/api/v1/abonnes/${idAbonne}/fiche-360`, headers: authHeader(tokenAdmin) });
    expect(fiche.json().commissionsCanalplus).toHaveLength(1);
    expect(fiche.json().commissionsCanalplus[0].montantCommission).toBe(2050); // 10 % de 20500
  });
});

describe("Module suivi de stock (5.2)", () => {
  async function creerProduitSuivi(db: Db, siteId: number, seuilAlerte: number) {
    return db
      .insert(schema.produit)
      .values({ siteId, type: "BIEN", libelle: "Décodeur", prixVente: 15000, coutRevient: 1000, suiviStock: 1, quantiteStock: 10, seuilAlerte })
      .returning()
      .get().idProduit;
  }

  it("un administrateur réceptionne un achat, un caissier peut consulter l'historique et les alertes", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");
    const idProduit = await creerProduitSuivi(db, siteId, 5);

    const achat = await app.inject({
      method: "POST",
      url: "/api/v1/stock/achats",
      headers: authHeader(tokenAdmin),
      payload: { idProduit, siteId, quantite: 10, coutUnitaire: 2000, userId },
    });
    expect(achat.statusCode).toBe(201);
    expect(achat.json().quantiteStock).toBe(20);

    const tokenCaissier = await connecter(app);
    const mouvements = await app.inject({
      method: "GET",
      url: `/api/v1/produits/${idProduit}/mouvements`,
      headers: authHeader(tokenCaissier),
    });
    expect(mouvements.statusCode).toBe(200);
    expect(mouvements.json()).toHaveLength(1);

    const alertes = await app.inject({ method: "GET", url: `/api/v1/stock/alertes?siteId=${siteId}`, headers: authHeader(tokenCaissier) });
    expect(alertes.statusCode).toBe(200);
    expect(alertes.json()).toHaveLength(0); // 20 > seuil 5
  });

  // 8.6, 9.3 : "État des stocks — produits à rotation lente"
  it("signale un produit en stock jamais vendu, accessible à un rôle de vente", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    await creerProduitSuivi(db, siteId, 5);

    const reponse = await app.inject({ method: "GET", url: `/api/v1/stock/rotation-lente?siteId=${siteId}`, headers: authHeader(token) });

    expect(reponse.statusCode).toBe(200);
    expect(reponse.json()).toHaveLength(1);
    expect(reponse.json()[0].derniereVente).toBeNull();
  });

  // 2.5.2 : le siteId transmis en paramètre est ignoré — toujours celui de l'appelant
  it("ignore un siteId d'un autre site transmis en paramètre pour les alertes et la rotation lente", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    await creerProduitSuivi(db, autreSite, 100); // stock 10 <= seuil 100 : déclenche une alerte côté Site B

    const alertes = await app.inject({ method: "GET", url: `/api/v1/stock/alertes?siteId=${autreSite}`, headers: authHeader(token) });
    expect(alertes.statusCode).toBe(200);
    expect(alertes.json()).toHaveLength(0);

    const rotation = await app.inject({ method: "GET", url: `/api/v1/stock/rotation-lente?siteId=${autreSite}`, headers: authHeader(token) });
    expect(rotation.statusCode).toBe(200);
    expect(rotation.json()).toHaveLength(0);
  });

  it("un caissier ne peut pas réceptionner un achat, enregistrer une casse ni ajuster l'inventaire (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const idProduit = await creerProduitSuivi(db, siteId, 5);

    const achat = await app.inject({
      method: "POST",
      url: "/api/v1/stock/achats",
      headers: authHeader(token),
      payload: { idProduit, siteId, quantite: 10, coutUnitaire: 2000, userId },
    });
    expect(achat.statusCode).toBe(403);

    const casse = await app.inject({
      method: "POST",
      url: "/api/v1/stock/casses",
      headers: authHeader(token),
      payload: { idProduit, siteId, quantite: 1, motif: "Chute", userId },
    });
    expect(casse.statusCode).toBe(403);

    const inventaire = await app.inject({
      method: "POST",
      url: "/api/v1/stock/inventaires",
      headers: authHeader(token),
      payload: { idProduit, siteId, quantiteComptee: 3, motif: "Comptage", userId },
    });
    expect(inventaire.statusCode).toBe(403);
  });

  it("une casse qui fait passer le stock sous le seuil déclenche l'alerte de rupture", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");
    const idProduit = await creerProduitSuivi(db, siteId, 5); // stock 10, seuil 5

    await app.inject({
      method: "POST",
      url: "/api/v1/stock/casses",
      headers: authHeader(tokenAdmin),
      payload: { idProduit, siteId, quantite: 6, motif: "Casse transport", userId },
    });

    const alertes = await app.inject({ method: "GET", url: `/api/v1/stock/alertes?siteId=${siteId}`, headers: authHeader(tokenAdmin) });
    expect(alertes.json()).toHaveLength(1); // 10 - 6 = 4 <= seuil 5
  });

  it("un administrateur transfère du stock vers un autre site, créant l'article là-bas s'il n'existe pas", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");
    const idProduit = await creerProduitSuivi(db, siteId, 5); // stock 10
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;

    const transfert = await app.inject({
      method: "POST",
      url: "/api/v1/stock/transferts",
      headers: authHeader(tokenAdmin),
      payload: { idProduitSource: idProduit, siteDestinationId: autreSite, quantite: 4, userId },
    });

    expect(transfert.statusCode).toBe(201);
    expect(transfert.json().produitSource.quantiteStock).toBe(6);
    expect(transfert.json().produitDestination).toMatchObject({ siteId: autreSite, libelle: "Décodeur", quantiteStock: 4 });
  });

  it("un caissier ne peut pas transférer de stock (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const idProduit = await creerProduitSuivi(db, siteId, 5);
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;

    const transfert = await app.inject({
      method: "POST",
      url: "/api/v1/stock/transferts",
      headers: authHeader(token),
      payload: { idProduitSource: idProduit, siteDestinationId: autreSite, quantite: 1, userId },
    });

    expect(transfert.statusCode).toBe(403);
  });

  // 2.5.2 : contrairement aux alertes/rotation lente (cloisonnées par siteId
  // de l'appelant), les routes par idProduit ne vérifiaient pas du tout le
  // site du produit ciblé — un gérant pouvait réceptionner un achat, casser
  // du stock ou ajuster l'inventaire d'un produit d'un AUTRE site en
  // fournissant simplement son idProduit (siteId du corps ignoré ou non).
  it("refuse un achat, une casse et un ajustement d'inventaire sur un produit d'un autre site (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Gerant", prenom: "G", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
    const tokenGerant = await connecter(app, "gerant1");
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const idProduitAutreSite = await creerProduitSuivi(db, autreSite, 5);

    const achat = await app.inject({
      method: "POST",
      url: "/api/v1/stock/achats",
      headers: authHeader(tokenGerant),
      payload: { idProduit: idProduitAutreSite, siteId, quantite: 10, coutUnitaire: 2000, userId },
    });
    expect(achat.statusCode).toBe(403);

    const casse = await app.inject({
      method: "POST",
      url: "/api/v1/stock/casses",
      headers: authHeader(tokenGerant),
      payload: { idProduit: idProduitAutreSite, siteId, quantite: 1, motif: "Chute", userId },
    });
    expect(casse.statusCode).toBe(403);

    const inventaire = await app.inject({
      method: "POST",
      url: "/api/v1/stock/inventaires",
      headers: authHeader(tokenGerant),
      payload: { idProduit: idProduitAutreSite, siteId, quantiteComptee: 3, motif: "Comptage", userId },
    });
    expect(inventaire.statusCode).toBe(403);

    const produit = db.select().from(schema.produit).where(eq(schema.produit.idProduit, idProduitAutreSite)).get();
    expect(produit?.quantiteStock).toBe(10); // inchangé malgré les 3 tentatives
  });

  it("refuse de transférer du stock dont le produit source appartient à un autre site (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Gerant", prenom: "G", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
    const tokenGerant = await connecter(app, "gerant1");
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const idProduitAutreSite = await creerProduitSuivi(db, autreSite, 5);

    const transfert = await app.inject({
      method: "POST",
      url: "/api/v1/stock/transferts",
      headers: authHeader(tokenGerant),
      payload: { idProduitSource: idProduitAutreSite, siteDestinationId: siteId, quantite: 4, userId },
    });

    expect(transfert.statusCode).toBe(403);
  });

  it("refuse de consulter les mouvements de stock d'un produit appartenant à un autre site (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const idProduitAutreSite = await creerProduitSuivi(db, autreSite, 5);

    const mouvements = await app.inject({
      method: "GET",
      url: `/api/v1/produits/${idProduitAutreSite}/mouvements`,
      headers: authHeader(token),
    });

    expect(mouvements.statusCode).toBe(403);
  });
});

describe("Vente rapide de produits/services hors abonnement (5.2, 5.3, 8.5)", () => {
  async function creerBien(db: Db) {
    return db
      .insert(schema.produit)
      .values({ siteId, type: "BIEN", libelle: "Télécommande universelle", prixVente: 2500, suiviStock: 1, quantiteStock: 10 })
      .returning()
      .get().idProduit;
  }

  it("un caissier vend un produit au comptant : facture VALIDEE, stock décrémenté", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const idProduit = await creerBien(db);

    const vente = await app.inject({
      method: "POST",
      url: "/api/v1/ventes",
      headers: authHeader(token),
      payload: { siteId, userId, lignes: [{ idProduit, quantite: 2 }], montantEncaisse: 5000 },
    });

    expect(vente.statusCode).toBe(201);
    expect(vente.json()).toMatchObject({ statutFacture: "VALIDEE", montantTotal: 5000 });

    const produit = await app.inject({ method: "GET", url: `/api/v1/produits?siteId=${siteId}`, headers: authHeader(token) });
    expect(produit.json().find((p: { idProduit: number }) => p.idProduit === idProduit).quantiteStock).toBe(8);
  });

  it("un apporteur d'affaires ne peut pas réaliser de vente (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "A", prenom: "P", identifiant: "apporteur1", motDePasse: "motdepasse-secret", role: "APPORTEUR" });
    const token = await connecter(app, "apporteur1");
    const idProduit = await creerBien(db);

    const vente = await app.inject({
      method: "POST",
      url: "/api/v1/ventes",
      headers: authHeader(token),
      payload: { siteId, userId, lignes: [{ idProduit, quantite: 1 }], montantEncaisse: 2500 },
    });

    expect(vente.statusCode).toBe(403);
  });

  // 2.5.2 : une vente ne se rattache pas à un abonné d'un autre site
  it("refuse de rattacher une vente à un abonné d'un autre site (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const idProduit = await creerBien(db);
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const abonne = db.insert(schema.abonne).values({ siteId: autreSite, nom: "SecretSiteB", prenom: "Client", telephone: "699999999" }).returning().get();

    const vente = await app.inject({
      method: "POST",
      url: "/api/v1/ventes",
      headers: authHeader(token),
      payload: { siteId, userId, idAbonne: abonne.idAbonne, lignes: [{ idProduit, quantite: 1 }], montantEncaisse: 2500 },
    });

    expect(vente.statusCode).toBe(403);
    expect(db.select().from(schema.facture).all()).toHaveLength(0);
  });

  // 2.5.2 : le siteId transmis dans le corps n'est qu'une indication client —
  // c'est toujours celui de l'appelant qui fait foi (sinon un caissier peut
  // vendre, décrémenter le stock et créer une facture sur un autre site)
  it("ignore un siteId d'un autre site transmis dans le corps — vend toujours sur le site de l'appelant", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const produitAutreSite = db
      .insert(schema.produit)
      .values({ siteId: autreSite, type: "BIEN", libelle: "SECRET-SITE-B", prixVente: 2500, suiviStock: 1, quantiteStock: 10 })
      .returning()
      .get();

    const vente = await app.inject({
      method: "POST",
      url: "/api/v1/ventes",
      headers: authHeader(token),
      payload: { siteId: autreSite, userId, lignes: [{ idProduit: produitAutreSite.idProduit, quantite: 1 }], montantEncaisse: 2500 },
    });

    // le produit ciblé (site B) n'existe pas sur le site de l'appelant -> "introuvable" (404),
    // preuve que la vente n'a jamais atteint le site B malgré le siteId transmis
    expect(vente.statusCode).toBe(404);
  });

  // 6.5 : "Chèque — Banque, numéro de chèque, titulaire, date" — round-trip
  // HTTP complet, et ventilation du tableau de bord (8.6) mise à jour
  it("un caissier vend un produit payé par chèque : la facture, le paiement et la ventilation du jour reflètent le chèque", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const idProduit = await creerBien(db);
    const aujourdHui = jourDouala();

    const vente = await app.inject({
      method: "POST",
      url: "/api/v1/ventes",
      headers: authHeader(token),
      payload: {
        siteId,
        userId,
        lignes: [{ idProduit, quantite: 1 }],
        montantEncaisse: 2500,
        modePaiement: "CHEQUE",
        banque: "Afriland First Bank",
        numeroCheque: "0012345",
        titulaireCheque: "Client Comptoir",
        dateCheque: aujourdHui,
      },
    });

    expect(vente.statusCode).toBe(201);
    expect(vente.json()).toMatchObject({ statutFacture: "VALIDEE" });

    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin-cheque", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin-cheque");
    const encaissements = await app.inject({
      method: "GET",
      url: `/api/v1/tableau-bord/encaissements-jour?siteId=${siteId}&aujourdHui=${aujourdHui}`,
      headers: authHeader(tokenAdmin),
    });
    expect(encaissements.statusCode).toBe(200);
    expect(encaissements.json().find((v: { mode: string }) => v.mode === "CHEQUE").total).toBe(2500);
  });
});

describe("Émission d'un avoir (6.4)", () => {
  async function creerFactureValidee(db: Db) {
    const produit = db
      .insert(schema.produit)
      .values({ siteId, type: "BIEN", libelle: "Télécommande", prixVente: 2500, suiviStock: 1, quantiteStock: 5 })
      .returning()
      .get();
    const facture = db.insert(schema.facture).values({ siteId, statut: "VALIDEE", montantTotal: 2 * 2500, creePar: userId }).returning().get();
    const ligne = db
      .insert(schema.ligneVente)
      .values({ idFacture: facture.idFacture, idProduit: produit.idProduit, quantite: 2, prixApplique: 2 * 2500 })
      .returning()
      .get();
    return { idFacture: facture.idFacture, idLigne: ligne.idLigne, idProduit: produit.idProduit };
  }

  it("un gérant émet un avoir avec restitution au stock", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Gerant", prenom: "G", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
    const token = await connecter(app, "gerant1");
    const { idFacture, idLigne, idProduit } = await creerFactureValidee(db);

    const avoir = await app.inject({
      method: "POST",
      url: `/api/v1/factures/${idFacture}/avoir`,
      headers: authHeader(token),
      payload: { lignes: [{ idLigneOrigine: idLigne, quantite: 2 }], restituerStock: true, userId },
    });

    expect(avoir.statusCode).toBe(201);
    expect(avoir.json().montantTotal).toBe(-5000);

    const produit = await app.inject({ method: "GET", url: `/api/v1/produits?siteId=${siteId}`, headers: authHeader(token) });
    expect(produit.json().find((p: { idProduit: number }) => p.idProduit === idProduit).quantiteStock).toBe(7);
  });

  it("liste les lignes d'une facture avec le libellé de l'article, accessible à un rôle de vente", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const { idFacture } = await creerFactureValidee(db);

    const lignes = await app.inject({ method: "GET", url: `/api/v1/factures/${idFacture}/lignes`, headers: authHeader(token) });

    expect(lignes.statusCode).toBe(200);
    expect(lignes.json()).toMatchObject([{ libelleProduit: "Télécommande", quantite: 2, prixApplique: 5000 }]);
  });

  it("un caissier ne peut pas émettre d'avoir (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const { idFacture, idLigne } = await creerFactureValidee(db);

    const avoir = await app.inject({
      method: "POST",
      url: `/api/v1/factures/${idFacture}/avoir`,
      headers: authHeader(token),
      payload: { lignes: [{ idLigneOrigine: idLigne, quantite: 1 }], restituerStock: false, userId },
    });

    expect(avoir.statusCode).toBe(403);
  });

  // 2.5.2 : cloisonnement logique multi-site — un gérant ne doit jamais agir
  // sur une facture d'un autre site que le sien (la bascule multi-site pour
  // un rôle habilité est une vue dédiée, différée en V2).
  it("un gérant ne peut pas consulter les lignes ni émettre d'avoir sur la facture d'un autre site (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Gerant", prenom: "G", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
    const token = await connecter(app, "gerant1");
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const produit = db.insert(schema.produit).values({ siteId: autreSite, type: "BIEN", libelle: "Télécommande", prixVente: 2500 }).returning().get();
    const facture = db.insert(schema.facture).values({ siteId: autreSite, statut: "VALIDEE", montantTotal: 2500, creePar: userId }).returning().get();
    const ligne = db
      .insert(schema.ligneVente)
      .values({ idFacture: facture.idFacture, idProduit: produit.idProduit, quantite: 1, prixApplique: 2500 })
      .returning()
      .get();

    const lignes = await app.inject({ method: "GET", url: `/api/v1/factures/${facture.idFacture}/lignes`, headers: authHeader(token) });
    expect(lignes.statusCode).toBe(403);

    const avoir = await app.inject({
      method: "POST",
      url: `/api/v1/factures/${facture.idFacture}/avoir`,
      headers: authHeader(token),
      payload: { lignes: [{ idLigneOrigine: ligne.idLigne, quantite: 1 }], restituerStock: false, userId },
    });
    expect(avoir.statusCode).toBe(403);
  });

  it("un administrateur consulte et émet un avoir sur la facture d'un autre site de son entreprise", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const token = await connecter(app, "admin1");
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const produit = db.insert(schema.produit).values({ siteId: autreSite, type: "BIEN", libelle: "Télécommande", prixVente: 2500 }).returning().get();
    const facture = db.insert(schema.facture).values({ siteId: autreSite, statut: "VALIDEE", montantTotal: 2500, creePar: userId }).returning().get();
    db.insert(schema.ligneVente).values({ idFacture: facture.idFacture, idProduit: produit.idProduit, quantite: 1, prixApplique: 2500 }).run();

    const lignes = await app.inject({ method: "GET", url: `/api/v1/factures/${facture.idFacture}/lignes`, headers: authHeader(token) });
    expect(lignes.statusCode).toBe(200);
  });

  it("rejette un avoir sur une facture BROUILLON (400)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Gerant", prenom: "G", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
    const token = await connecter(app, "gerant1");
    const produit = db.insert(schema.produit).values({ siteId, type: "BIEN", libelle: "Câble", prixVente: 1000 }).returning().get();
    const facture = db.insert(schema.facture).values({ siteId, statut: "BROUILLON", montantTotal: 1000, creePar: userId }).returning().get();
    const ligne = db.insert(schema.ligneVente).values({ idFacture: facture.idFacture, idProduit: produit.idProduit, quantite: 1, prixApplique: 1000 }).returning().get();

    const avoir = await app.inject({
      method: "POST",
      url: `/api/v1/factures/${facture.idFacture}/avoir`,
      headers: authHeader(token),
      payload: { lignes: [{ idLigneOrigine: ligne.idLigne, quantite: 1 }], restituerStock: false, userId },
    });

    expect(avoir.statusCode).toBe(400);
  });
});

// 6.4 point 5, 9.4 : "un solde restant dû reste visible et peut faire l'objet
// d'encaissements complémentaires ultérieurs"
describe("Encaissement complémentaire sur solde restant dû (6.4, 9.4)", () => {
  it("un caissier encaisse le solde d'une facture BROUILLON en attente, qui passe VALIDEE", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const facture = db.insert(schema.facture).values({ siteId, statut: "BROUILLON", montantTotal: 10000, creePar: userId }).returning().get();

    const encaissement = await app.inject({
      method: "POST",
      url: `/api/v1/factures/${facture.idFacture}/paiements`,
      headers: authHeader(token),
      payload: { userId, montant: 10000 },
    });

    expect(encaissement.statusCode).toBe(201);
    expect(encaissement.json()).toMatchObject({ soldeRestant: 0, statutFacture: "VALIDEE" });
  });

  it("un caissier ne peut pas encaisser le solde d'une facture d'un autre site (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const facture = db.insert(schema.facture).values({ siteId: autreSite, statut: "BROUILLON", montantTotal: 10000, creePar: userId }).returning().get();

    const encaissement = await app.inject({
      method: "POST",
      url: `/api/v1/factures/${facture.idFacture}/paiements`,
      headers: authHeader(token),
      payload: { userId, montant: 10000 },
    });

    expect(encaissement.statusCode).toBe(403);
  });

  it("rejette un encaissement sur une facture déjà intégralement payée (400)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const facture = db.insert(schema.facture).values({ siteId, statut: "VALIDEE", montantTotal: 5000, creePar: userId }).returning().get();
    db.insert(schema.paiement).values({ idFacture: facture.idFacture, mode: "CASH", montant: 5000, utilisateurId: userId }).run();

    const encaissement = await app.inject({
      method: "POST",
      url: `/api/v1/factures/${facture.idFacture}/paiements`,
      headers: authHeader(token),
      payload: { userId, montant: 1000 },
    });

    expect(encaissement.statusCode).toBe(400);
  });
});

// 9.1, 11.5 : "Aucune opération destructrice (suppression de vente,
// annulation de paiement) sans confirmation et sans traçabilité"
describe("Annulation d'un paiement mal saisi (9.1, 11.5)", () => {
  it("un gérant annule un paiement, la facture repasse BROUILLON et la suppression est journalisée", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Gerant", prenom: "G", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
    const token = await connecter(app, "gerant1");
    const facture = db.insert(schema.facture).values({ siteId, statut: "VALIDEE", montantTotal: 5000, creePar: userId }).returning().get();
    const paiement = db.insert(schema.paiement).values({ idFacture: facture.idFacture, mode: "CASH", montant: 5000, utilisateurId: userId }).returning().get();

    const annulation = await app.inject({
      method: "DELETE",
      url: `/api/v1/paiements/${paiement.idPaiement}?userId=${userId}`,
      headers: authHeader(token),
    });

    expect(annulation.statusCode).toBe(200);
    expect(annulation.json()).toMatchObject({ statutFacture: "BROUILLON", totalPaye: 0 });
    // l'encaissement reste, annulé par une ligne opposée
    expect(db.select().from(schema.paiement).where(eq(schema.paiement.idFacture, facture.idFacture)).all()).toMatchObject([
      { idPaiement: paiement.idPaiement, montant: 5000 },
      { montant: -5000, annulationDe: paiement.idPaiement },
    ]);
    const audit = db.select().from(schema.journalAudit).where(eq(schema.journalAudit.tableCible, "paiement")).all();
    expect(audit).toHaveLength(1);
    expect(audit[0].action).toBe("SUPPRESSION");
  });

  it("un caissier ne peut pas annuler un paiement (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const facture = db.insert(schema.facture).values({ siteId, statut: "VALIDEE", montantTotal: 5000, creePar: userId }).returning().get();
    const paiement = db.insert(schema.paiement).values({ idFacture: facture.idFacture, mode: "CASH", montant: 5000, utilisateurId: userId }).returning().get();

    const annulation = await app.inject({
      method: "DELETE",
      url: `/api/v1/paiements/${paiement.idPaiement}?userId=${userId}`,
      headers: authHeader(token),
    });

    expect(annulation.statusCode).toBe(403);
  });

  it("un gérant ne peut pas annuler un paiement d'un autre site (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Gerant", prenom: "G", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
    const token = await connecter(app, "gerant1");
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const facture = db.insert(schema.facture).values({ siteId: autreSite, statut: "VALIDEE", montantTotal: 5000, creePar: userId }).returning().get();
    const paiement = db.insert(schema.paiement).values({ idFacture: facture.idFacture, mode: "CASH", montant: 5000, utilisateurId: userId }).returning().get();

    const annulation = await app.inject({
      method: "DELETE",
      url: `/api/v1/paiements/${paiement.idPaiement}?userId=${userId}`,
      headers: authHeader(token),
    });

    expect(annulation.statusCode).toBe(403);
  });
});

// 6.4, 9.1, 11.5 : une vente de produits jamais encaissée (paiement Mobile Money abandonné) laissait son stock sorti sans issue
describe("Ventes en attente : liste et annulation (6.4, 9.1)", () => {
  let idProduit: number;
  const venteEnAttente = (siteDeLaVente = siteId) => {
    db.update(schema.produit).set({ quantiteStock: 7 }).where(eq(schema.produit.idProduit, idProduit)).run();
    const facture = db.insert(schema.facture).values({ siteId: siteDeLaVente, montantTotal: 7500, creePar: userId }).returning().get();
    db.insert(schema.ligneVente).values({ idFacture: facture.idFacture, idProduit, quantite: 3, prixApplique: 7500 }).run();
    return facture;
  };

  beforeEach(() => {
    idProduit = db
      .insert(schema.produit)
      .values({ siteId, type: "BIEN", libelle: "Décodeur", prixVente: 2500, suiviStock: 1, quantiteStock: 10 })
      .returning()
      .get().idProduit;
  });

  it("un gérant voit les ventes en attente de son site, puis en annule une : stock restitué, suppression journalisée à son nom", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const gerant = creerUtilisateur(db, { siteId, nom: "Gerant", prenom: "G", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
    const token = await connecter(app, "gerant1");
    const facture = venteEnAttente();

    const liste = await app.inject({ method: "GET", url: "/api/v1/factures/en-attente", headers: authHeader(token) });
    expect(liste.statusCode).toBe(200);
    expect(liste.json()).toMatchObject([{ idFacture: facture.idFacture, montantTotal: 7500, lignes: [{ libelle: "Décodeur", quantite: 3 }] }]);

    const annulation = await app.inject({ method: "DELETE", url: `/api/v1/factures/${facture.idFacture}/en-attente?userId=${userId}`, headers: authHeader(token) });

    expect(annulation.statusCode).toBe(200);
    expect(db.select().from(schema.facture).where(eq(schema.facture.idFacture, facture.idFacture)).get()).toBeUndefined();
    expect(db.select().from(schema.produit).where(eq(schema.produit.idProduit, idProduit)).get()?.quantiteStock).toBe(10);
    const audit = db.select().from(schema.journalAudit).where(eq(schema.journalAudit.tableCible, "facture")).all();
    expect(audit).toHaveLength(1);
    expect(audit[0].utilisateurId).toBe(gerant.idUser); // l'auteur du jeton, jamais celui du paramètre
  });

  it("une facture déjà encaissée répond 400 avec le chemin de l'avoir, sans rien supprimer", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Gerant", prenom: "G", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
    const token = await connecter(app, "gerant1");
    const facture = venteEnAttente();
    db.update(schema.facture).set({ statut: "VALIDEE" }).where(eq(schema.facture.idFacture, facture.idFacture)).run();

    const annulation = await app.inject({ method: "DELETE", url: `/api/v1/factures/${facture.idFacture}/en-attente`, headers: authHeader(token) });

    expect(annulation.statusCode).toBe(400);
    expect(annulation.json().erreur).toMatch(/avoir/i);
    expect(db.select().from(schema.facture).all()).toHaveLength(1);
  });

  it("un caissier ne peut ni lister ni annuler (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const facture = venteEnAttente();

    const liste = await app.inject({ method: "GET", url: "/api/v1/factures/en-attente", headers: authHeader(token) });
    const annulation = await app.inject({ method: "DELETE", url: `/api/v1/factures/${facture.idFacture}/en-attente`, headers: authHeader(token) });

    expect(liste.statusCode).toBe(403);
    expect(annulation.statusCode).toBe(403);
    expect(db.select().from(schema.facture).all()).toHaveLength(1);
  });

  it("un gérant ne voit ni n'annule les ventes d'un autre site (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Gerant", prenom: "G", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
    const token = await connecter(app, "gerant1");
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const facture = venteEnAttente(autreSite);

    const liste = await app.inject({ method: "GET", url: "/api/v1/factures/en-attente", headers: authHeader(token) });
    const annulation = await app.inject({ method: "DELETE", url: `/api/v1/factures/${facture.idFacture}/en-attente`, headers: authHeader(token) });

    expect(liste.json()).toEqual([]);
    expect(annulation.statusCode).toBe(403);
    expect(db.select().from(schema.facture).all()).toHaveLength(1);
  });
});

// 4.3 : résiliation manuelle d'un abonnement — « action explicite d'un utilisateur habilité »
describe("Résiliation d'un abonnement (4.3)", () => {
  const abonnementActif = (siteDeLAbonnement = siteId) => {
    const abonne = db.insert(schema.abonne).values({ siteId: siteDeLAbonnement, nom: "Ngo", prenom: "Paul", telephone: "677000555" }).returning().get();
    return db
      .insert(schema.abonnement)
      .values({ idAbonne: abonne.idAbonne, idFormule, siteId: siteDeLAbonnement, dateDebut: jourDouala(), dateFin: "2099-01-01", creePar: userId })
      .returning()
      .get();
  };

  it("un gérant résilie un abonnement : statut RESILIE, historique à son nom avec le motif", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const gerant = creerUtilisateur(db, { siteId, nom: "Gerant", prenom: "G", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
    const token = await connecter(app, "gerant1");
    const abonnement = abonnementActif();

    const reponse = await app.inject({
      method: "POST",
      url: `/api/v1/abonnements/${abonnement.numeroAbonnement}/resiliation`,
      headers: authHeader(token),
      payload: { motif: "Demande du client", userId },
    });

    expect(reponse.statusCode).toBe(200);
    expect(db.select().from(schema.abonnement).where(eq(schema.abonnement.numeroAbonnement, abonnement.numeroAbonnement)).get()?.statut).toBe("RESILIE");
    const histo = db.select().from(schema.historiqueAbonnement).all();
    expect(histo).toHaveLength(1);
    expect(histo[0].utilisateurId).toBe(gerant.idUser); // l'auteur du jeton, jamais celui du corps
    expect(histo[0].motif).toContain("Demande du client");
  });

  it("refuse sans motif (400), sans rien modifier", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Gerant", prenom: "G", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
    const token = await connecter(app, "gerant1");
    const abonnement = abonnementActif();

    const reponse = await app.inject({ method: "POST", url: `/api/v1/abonnements/${abonnement.numeroAbonnement}/resiliation`, headers: authHeader(token), payload: {} });

    expect(reponse.statusCode).toBe(400);
    expect(reponse.json().erreur).toMatch(/motif/i);
    expect(db.select().from(schema.abonnement).where(eq(schema.abonnement.numeroAbonnement, abonnement.numeroAbonnement)).get()?.statut).toBe("ACTIF");
  });

  it("un caissier ne peut pas résilier (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const abonnement = abonnementActif();

    const reponse = await app.inject({ method: "POST", url: `/api/v1/abonnements/${abonnement.numeroAbonnement}/resiliation`, headers: authHeader(token), payload: { motif: "x" } });

    expect(reponse.statusCode).toBe(403);
    expect(db.select().from(schema.abonnement).where(eq(schema.abonnement.numeroAbonnement, abonnement.numeroAbonnement)).get()?.statut).toBe("ACTIF");
  });

  it("un gérant ne résilie pas l'abonnement d'un autre site (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Gerant", prenom: "G", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
    const token = await connecter(app, "gerant1");
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const abonnement = abonnementActif(autreSite);

    const reponse = await app.inject({ method: "POST", url: `/api/v1/abonnements/${abonnement.numeroAbonnement}/resiliation`, headers: authHeader(token), payload: { motif: "x" } });

    expect(reponse.statusCode).toBe(403);
    expect(db.select().from(schema.abonnement).where(eq(schema.abonnement.numeroAbonnement, abonnement.numeroAbonnement)).get()?.statut).toBe("ACTIF");
  });
});

// 6.5 : "Virement bancaire — Différée (rapprochement)", contrairement au
// comptant et au chèque qui sont "Immédiate"
describe("Rapprochement bancaire d'un virement (6.5)", () => {
  it("un virement encaissé démarre EN_ATTENTE de rapprochement", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const facture = db.insert(schema.facture).values({ siteId, statut: "BROUILLON", montantTotal: 10000, creePar: userId }).returning().get();

    const encaissement = await app.inject({
      method: "POST",
      url: `/api/v1/factures/${facture.idFacture}/paiements`,
      headers: authHeader(token),
      payload: { userId, montant: 10000, modePaiement: "VIREMENT", banque: "Afriland", referenceVirement: "VIR-001" },
    });
    expect(encaissement.statusCode).toBe(201);

    const paiement = db.select().from(schema.paiement).where(eq(schema.paiement.idFacture, facture.idFacture)).get();
    expect(paiement?.statutRapprochement).toBe("EN_ATTENTE");
  });

  it("un comptable confirme le rapprochement d'un virement", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Compta", prenom: "C", identifiant: "comptable1", motDePasse: "motdepasse-secret", role: "COMPTABLE" });
    const tokenComptable = await connecter(app, "comptable1");
    const facture = db.insert(schema.facture).values({ siteId, statut: "VALIDEE", montantTotal: 10000, creePar: userId }).returning().get();
    const paiement = db
      .insert(schema.paiement)
      .values({ idFacture: facture.idFacture, mode: "VIREMENT", montant: 10000, utilisateurId: userId, statutRapprochement: "EN_ATTENTE" })
      .returning()
      .get();

    const rapprochement = await app.inject({
      method: "PATCH",
      url: `/api/v1/paiements/${paiement.idPaiement}/rapprochement`,
      headers: authHeader(tokenComptable),
    });

    expect(rapprochement.statusCode).toBe(200);
    expect(rapprochement.json().statutRapprochement).toBe("RAPPROCHE");
  });

  // constaté en test grandeur nature : aucun écran ne listait les virements à vérifier sur le relevé, et celui d'une vente sans client
  // enregistré n'avait aucune fiche d'où le rapprocher
  it("un comptable liste les virements à rapprocher de son site, y compris celui d'une vente sans client", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Compta", prenom: "C", identifiant: "comptable1", motDePasse: "motdepasse-secret", role: "COMPTABLE" });
    const tokenComptable = await connecter(app, "comptable1");
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const sansClient = db.insert(schema.facture).values({ siteId, statut: "VALIDEE", montantTotal: 2500, creePar: userId }).returning().get();
    const ailleurs = db.insert(schema.facture).values({ siteId: autreSite, statut: "VALIDEE", montantTotal: 2500, creePar: userId }).returning().get();
    db.insert(schema.paiement).values({ idFacture: sansClient.idFacture, mode: "VIREMENT", montant: 2500, utilisateurId: userId, banque: "Afriland", referenceVirement: "VIR-001", statutRapprochement: "EN_ATTENTE" }).run();
    db.insert(schema.paiement).values({ idFacture: ailleurs.idFacture, mode: "VIREMENT", montant: 2500, utilisateurId: userId, referenceVirement: "AUTRE-SITE", statutRapprochement: "EN_ATTENTE" }).run();

    const reponse = await app.inject({ method: "GET", url: "/api/v1/paiements/a-rapprocher", headers: authHeader(tokenComptable) });

    expect(reponse.statusCode).toBe(200);
    expect(reponse.json().total).toBe(1);
    expect(reponse.json().virements).toHaveLength(1);
    expect(reponse.json().virements[0]).toMatchObject({ referenceVirement: "VIR-001", banque: "Afriland", montant: 2500, abonneNom: null });
  });

  it("un caissier ne voit pas la liste des virements à rapprocher (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const reponse = await app.inject({ method: "GET", url: "/api/v1/paiements/a-rapprocher", headers: authHeader(token) });

    expect(reponse.statusCode).toBe(403);
  });

  it("un caissier ne peut pas confirmer un rapprochement (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const facture = db.insert(schema.facture).values({ siteId, statut: "VALIDEE", montantTotal: 10000, creePar: userId }).returning().get();
    const paiement = db
      .insert(schema.paiement)
      .values({ idFacture: facture.idFacture, mode: "VIREMENT", montant: 10000, utilisateurId: userId, statutRapprochement: "EN_ATTENTE" })
      .returning()
      .get();

    const rapprochement = await app.inject({
      method: "PATCH",
      url: `/api/v1/paiements/${paiement.idPaiement}/rapprochement`,
      headers: authHeader(token),
    });

    expect(rapprochement.statusCode).toBe(403);
  });

  it("un comptable ne peut pas confirmer le rapprochement d'un virement d'un autre site (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Compta", prenom: "C", identifiant: "comptable1", motDePasse: "motdepasse-secret", role: "COMPTABLE" });
    const tokenComptable = await connecter(app, "comptable1");
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const facture = db.insert(schema.facture).values({ siteId: autreSite, statut: "VALIDEE", montantTotal: 10000, creePar: userId }).returning().get();
    const paiement = db
      .insert(schema.paiement)
      .values({ idFacture: facture.idFacture, mode: "VIREMENT", montant: 10000, utilisateurId: userId, statutRapprochement: "EN_ATTENTE" })
      .returning()
      .get();

    const rapprochement = await app.inject({
      method: "PATCH",
      url: `/api/v1/paiements/${paiement.idPaiement}/rapprochement`,
      headers: authHeader(tokenComptable),
    });

    expect(rapprochement.statusCode).toBe(403);
  });

  it("rejette la confirmation d'un paiement qui n'est pas un virement (400)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Compta", prenom: "C", identifiant: "comptable1", motDePasse: "motdepasse-secret", role: "COMPTABLE" });
    const tokenComptable = await connecter(app, "comptable1");
    const facture = db.insert(schema.facture).values({ siteId, statut: "VALIDEE", montantTotal: 10000, creePar: userId }).returning().get();
    const paiement = db.insert(schema.paiement).values({ idFacture: facture.idFacture, mode: "CASH", montant: 10000, utilisateurId: userId }).returning().get();

    const rapprochement = await app.inject({
      method: "PATCH",
      url: `/api/v1/paiements/${paiement.idPaiement}/rapprochement`,
      headers: authHeader(tokenComptable),
    });

    expect(rapprochement.statusCode).toBe(400);
  });
});

describe("Module gestion du catalogue (8.2)", () => {
  it("un administrateur crée un article, un caissier peut le consulter mais pas le créer", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");

    const creation = await app.inject({
      method: "POST",
      url: "/api/v1/produits",
      headers: authHeader(tokenAdmin),
      payload: { siteId, type: "BIEN", libelle: "Câble HDMI", categorie: "Accessoires", prixVente: 2500, coutRevient: 1000, margeType: "VALEUR", margeValeur: 1500 },
    });
    expect(creation.statusCode).toBe(201);
    expect(creation.json().margePourcentage).toBe(15000);

    const tokenCaissier = await connecter(app);
    const liste = await app.inject({ method: "GET", url: `/api/v1/produits?siteId=${siteId}`, headers: authHeader(tokenCaissier) });
    expect(liste.statusCode).toBe(200);
    expect(liste.json()).toHaveLength(1);
    expect(liste.json()[0].categorie).toBe("Accessoires");

    const refusCreation = await app.inject({
      method: "POST",
      url: "/api/v1/produits",
      headers: authHeader(tokenCaissier),
      payload: { siteId, type: "BIEN", libelle: "Autre", prixVente: 1000 },
    });
    expect(refusCreation.statusCode).toBe(403);
  });

  // 8.2 : "réservé à l'encadrement (données de coût/marge)" — même principe
  // que l'export CSV, appliqué à la consultation du produit brut ouverte à
  // tout rôle (caisse, SAV, apporteur) : coût et marge masqués hors Administrateur/Gérant.
  it("un caissier consulte le catalogue sans voir le coût de revient ni la marge, un gérant les voit", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    creerUtilisateur(db, { siteId, nom: "Gerant", prenom: "G", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
    const tokenAdmin = await connecter(app, "admin1");
    const tokenGerant = await connecter(app, "gerant1");
    const tokenCaissier = await connecter(app);

    await app.inject({
      method: "POST",
      url: "/api/v1/produits",
      headers: authHeader(tokenAdmin),
      payload: { siteId, type: "BIEN", libelle: "Câble HDMI", prixVente: 2500, coutRevient: 1000, margeType: "VALEUR", margeValeur: 1500 },
    });

    const vueCaissier = await app.inject({ method: "GET", url: `/api/v1/produits?siteId=${siteId}`, headers: authHeader(tokenCaissier) });
    expect(vueCaissier.json()[0].prixVente).toBe(2500);
    expect(vueCaissier.json()[0].coutRevient).toBe(0);
    expect(vueCaissier.json()[0].margeValeur).toBeNull();
    expect(vueCaissier.json()[0].margePourcentage).toBeNull();

    const vueGerant = await app.inject({ method: "GET", url: `/api/v1/produits?siteId=${siteId}`, headers: authHeader(tokenGerant) });
    expect(vueGerant.json()[0].coutRevient).toBe(1000);
    expect(vueGerant.json()[0].margeValeur).toBe(1500);
  });

  it("un caissier consulte l'historique de prix sans voir les coûts avant/après", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");
    const tokenCaissier = await connecter(app);

    const produit = (
      await app.inject({
        method: "POST",
        url: "/api/v1/produits",
        headers: authHeader(tokenAdmin),
        payload: { siteId, type: "BIEN", libelle: "Décodeur", prixVente: 15000, coutRevient: 8000 },
      })
    ).json();
    await app.inject({
      method: "PATCH",
      url: `/api/v1/produits/${produit.idProduit}`,
      headers: authHeader(tokenAdmin),
      payload: { prixVente: 16000, coutRevient: 9000, userId },
    });

    const historique = await app.inject({
      method: "GET",
      url: `/api/v1/produits/${produit.idProduit}/historique-prix`,
      headers: authHeader(tokenCaissier),
    });
    expect(historique.json()[0].prixVenteApres).toBe(16000);
    expect(historique.json()[0].coutRevientAvant).toBe(0);
    expect(historique.json()[0].coutRevientApres).toBe(0);
  });

  it("un caissier consulte les alertes de stock et les produits à rotation lente sans voir le coût de revient", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");
    const tokenCaissier = await connecter(app);

    const produit = (
      await app.inject({
        method: "POST",
        url: "/api/v1/produits",
        headers: authHeader(tokenAdmin),
        payload: { siteId, type: "BIEN", libelle: "Câble RCA", prixVente: 1500, coutRevient: 700, suiviStock: true, seuilAlerte: 5 },
      })
    ).json();
    await app.inject({
      method: "POST",
      url: "/api/v1/stock/achats",
      headers: authHeader(tokenAdmin),
      payload: { idProduit: produit.idProduit, siteId, quantite: 2, coutUnitaire: 700, userId },
    });

    // réceptionné il y a 40 jours et jamais vendu : réellement à rotation lente (un achat récent ne l'est pas)
    db.update(schema.stockMouvement).set({ dateMouvement: new Date(Date.now() - 40 * 24 * 3600 * 1000).toISOString().replace("T", " ").slice(0, 19) }).where(eq(schema.stockMouvement.idProduit, produit.idProduit)).run();

    const alertes = await app.inject({ method: "GET", url: `/api/v1/stock/alertes?siteId=${siteId}`, headers: authHeader(tokenCaissier) });
    expect(alertes.json()).toHaveLength(1);
    expect(alertes.json()[0].coutRevient).toBe(0);

    const rotationLente = await app.inject({ method: "GET", url: `/api/v1/stock/rotation-lente?siteId=${siteId}`, headers: authHeader(tokenCaissier) });
    expect(rotationLente.json()).toHaveLength(1);
    expect(rotationLente.json()[0].produit.coutRevient).toBe(0);
  });

  // 5.2 : "code interne/code-barres optionnel"
  it("enregistre et modifie le code interne/code-barres optionnel d'un article", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");

    const creation = await app.inject({
      method: "POST",
      url: "/api/v1/produits",
      headers: authHeader(tokenAdmin),
      payload: { siteId, type: "BIEN", libelle: "Câble HDMI", prixVente: 2500, codeBarres: "3700123456789" },
    });
    expect(creation.statusCode).toBe(201);
    expect(creation.json().codeBarres).toBe("3700123456789");

    const edition = await app.inject({
      method: "PATCH",
      url: `/api/v1/produits/${creation.json().idProduit}`,
      headers: authHeader(tokenAdmin),
      payload: { codeBarres: "3700999999999", userId },
    });
    expect(edition.statusCode).toBe(200);
    expect(edition.json().codeBarres).toBe("3700999999999");
  });

  it("l'édition d'un article journalise l'historique de prix, consultable par tout rôle authentifié", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");

    const produit = (
      await app.inject({
        method: "POST",
        url: "/api/v1/produits",
        headers: authHeader(tokenAdmin),
        payload: { siteId, type: "BIEN", libelle: "Décodeur", prixVente: 15000, coutRevient: 8000 },
      })
    ).json();

    const edition = await app.inject({
      method: "PATCH",
      url: `/api/v1/produits/${produit.idProduit}`,
      headers: authHeader(tokenAdmin),
      payload: { prixVente: 16000, userId },
    });
    expect(edition.statusCode).toBe(200);
    expect(edition.json().prixVente).toBe(16000);

    const tokenCaissier = await connecter(app);
    const historique = await app.inject({
      method: "GET",
      url: `/api/v1/produits/${produit.idProduit}/historique-prix`,
      headers: authHeader(tokenCaissier),
    });
    expect(historique.statusCode).toBe(200);
    expect(historique.json()).toHaveLength(1);
    expect(historique.json()[0].prixVenteApres).toBe(16000);

    const refusEdition = await app.inject({
      method: "PATCH",
      url: `/api/v1/produits/${produit.idProduit}`,
      headers: authHeader(tokenCaissier),
      payload: { prixVente: 20000, userId },
    });
    expect(refusEdition.statusCode).toBe(403);
  });

  it("8.2 : exporte le catalogue en CSV puis le réimporte pour mettre à jour un prix, réservé à l'encadrement", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");

    await app.inject({
      method: "POST",
      url: "/api/v1/produits",
      headers: authHeader(tokenAdmin),
      payload: { siteId, type: "BIEN", libelle: "Câble HDMI", prixVente: 2500 },
    });

    const export1 = await app.inject({ method: "GET", url: `/api/v1/produits/export-csv?siteId=${siteId}`, headers: authHeader(tokenAdmin) });
    expect(export1.statusCode).toBe(200);
    expect(export1.headers["content-type"]).toContain("text/csv");
    expect(export1.body).toContain("Câble HDMI");

    const contenuCsv = export1.body.replace("2500", "3200");
    const import1 = await app.inject({
      method: "POST",
      url: "/api/v1/produits/import-csv",
      headers: authHeader(tokenAdmin),
      payload: { siteId, userId, contenuCsv },
    });
    expect(import1.statusCode).toBe(200);
    expect(import1.json()).toMatchObject({ crees: 0, misAJour: 1, erreurs: [] });

    const tokenCaissier = await connecter(app);
    const refusExport = await app.inject({ method: "GET", url: `/api/v1/produits/export-csv?siteId=${siteId}`, headers: authHeader(tokenCaissier) });
    expect(refusExport.statusCode).toBe(403);
    const refusImport = await app.inject({
      method: "POST",
      url: "/api/v1/produits/import-csv",
      headers: authHeader(tokenCaissier),
      payload: { siteId, userId, contenuCsv },
    });
    expect(refusImport.statusCode).toBe(403);
  });

  // 2.5.2 : le siteId transmis (query ou body) est ignoré — c'est toujours
  // celui de l'appelant qui détermine le catalogue consulté/modifié
  it("ignore un siteId d'un autre site transmis en paramètre ou dans le corps de la requête", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    db.insert(schema.produit).values({ siteId: autreSite, type: "BIEN", libelle: "SECRET-SITE-B", prixVente: 9999 }).run();

    const liste = await app.inject({ method: "GET", url: `/api/v1/produits?siteId=${autreSite}`, headers: authHeader(tokenAdmin) });
    expect(liste.statusCode).toBe(200);
    expect(liste.json()).toHaveLength(0);

    const exportCsv = await app.inject({ method: "GET", url: `/api/v1/produits/export-csv?siteId=${autreSite}`, headers: authHeader(tokenAdmin) });
    expect(exportCsv.body).not.toContain("SECRET-SITE-B");

    // l'import cible aussi toujours le site de l'appelant, jamais celui indiqué dans le corps
    const contenuCsv = "Type,Libelle,Categorie,PrixVente,CoutRevient,SuiviStock,SeuilAlerte\r\nBIEN,Importe,,1000,0,0,";
    await app.inject({
      method: "POST",
      url: "/api/v1/produits/import-csv",
      headers: authHeader(tokenAdmin),
      payload: { siteId: autreSite, userId, contenuCsv },
    });
    const produitImporte = db.select().from(schema.produit).where(eq(schema.produit.libelle, "Importe")).get();
    expect(produitImporte?.siteId).toBe(siteId);
  });

  // 2.5.2 : contrairement à la liste et à l'export CSV (cloisonnés par
  // siteId de l'appelant), les routes par idProduit ne vérifiaient pas du
  // tout le site du produit ciblé.
  it("refuse de modifier un produit appartenant à un autre site (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    // un Administrateur est délibérément exempté du cloisonnement (2.5.2,
    // enterprise-wide) : ce test porte sur un Gérant, restreint à son site
    creerUtilisateur(db, { siteId, nom: "Gerant", prenom: "G", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
    const tokenGerant = await connecter(app, "gerant1");
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const produitAutreSite = db
      .insert(schema.produit)
      .values({ siteId: autreSite, type: "BIEN", libelle: "SECRET-SITE-B", prixVente: 9999 })
      .returning()
      .get();

    const modification = await app.inject({
      method: "PATCH",
      url: `/api/v1/produits/${produitAutreSite.idProduit}`,
      headers: authHeader(tokenGerant),
      payload: { prixVente: 1 },
    });

    expect(modification.statusCode).toBe(403);
    const produit = db.select().from(schema.produit).where(eq(schema.produit.idProduit, produitAutreSite.idProduit)).get();
    expect(produit?.prixVente).toBe(9999);
  });

  it("refuse de consulter l'historique de prix d'un produit appartenant à un autre site (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const produitAutreSite = db
      .insert(schema.produit)
      .values({ siteId: autreSite, type: "BIEN", libelle: "SECRET-SITE-B", prixVente: 9999 })
      .returning()
      .get();

    const historique = await app.inject({
      method: "GET",
      url: `/api/v1/produits/${produitAutreSite.idProduit}/historique-prix`,
      headers: authHeader(token),
    });

    expect(historique.statusCode).toBe(403);
  });
});

// fournisseur entièrement pilotable pour les tests HTTP — indépendant du
// minuteur réel du simulateur (SimulateurOrangeMoney)
class FournisseurPaiementMobileFactice {
  statut: "EN_ATTENTE" | "REUSSIE" | "ECHOUEE" | "EXPIREE" = "EN_ATTENTE";
  async initier() {
    return { referenceFournisseur: "REF-HTTP-TEST" };
  }
  async consulterStatut() {
    return this.statut;
  }
}

describe("Module paiement mobile Orange Money (6.6)", () => {
  it("cycle complet : recrutement sans encaissement -> paiement mobile -> facture validée", async () => {
    const fournisseur = new FournisseurPaiementMobileFactice();
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST, fournisseurPaiementMobile: fournisseur });
    const token = await connecter(app);

    const recrutement = await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: {
        siteId,
        userId,
        aujourdHui: "2025-11-16",
        abonne: { nom: "Nga", prenom: "Paul", telephone: "690000000" },
        idFormule,
        montantEncaisse: 0,
      },
    });
    expect(recrutement.statusCode).toBe(201);
    const { idFacture } = recrutement.json();

    const initiation = await app.inject({
      method: "POST",
      url: "/api/v1/paiements-mobiles",
      headers: authHeader(token),
      payload: { idFacture, numeroTelephone: "690000000", montant: 13000, parcours: "USSD_CLIENT" },
    });
    expect(initiation.statusCode).toBe(201);
    expect(initiation.json().statut).toBe("EN_ATTENTE");
    const idTransaction = initiation.json().idTransaction;

    // avant confirmation de l'opérateur : la facture reste BROUILLON
    const avantConfirmation = await app.inject({
      method: "POST",
      url: `/api/v1/paiements-mobiles/${idTransaction}/actualiser`,
      headers: authHeader(token),
    });
    expect(avantConfirmation.json().statut).toBe("EN_ATTENTE");

    fournisseur.statut = "REUSSIE";
    const confirmation = await app.inject({
      method: "POST",
      url: `/api/v1/paiements-mobiles/${idTransaction}/actualiser`,
      headers: authHeader(token),
    });
    expect(confirmation.statusCode).toBe(200);
    expect(confirmation.json().statut).toBe("REUSSIE");

    const consultation = await app.inject({ method: "GET", url: `/api/v1/paiements-mobiles/${idTransaction}`, headers: authHeader(token) });
    expect(consultation.json().statut).toBe("REUSSIE");
  });

  it("un rôle non habilité à la vente ne peut pas initier de paiement mobile (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Comptable", prenom: "C", identifiant: "comptable1", motDePasse: "motdepasse-secret", role: "COMPTABLE" });
    const token = await connecter(app, "comptable1");

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/paiements-mobiles",
      headers: authHeader(token),
      payload: { idFacture: 1, numeroTelephone: "690000000", montant: 5000, parcours: "USSD_CLIENT" },
    });
    expect(reponse.statusCode).toBe(403);
  });

  it("renvoie 404 pour une transaction inconnue", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const reponse = await app.inject({ method: "GET", url: "/api/v1/paiements-mobiles/999999", headers: authHeader(token) });
    expect(reponse.statusCode).toBe(404);
  });

  it("un caissier ne peut pas initier ni actualiser un paiement mobile sur la facture d'un autre site (403)", async () => {
    const fournisseur = new FournisseurPaiementMobileFactice();
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST, fournisseurPaiementMobile: fournisseur });
    const token = await connecter(app);
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const autreUserId = creerUtilisateur(db, { siteId: autreSite, nom: "B", prenom: "B", identifiant: "caissierb", motDePasse: "motdepasse-secret", role: "CAISSIER" }).idUser;
    const facture = db.insert(schema.facture).values({ siteId: autreSite, montantTotal: 5000, creePar: autreUserId }).returning().get();

    const initiation = await app.inject({
      method: "POST",
      url: "/api/v1/paiements-mobiles",
      headers: authHeader(token),
      payload: { idFacture: facture.idFacture, numeroTelephone: "690000000", montant: 5000, parcours: "USSD_CLIENT" },
    });
    expect(initiation.statusCode).toBe(403);

    // même en connaissant l'id d'une transaction d'un autre site (créée directement en base ici
    // pour isoler le test de la première assertion), l'actualisation doit rester bloquée.
    const transaction = db
      .insert(schema.transactionMobileMoney)
      .values({ idFacture: facture.idFacture, parcours: "USSD_CLIENT", numeroTelephone: "690000000", montant: 5000, statut: "EN_ATTENTE", dateExpiration: "2099-01-01T00:00:00.000Z" })
      .returning()
      .get();

    const actualisation = await app.inject({
      method: "POST",
      url: `/api/v1/paiements-mobiles/${transaction.idTransaction}/actualiser`,
      headers: authHeader(token),
    });
    expect(actualisation.statusCode).toBe(403);

    const consultation = await app.inject({ method: "GET", url: `/api/v1/paiements-mobiles/${transaction.idTransaction}`, headers: authHeader(token) });
    expect(consultation.statusCode).toBe(403);
  });

  // 6.6 : "EXPIRÉE : Délai de validation dépassé (OTP non saisi à temps) :
  // la transaction est annulée et doit être relancée"
  it("6.6 : une transaction dont le délai de validation est dépassé expire, même si le client ne se prononce jamais", async () => {
    const fournisseur = new FournisseurPaiementMobileFactice();
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST, fournisseurPaiementMobile: fournisseur });
    const token = await connecter(app);
    const facture = db.insert(schema.facture).values({ siteId, montantTotal: 5000, creePar: userId }).returning().get();

    const initiation = await app.inject({
      method: "POST",
      url: "/api/v1/paiements-mobiles",
      headers: authHeader(token),
      payload: { idFacture: facture.idFacture, numeroTelephone: "690000000", montant: 5000, parcours: "USSD_CLIENT" },
    });
    const idTransaction = initiation.json().idTransaction;
    db.update(schema.transactionMobileMoney)
      .set({ dateExpiration: "2020-01-01T00:00:00.000Z" })
      .where(eq(schema.transactionMobileMoney.idTransaction, idTransaction))
      .run();

    const actualisation = await app.inject({
      method: "POST",
      url: `/api/v1/paiements-mobiles/${idTransaction}/actualiser`,
      headers: authHeader(token),
    });

    expect(actualisation.json().statut).toBe("EXPIREE");
    const factureApres = db.select().from(schema.facture).where(eq(schema.facture.idFacture, facture.idFacture)).get();
    expect(factureApres?.statut).toBe("BROUILLON");
  });
});

describe("Module changement de formule / migration (7.4)", () => {
  it("migre vers une formule supérieure, facture le différentiel et journalise le changement", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const idFamilleDstv = db.select().from(schema.formule).where(eq(schema.formule.idFormule, idFormule)).get()!.idFamille;
    const idFormuleSuperieure = db
      .insert(schema.formule)
      .values({ idFamille: idFamilleDstv, libelle: "PREMIUM", prix: 28000, rang: 5 })
      .returning()
      .get().idFormule;

    const recrutement = await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: { siteId, userId, aujourdHui: "2025-11-16", abonne: { nom: "Nga", prenom: "Paul", telephone: "690000000" }, idFormule, montantEncaisse: 13000 },
    });
    const { numeroAbonnement } = recrutement.json();

    const migration = await app.inject({
      method: "POST",
      url: `/api/v1/abonnements/${numeroAbonnement}/changement-formule`,
      headers: authHeader(token),
      payload: { siteId, userId, aujourdHui: "2025-11-16", idNouvelleFormule: idFormuleSuperieure, montantEncaisse: 15000 },
    });

    expect(migration.statusCode).toBe(200);
    expect(migration.json().montantDifferentiel).toBe(15000); // 28000 - 13000
    expect(migration.json().statutFacture).toBe("VALIDEE");
  });

  // 3.2.2, 5.4.2, 7.4 : "l'historique du changement de formule (et des compléments associés) est conservé"
  it("3.2.2, 5.4.2, 7.4 : ajuste ses options lors d'une migration, au tarif différencié de la nouvelle formule", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const idFamilleDstv = db.select().from(schema.formule).where(eq(schema.formule.idFormule, idFormule)).get()!.idFamille;
    const idFormuleSuperieure = db
      .insert(schema.formule)
      .values({ idFamille: idFamilleDstv, libelle: "PREMIUM", prix: 28000, rang: 5 })
      .returning()
      .get().idFormule;
    const option = db.insert(schema.optionComplement).values({ libelle: "French Plus", prix: 13000 }).returning().get();
    db.insert(schema.formuleOptionCompat).values({ idFormule: idFormuleSuperieure, idOption: option.idOption, prixSurcharge: 6000 }).run();

    const recrutement = await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: { siteId, userId, aujourdHui: "2025-11-16", abonne: { nom: "Nga", prenom: "Paul", telephone: "690000000" }, idFormule, montantEncaisse: 13000 },
    });
    const { numeroAbonnement } = recrutement.json();

    const migration = await app.inject({
      method: "POST",
      url: `/api/v1/abonnements/${numeroAbonnement}/changement-formule`,
      headers: authHeader(token),
      payload: { siteId, userId, aujourdHui: "2025-11-16", idNouvelleFormule: idFormuleSuperieure, idsOptions: [option.idOption], montantEncaisse: 21000 },
    });

    expect(migration.statusCode).toBe(200);
    const facture = db.select().from(schema.facture).where(eq(schema.facture.idFacture, migration.json().idFacture)).get();
    expect(facture?.montantTotal).toBe(21000); // 15000 (différentiel) + 6000 (tarif différencié de l'option)
  });

  it("rejette une migration vers une formule de rang inférieur (400)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const recrutement = await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: { siteId, userId, aujourdHui: "2025-11-16", abonne: { nom: "Nga", prenom: "Paul", telephone: "690000000" }, idFormule, montantEncaisse: 13000 },
    });
    const { numeroAbonnement } = recrutement.json();

    const idFamilleDstv = db.select().from(schema.formule).where(eq(schema.formule.idFormule, idFormule)).get()!.idFamille;
    const idFormuleInferieure = db
      .insert(schema.formule)
      .values({ idFamille: idFamilleDstv, libelle: "YANGA", prix: 5000, rang: 1 })
      .returning()
      .get().idFormule;

    const migration = await app.inject({
      method: "POST",
      url: `/api/v1/abonnements/${numeroAbonnement}/changement-formule`,
      headers: authHeader(token),
      payload: { siteId, userId, aujourdHui: "2025-11-16", idNouvelleFormule: idFormuleInferieure, montantEncaisse: 0 },
    });

    expect(migration.statusCode).toBe(400);
  });

  it("un rôle non habilité à la vente ne peut pas migrer une formule (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const recrutement = await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: { siteId, userId, aujourdHui: "2025-11-16", abonne: { nom: "Nga", prenom: "Paul", telephone: "690000000" }, idFormule, montantEncaisse: 13000 },
    });
    const { numeroAbonnement } = recrutement.json();

    creerUtilisateur(db, { siteId, nom: "Tech", prenom: "T", identifiant: "tech1", motDePasse: "motdepasse-secret", role: "TECHNICIEN_SAV" });
    const tokenTech = await connecter(app, "tech1");

    const reponse = await app.inject({
      method: "POST",
      url: `/api/v1/abonnements/${numeroAbonnement}/changement-formule`,
      headers: authHeader(tokenTech),
      payload: { siteId, userId, aujourdHui: "2025-11-16", idNouvelleFormule: idFormule, montantEncaisse: 0 },
    });
    expect(reponse.statusCode).toBe(403);
  });

  it("renvoie 404 pour un abonnement inconnu", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/abonnements/999999/changement-formule",
      headers: authHeader(token),
      payload: { siteId, userId, idNouvelleFormule: idFormule, montantEncaisse: 0 },
    });
    expect(reponse.statusCode).toBe(404);
  });
});

describe("Fiche client 360° et fusion de doublons (8.1)", () => {
  async function creerAbonneViaRecrutement(app: FastifyInstance, token: string, nom: string, telephone: string) {
    const recrutement = await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: { siteId, userId, aujourdHui: "2025-11-16", abonne: { nom, prenom: "Test", telephone }, idFormule, montantEncaisse: 13000 },
    });
    const abonnements = await app.inject({
      method: "GET",
      url: `/api/v1/abonnes?siteId=${siteId}&q=${telephone}`,
      headers: authHeader(token),
    });
    return { idAbonne: abonnements.json()[0].idAbonne as number, numeroAbonnement: recrutement.json().numeroAbonnement as number };
  }

  it("consulte la fiche 360° d'un abonné (abonnements, factures, SAV consolidés)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const { idAbonne } = await creerAbonneViaRecrutement(app, token, "Nga Ndongo", "690000000");

    const fiche = await app.inject({ method: "GET", url: `/api/v1/abonnes/${idAbonne}/fiche-360`, headers: authHeader(token) });

    expect(fiche.statusCode).toBe(200);
    expect(fiche.json().abonne.nom).toBe("Nga Ndongo");
    expect(fiche.json().abonnements).toHaveLength(1);
    expect(fiche.json().factures).toHaveLength(1);
  });

  // 2.5.1 : "Comptable (lecture financière)" — un rôle prédéfini dont la
  // seule raison d'être est de consulter les données financières des clients
  it("2.5.1 : un comptable consulte la recherche client, la fiche 360° et les lignes de facture (lecture financière)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const { idAbonne, numeroAbonnement } = await creerAbonneViaRecrutement(app, token, "Nga Ndongo", "690000000");
    void numeroAbonnement;
    creerUtilisateur(db, { siteId, nom: "Comptable", prenom: "C", identifiant: "compta1", motDePasse: "motdepasse-secret", role: "COMPTABLE" });
    const tokenComptable = await connecter(app, "compta1");

    const recherche = await app.inject({ method: "GET", url: `/api/v1/abonnes?siteId=${siteId}&q=690000000`, headers: authHeader(tokenComptable) });
    expect(recherche.statusCode).toBe(200);

    const fiche = await app.inject({ method: "GET", url: `/api/v1/abonnes/${idAbonne}/fiche-360`, headers: authHeader(tokenComptable) });
    expect(fiche.statusCode).toBe(200);
    const idFacture = fiche.json().factures[0].idFacture;

    const lignes = await app.inject({ method: "GET", url: `/api/v1/factures/${idFacture}/lignes`, headers: authHeader(tokenComptable) });
    expect(lignes.statusCode).toBe(200);
  });

  it("un comptable ne peut pas modifier une fiche client (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const { idAbonne } = await creerAbonneViaRecrutement(app, token, "Nga Ndongo", "690000000");
    creerUtilisateur(db, { siteId, nom: "Comptable", prenom: "C", identifiant: "compta1", motDePasse: "motdepasse-secret", role: "COMPTABLE" });
    const tokenComptable = await connecter(app, "compta1");

    const modification = await app.inject({
      method: "PATCH",
      url: `/api/v1/abonnes/${idAbonne}`,
      headers: authHeader(tokenComptable),
      payload: { email: "x@example.cm" },
    });

    expect(modification.statusCode).toBe(403);
  });

  it("modifie les coordonnées d'un abonné", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const { idAbonne } = await creerAbonneViaRecrutement(app, token, "Nga Ndongo", "690000000");

    const modification = await app.inject({
      method: "PATCH",
      url: `/api/v1/abonnes/${idAbonne}`,
      headers: authHeader(token),
      payload: { email: "valentin@example.cm" },
    });

    expect(modification.statusCode).toBe(200);
    expect(modification.json().email).toBe("valentin@example.cm");
  });

  // 6.3, 14.2 : "non modifiable après création sans droit administrateur"
  it("un administrateur peut modifier l'apporteur d'affaires d'un abonné", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");
    const { idAbonne } = await creerAbonneViaRecrutement(app, tokenAdmin, "Nga Ndongo", "690000000");
    const apporteur = db.insert(schema.sousDistributeur).values({ nom: "Jean Apporteur" }).returning().get();

    const modification = await app.inject({
      method: "PATCH",
      url: `/api/v1/abonnes/${idAbonne}`,
      headers: authHeader(tokenAdmin),
      payload: { apporteurId: apporteur.idApporteur },
    });

    expect(modification.statusCode).toBe(200);
    expect(modification.json().apporteurId).toBe(apporteur.idApporteur);
  });

  it("un caissier ne peut pas modifier l'apporteur d'affaires d'un abonné (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const { idAbonne } = await creerAbonneViaRecrutement(app, token, "Nga Ndongo", "690000000");
    const apporteur = db.insert(schema.sousDistributeur).values({ nom: "Jean Apporteur" }).returning().get();

    const modification = await app.inject({
      method: "PATCH",
      url: `/api/v1/abonnes/${idAbonne}`,
      headers: authHeader(token),
      payload: { apporteurId: apporteur.idApporteur },
    });

    expect(modification.statusCode).toBe(403);
  });

  it("un administrateur fusionne deux fiches doublons, l'historique du doublon est conservé", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");
    const { idAbonne: idPrincipal } = await creerAbonneViaRecrutement(app, tokenAdmin, "Nga Ndongo", "690000000");
    const { idAbonne: idDoublon } = await creerAbonneViaRecrutement(app, tokenAdmin, "Nga N.", "690000001");

    const fusion = await app.inject({
      method: "POST",
      url: "/api/v1/abonnes/fusion",
      headers: authHeader(tokenAdmin),
      payload: { idAbonnePrincipal: idPrincipal, idAbonneDoublon: idDoublon, userId },
    });
    expect(fusion.statusCode).toBe(200);

    const fiche = await app.inject({ method: "GET", url: `/api/v1/abonnes/${idPrincipal}/fiche-360`, headers: authHeader(tokenAdmin) });
    expect(fiche.json().abonnements).toHaveLength(2); // les deux abonnements sont désormais rattachés au principal

    const doublonSupprime = await app.inject({ method: "GET", url: `/api/v1/abonnes/${idDoublon}`, headers: authHeader(tokenAdmin) });
    expect(doublonSupprime.statusCode).toBe(404);
  });

  it("un caissier ne peut pas fusionner des doublons (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const { idAbonne: idPrincipal } = await creerAbonneViaRecrutement(app, token, "Nga Ndongo", "690000000");
    const { idAbonne: idDoublon } = await creerAbonneViaRecrutement(app, token, "Nga N.", "690000001");

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/abonnes/fusion",
      headers: authHeader(token),
      payload: { idAbonnePrincipal: idPrincipal, idAbonneDoublon: idDoublon, userId },
    });
    expect(reponse.statusCode).toBe(403);
  });

  it("renvoie 404 pour une fiche 360° d'un abonné inconnu", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const reponse = await app.inject({ method: "GET", url: "/api/v1/abonnes/999999/fiche-360", headers: authHeader(token) });
    expect(reponse.statusCode).toBe(404);
  });

  it("11.3 : un administrateur anonymise la fiche d'un abonné — identité effacée, historique conservé", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");
    const { idAbonne } = await creerAbonneViaRecrutement(app, tokenAdmin, "Nga Ndongo", "690000000");

    const reponse = await app.inject({
      method: "POST",
      url: `/api/v1/abonnes/${idAbonne}/anonymiser`,
      headers: authHeader(tokenAdmin),
      payload: { userId },
    });

    expect(reponse.statusCode).toBe(200);
    expect(reponse.json().nom).not.toBe("Nga Ndongo");

    const fiche = await app.inject({ method: "GET", url: `/api/v1/abonnes/${idAbonne}/fiche-360`, headers: authHeader(tokenAdmin) });
    expect(fiche.json().abonnements).toHaveLength(1);
    expect(fiche.json().factures).toHaveLength(1);
  });

  it("11.3 : un gérant ne peut pas anonymiser une fiche abonné, réservé à l'administrateur (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Gerant", prenom: "G", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
    const tokenGerant = await connecter(app, "gerant1");
    const { idAbonne } = await creerAbonneViaRecrutement(app, tokenGerant, "Nga Ndongo", "690000000");

    const reponse = await app.inject({
      method: "POST",
      url: `/api/v1/abonnes/${idAbonne}/anonymiser`,
      headers: authHeader(tokenGerant),
      payload: { userId },
    });

    expect(reponse.statusCode).toBe(403);
  });

  // 2.5.2 : contrairement à la recherche (cloisonnée par le siteId de
  // l'appelant), les routes par idAbonne ne vérifiaient pas du tout le site
  // de l'abonné ciblé — la fiche 360° expose pourtant tout l'historique
  // financier (factures, paiements, solde), la plus sensible des quatre.
  it("refuse la fiche, la fiche 360°, la modification et l'anonymisation d'un abonné d'un autre site (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const abonneAutreSite = db
      .insert(schema.abonne)
      .values({ siteId: autreSite, nom: "SecretSiteB", prenom: "X", telephone: "699999999" })
      .returning()
      .get();

    // 2.5.2 : ADMINISTRATEUR reste exempté (enterprise-wide), comme partout
    // ailleurs — ce test utilise donc un gérant pour vérifier la restriction
    creerUtilisateur(db, { siteId, nom: "Gerant", prenom: "G", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
    const tokenGerant = await connecter(app, "gerant1");

    const ficheGerant = await app.inject({
      method: "GET",
      url: `/api/v1/abonnes/${abonneAutreSite.idAbonne}`,
      headers: authHeader(tokenGerant),
    });
    expect(ficheGerant.statusCode).toBe(403);

    const fiche360 = await app.inject({
      method: "GET",
      url: `/api/v1/abonnes/${abonneAutreSite.idAbonne}/fiche-360`,
      headers: authHeader(tokenGerant),
    });
    expect(fiche360.statusCode).toBe(403);

    const modification = await app.inject({
      method: "PATCH",
      url: `/api/v1/abonnes/${abonneAutreSite.idAbonne}`,
      headers: authHeader(tokenGerant),
      payload: { email: "x@example.cm" },
    });
    expect(modification.statusCode).toBe(403);

    const anonymisation = await app.inject({
      method: "POST",
      url: `/api/v1/abonnes/${abonneAutreSite.idAbonne}/anonymiser`,
      headers: authHeader(tokenAdmin),
      payload: { userId },
    });
    // l'anonymisation est réservée à l'Administrateur, qui reste exempté du
    // cloisonnement (comme pour la modification de produit/stock) : elle
    // aboutit donc normalement ici, contrairement aux trois vérifications ci-dessus
    expect(anonymisation.statusCode).toBe(200);
  });
});

describe("Tableau de bord de pilotage (8.6, 9.3)", () => {
  it("un administrateur consulte les indicateurs, l'évolution du CA, la valorisation, les encaissements et les commissions", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const token = await connecter(app, "admin1");
    const aujourdHui = jourDouala();

    await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: { siteId, userId, aujourdHui, abonne: { nom: "Nga", prenom: "Paul", telephone: "690000000" }, idFormule, montantEncaisse: 13000 },
    });

    const indicateurs = await app.inject({
      method: "GET",
      url: `/api/v1/tableau-bord/indicateurs?siteId=${siteId}&aujourdHui=${aujourdHui}`,
      headers: authHeader(token),
    });
    expect(indicateurs.statusCode).toBe(200);
    expect(indicateurs.json().chiffreAffairesJour).toBe(13000);

    const evolution = await app.inject({
      method: "GET",
      url: `/api/v1/tableau-bord/evolution-ca?siteId=${siteId}&aujourdHui=${aujourdHui}&jours=7`,
      headers: authHeader(token),
    });
    expect(evolution.statusCode).toBe(200);
    expect(evolution.json()).toHaveLength(7);

    const valorisation = await app.inject({ method: "GET", url: `/api/v1/tableau-bord/valorisation-stock?siteId=${siteId}`, headers: authHeader(token) });
    expect(valorisation.statusCode).toBe(200);

    const encaissements = await app.inject({
      method: "GET",
      url: `/api/v1/tableau-bord/encaissements-jour?siteId=${siteId}&aujourdHui=${aujourdHui}`,
      headers: authHeader(token),
    });
    expect(encaissements.statusCode).toBe(200);
    expect(encaissements.json().find((v: { mode: string }) => v.mode === "CASH").total).toBe(13000);

    const commissions = await app.inject({ method: "GET", url: `/api/v1/tableau-bord/commissions-canalplus?siteId=${siteId}`, headers: authHeader(token) });
    expect(commissions.statusCode).toBe(200);
  });

  // 8.6 : "Suivi des apporteurs d'affaires — Chiffre d'affaires et commissions générés par chaque apporteur"
  it("8.6 : consolide le CA d'un apporteur sur le tableau de bord de pilotage", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const token = await connecter(app, "admin1");
    const apporteur = (
      await app.inject({ method: "POST", url: "/api/v1/apporteurs", headers: authHeader(token), payload: { nom: "Jean Apporteur" } })
    ).json();

    await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: {
        siteId,
        userId,
        aujourdHui: "2025-11-16",
        abonne: { nom: "Nga", prenom: "Paul", telephone: "690000000" },
        idFormule,
        montantEncaisse: 13000,
        apporteurId: apporteur.idApporteur,
      },
    });

    const reponse = await app.inject({ method: "GET", url: "/api/v1/tableau-bord/apporteurs", headers: authHeader(token) });

    expect(reponse.statusCode).toBe(200);
    expect(reponse.json()).toHaveLength(1);
    expect(reponse.json()[0].nom).toBe("Jean Apporteur");
    expect(reponse.json()[0].chiffreAffaires).toBe(13000);
  });

  // 8.6 : "Chiffre d'affaires — par famille d'activité (produits, abonnements TV, streaming, SAV)"
  it("8.6 : ventile le CA du jour par famille d'activité", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const token = await connecter(app, "admin1");
    const aujourdHui = jourDouala();

    await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: { siteId, userId, aujourdHui, abonne: { nom: "Nga", prenom: "Paul", telephone: "690000000" }, idFormule, montantEncaisse: 13000 },
    });

    const reponse = await app.inject({
      method: "GET",
      url: `/api/v1/tableau-bord/ventilation-ca?siteId=${siteId}&aujourdHui=${aujourdHui}`,
      headers: authHeader(token),
    });

    expect(reponse.statusCode).toBe(200);
    expect(reponse.json()).toContainEqual({ libelle: "DSTV", montant: 13000 });
  });

  // 6.1, 8.6 : "Marge / rentabilité — consolidée... par famille et par article"
  it("6.1, 8.6 : ventile la marge du jour par article", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const token = await connecter(app, "admin1");
    const aujourdHui = jourDouala();
    const produit = db
      .insert(schema.produit)
      .values({ siteId, type: "BIEN", libelle: "Câble HDMI", prixVente: 2000, coutRevient: 1000, margeType: "VALEUR", margeValeur: 500 })
      .returning()
      .get();

    await app.inject({
      method: "POST",
      url: "/api/v1/ventes",
      headers: authHeader(token),
      payload: { siteId, userId, lignes: [{ idProduit: produit.idProduit, quantite: 3 }], montantEncaisse: 6000 },
    });

    const reponse = await app.inject({
      method: "GET",
      url: `/api/v1/tableau-bord/marge-par-article?siteId=${siteId}&aujourdHui=${aujourdHui}`,
      headers: authHeader(token),
    });

    expect(reponse.statusCode).toBe(200);
    expect(reponse.json()).toContainEqual({ idProduit: produit.idProduit, libelle: "Câble HDMI", quantiteVendue: 3, margeEstimee: 3000 });
  });

  // 9.3 : courbe d'évolution du CA "filtrable... par famille d'activité"
  it("9.3 : filtre la courbe d'évolution du CA par famille d'activité", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const token = await connecter(app, "admin1");
    const aujourdHui = jourDouala();

    await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: { siteId, userId, aujourdHui, abonne: { nom: "Nga", prenom: "Paul", telephone: "690000000" }, idFormule, montantEncaisse: 13000 },
    });

    const filtree = await app.inject({
      method: "GET",
      url: `/api/v1/tableau-bord/evolution-ca?siteId=${siteId}&aujourdHui=${aujourdHui}&jours=1&libelleFamille=DSTV`,
      headers: authHeader(token),
    });
    expect(filtree.statusCode).toBe(200);
    expect(filtree.json()[0].montant).toBe(13000);

    const autreFamille = await app.inject({
      method: "GET",
      url: `/api/v1/tableau-bord/evolution-ca?siteId=${siteId}&aujourdHui=${aujourdHui}&jours=1&libelleFamille=Produits+%26+Services`,
      headers: authHeader(token),
    });
    expect(autreFamille.json()[0].montant).toBe(0);
  });

  it("un caissier n'a pas accès au tableau de bord de pilotage (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const aujourdHui = jourDouala();

    const reponse = await app.inject({
      method: "GET",
      url: `/api/v1/tableau-bord/indicateurs?siteId=${siteId}&aujourdHui=${aujourdHui}`,
      headers: authHeader(token),
    });
    expect(reponse.statusCode).toBe(403);
  });

  // 2.5.2 : le siteId transmis en paramètre est ignoré — toujours celui de l'appelant
  it("ignore un siteId d'un autre site transmis en paramètre sur tous les indicateurs de pilotage", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const token = await connecter(app, "admin1");
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const autreUserId = creerUtilisateur(db, { siteId: autreSite, nom: "B", prenom: "B", identifiant: "bsite", motDePasse: "motdepasse-secret", role: "CAISSIER" }).idUser;
    const aujourdHui = jourDouala();
    const facture = db.insert(schema.facture).values({ siteId: autreSite, statut: "VALIDEE", montantTotal: 99000, creePar: autreUserId }).returning().get();
    db.insert(schema.paiement).values({ idFacture: facture.idFacture, mode: "CASH", montant: 99000, utilisateurId: autreUserId }).run();

    const indicateurs = await app.inject({
      method: "GET",
      url: `/api/v1/tableau-bord/indicateurs?siteId=${autreSite}&aujourdHui=${aujourdHui}`,
      headers: authHeader(token),
    });
    expect(indicateurs.statusCode).toBe(200);
    expect(indicateurs.json().chiffreAffairesJour).toBe(0);

    const encaissements = await app.inject({
      method: "GET",
      url: `/api/v1/tableau-bord/encaissements-jour?siteId=${autreSite}&aujourdHui=${aujourdHui}`,
      headers: authHeader(token),
    });
    expect(encaissements.statusCode).toBe(200);
    expect(encaissements.json().find((v: { mode: string }) => v.mode === "CASH")?.total ?? 0).toBe(0);

    const ventilation = await app.inject({
      method: "GET",
      url: `/api/v1/tableau-bord/ventilation-ca?siteId=${autreSite}&aujourdHui=${aujourdHui}`,
      headers: authHeader(token),
    });
    expect(ventilation.statusCode).toBe(200);
    expect(ventilation.json()).toEqual([]);
  });
});

describe("Licence logicielle mode local (10.4)", () => {
  it("10.4 : une installation fraîche est en état ACTIVE", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const reponse = await app.inject({ method: "GET", url: "/api/v1/licence/etat", headers: authHeader(token) });

    expect(reponse.statusCode).toBe(200);
    expect(reponse.json().etat).toBe("ACTIVE");
    expect(reponse.json().palier).toBe("ESSENTIEL");
  });

  it("10.4 : la revalidation manuelle avance la date de dernière revalidation réussie", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const reponse = await app.inject({ method: "POST", url: "/api/v1/licence/revalider", headers: authHeader(token) });

    expect(reponse.statusCode).toBe(200);
    expect(reponse.json().derniereRevalidationReussie.slice(0, 10)).toBe(new Date().toISOString().slice(0, 10));
  });

  it("10.4 : au-delà du délai de grâce hors ligne, les routes d'écriture sont bloquées (403) mais la lecture et la revalidation restent disponibles", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const token = await connecter(app, "admin1");

    // force une dernière revalidation il y a 30 jours (> 21 j de grâce)
    await app.inject({ method: "POST", url: "/api/v1/licence/revalider", headers: authHeader(token) });
    const ilYA30Jours = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    db.update(schema.licence).set({ derniereRevalidationReussie: ilYA30Jours }).run();

    const aujourdHui = jourDouala();
    const ecriture = await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: { siteId, userId, aujourdHui, abonne: { nom: "Nga", prenom: "Paul", telephone: "690000000" }, idFormule, montantEncaisse: 13000 },
    });
    expect(ecriture.statusCode).toBe(403);

    const lecture = await app.inject({ method: "GET", url: `/api/v1/tableau-bord/indicateurs?siteId=${siteId}&aujourdHui=${aujourdHui}`, headers: authHeader(token) });
    expect(lecture.statusCode).toBe(200);

    const revalidation = await app.inject({ method: "POST", url: "/api/v1/licence/revalider", headers: authHeader(token) });
    expect(revalidation.statusCode).toBe(200);
    expect(revalidation.json().etat).toBe("ACTIVE");
  });
});

describe("Module gestion des utilisateurs, rôles et sites (8.7)", () => {
  async function connecterAdmin(app: FastifyInstance) {
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    return connecter(app, "admin1");
  }

  it("un administrateur crée un compte, le liste puis désactive et change son rôle", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const tokenAdmin = await connecterAdmin(app);

    const creation = await app.inject({
      method: "POST",
      url: "/api/v1/utilisateurs",
      headers: authHeader(tokenAdmin),
      payload: { nom: "Nga", prenom: "Valentin", identifiant: "vnga", motDePasse: "motdepasse-secret", role: "CAISSIER" },
    });
    expect(creation.statusCode).toBe(201);
    expect(creation.json()).not.toHaveProperty("motDePasseHash");
    const idNouveau = creation.json().idUser;

    const liste = await app.inject({ method: "GET", url: "/api/v1/utilisateurs", headers: authHeader(tokenAdmin) });
    expect(liste.statusCode).toBe(200);
    // le caissier créé au beforeEach + l'admin connecté + le nouveau compte
    expect(liste.json()).toHaveLength(3);

    const modification = await app.inject({
      method: "PATCH",
      url: `/api/v1/utilisateurs/${idNouveau}`,
      headers: authHeader(tokenAdmin),
      payload: { actif: false, role: "GERANT" },
    });
    expect(modification.statusCode).toBe(200);
    expect(modification.json().actif).toBe(0);
    expect(modification.json().role).toBe("GERANT");
  });

  // 8.7, 11.2 : aucun moyen n'existait de changer le mot de passe d'un
  // compte existant — un employé qui l'oublie doit pouvoir en recevoir un
  // nouveau sans que son compte (et son historique) soit recréé
  // 5 hachages de mot de passe (volontairement lents) : au-delà des 5 s par défaut quand la suite complète occupe la machine
  it("un administrateur réinitialise le mot de passe d'un compte, qui peut alors se connecter avec le nouveau", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const tokenAdmin = await connecterAdmin(app);

    const creation = await app.inject({
      method: "POST",
      url: "/api/v1/utilisateurs",
      headers: authHeader(tokenAdmin),
      payload: { nom: "Nga", prenom: "Valentin", identifiant: "vnga", motDePasse: "ancien-motdepasse", role: "CAISSIER" },
    });
    const idNouveau = creation.json().idUser;

    const reinitialisation = await app.inject({
      method: "POST",
      url: `/api/v1/utilisateurs/${idNouveau}/mot-de-passe`,
      headers: authHeader(tokenAdmin),
      payload: { motDePasse: "nouveau-motdepasse" },
    });
    expect(reinitialisation.statusCode).toBe(200);
    expect(reinitialisation.json()).not.toHaveProperty("motDePasseHash");

    const ancienEchoue = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { identifiant: "vnga", motDePasse: "ancien-motdepasse" } });
    expect(ancienEchoue.statusCode).toBe(401);

    const nouveauReussit = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { identifiant: "vnga", motDePasse: "nouveau-motdepasse" } });
    expect(nouveauReussit.statusCode).toBe(200);
  }, 20_000);

  it("un caissier ne peut pas réinitialiser un mot de passe (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const tokenAdmin = await connecterAdmin(app);
    const tokenCaissier = await connecter(app);
    const idCible = (
      await app.inject({
        method: "POST",
        url: "/api/v1/utilisateurs",
        headers: authHeader(tokenAdmin),
        payload: { nom: "Nga", prenom: "Valentin", identifiant: "vnga", motDePasse: "ancien-motdepasse", role: "CAISSIER" },
      })
    ).json().idUser;

    const reponse = await app.inject({
      method: "POST",
      url: `/api/v1/utilisateurs/${idCible}/mot-de-passe`,
      headers: authHeader(tokenCaissier),
      payload: { motDePasse: "nouveau-motdepasse" },
    });
    expect(reponse.statusCode).toBe(403);
  });

  it("11.2, 8.8 : un administrateur configure une politique de mot de passe stricte, appliquée aux créations de compte suivantes", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const tokenAdmin = await connecterAdmin(app);

    const politique = await app.inject({
      method: "PATCH",
      url: "/api/v1/entreprise",
      headers: authHeader(tokenAdmin),
      payload: { politiqueMdpLongueurMin: 12, politiqueMdpExigerMajuscule: true, politiqueMdpExigerChiffre: true },
    });
    expect(politique.statusCode).toBe(200);
    expect(politique.json().politiqueMdpLongueurMin).toBe(12);

    const refusee = await app.inject({
      method: "POST",
      url: "/api/v1/utilisateurs",
      headers: authHeader(tokenAdmin),
      payload: { nom: "Nga", prenom: "Valentin", identifiant: "vnga", motDePasse: "tropcourt", role: "CAISSIER" },
    });
    expect(refusee.statusCode).toBe(400);
    expect(refusee.json().erreur).toMatch(/12 caractères/);

    const acceptee = await app.inject({
      method: "POST",
      url: "/api/v1/utilisateurs",
      headers: authHeader(tokenAdmin),
      payload: { nom: "Nga", prenom: "Valentin", identifiant: "vnga", motDePasse: "Motdepasse123", role: "CAISSIER" },
    });
    expect(acceptee.statusCode).toBe(201);
  });

  it("un caissier ne peut ni lister ni créer de compte (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const tokenCaissier = await connecter(app);

    const liste = await app.inject({ method: "GET", url: "/api/v1/utilisateurs", headers: authHeader(tokenCaissier) });
    expect(liste.statusCode).toBe(403);

    const creation = await app.inject({
      method: "POST",
      url: "/api/v1/utilisateurs",
      headers: authHeader(tokenCaissier),
      payload: { nom: "X", prenom: "Y", identifiant: "xy", motDePasse: "motdepasse-secret", role: "CAISSIER" },
    });
    expect(creation.statusCode).toBe(403);
  });

  it("un administrateur ne peut pas désactiver son propre compte (400)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const tokenAdmin = await connecterAdmin(app);
    const idAdmin = (await app.inject({ method: "GET", url: "/api/v1/utilisateurs", headers: authHeader(tokenAdmin) }))
      .json()
      .find((u: { identifiant: string }) => u.identifiant === "admin1").idUser;

    const reponse = await app.inject({
      method: "PATCH",
      url: `/api/v1/utilisateurs/${idAdmin}`,
      headers: authHeader(tokenAdmin),
      payload: { actif: false },
    });

    expect(reponse.statusCode).toBe(400);
  });

  // 2.5.1 : même garde-fou que l'auto-désactivation — se rétrograder soi-même
  // (constaté en test grandeur nature) laisserait l'application sans compte
  // habilité à administrer, sans autre issue qu'une intervention en base.
  it("un administrateur ne peut pas retirer son propre rôle d'administrateur (400)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const tokenAdmin = await connecterAdmin(app);
    const idAdmin = (await app.inject({ method: "GET", url: "/api/v1/utilisateurs", headers: authHeader(tokenAdmin) }))
      .json()
      .find((u: { identifiant: string }) => u.identifiant === "admin1").idUser;

    const reponse = await app.inject({
      method: "PATCH",
      url: `/api/v1/utilisateurs/${idAdmin}`,
      headers: authHeader(tokenAdmin),
      payload: { role: "CAISSIER" },
    });

    expect(reponse.statusCode).toBe(400);
    const utilisateur = db.select().from(schema.utilisateur).where(eq(schema.utilisateur.idUser, idAdmin)).get();
    expect(utilisateur?.role).toBe("ADMINISTRATEUR");
  });

  it("renvoie 404 pour un utilisateur inconnu", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const tokenAdmin = await connecterAdmin(app);

    const reponse = await app.inject({
      method: "PATCH",
      url: "/api/v1/utilisateurs/999999",
      headers: authHeader(tokenAdmin),
      payload: { actif: false },
    });

    expect(reponse.statusCode).toBe(404);
  });

  it("un administrateur crée un site et le liste parmi ceux de son entreprise", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const tokenAdmin = await connecterAdmin(app);

    const creation = await app.inject({
      method: "POST",
      url: "/api/v1/sites",
      headers: authHeader(tokenAdmin),
      payload: { nom: "Site Bonamoussadi", adresse: "Douala" },
    });
    expect(creation.statusCode).toBe(201);

    const liste = await app.inject({ method: "GET", url: "/api/v1/sites", headers: authHeader(tokenAdmin) });
    expect(liste.statusCode).toBe(200);
    expect(liste.json().map((s: { nom: string }) => s.nom)).toContain("Site Bonamoussadi");
    expect(liste.json()).toHaveLength(2);

    const idNouveauSite = creation.json().idSite;
    const modification = await app.inject({
      method: "PATCH",
      url: `/api/v1/sites/${idNouveauSite}`,
      headers: authHeader(tokenAdmin),
      payload: { adresse: "Nouvelle adresse" },
    });
    expect(modification.statusCode).toBe(200);
    expect(modification.json().adresse).toBe("Nouvelle adresse");
  });

  it("journalise et consulte l'audit d'une fusion de doublons, filtrable par table cible", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const tokenAdmin = await connecterAdmin(app);

    async function creerAbonneViaRecrutement(telephone: string) {
      await app.inject({
        method: "POST",
        url: "/api/v1/recrutements",
        headers: authHeader(tokenAdmin),
        payload: { siteId, userId, aujourdHui: "2025-11-16", abonne: { nom: "Nga", prenom: "Paul", telephone }, idFormule, montantEncaisse: 13000 },
      });
      const abonnes = await app.inject({ method: "GET", url: `/api/v1/abonnes?siteId=${siteId}&q=${telephone}`, headers: authHeader(tokenAdmin) });
      return abonnes.json()[0].idAbonne as number;
    }

    const idPrincipal = await creerAbonneViaRecrutement("690000000");
    const idDoublon = await creerAbonneViaRecrutement("690000001");

    const fusion = await app.inject({
      method: "POST",
      url: "/api/v1/abonnes/fusion",
      headers: authHeader(tokenAdmin),
      payload: { idAbonnePrincipal: idPrincipal, idAbonneDoublon: idDoublon, userId },
    });
    expect(fusion.statusCode).toBe(200);

    const journal = await app.inject({ method: "GET", url: "/api/v1/audit", headers: authHeader(tokenAdmin) });
    expect(journal.statusCode).toBe(200);
    expect(journal.json().length).toBeGreaterThanOrEqual(1);
    expect(journal.json()[0].tableCible).toBe("abonne");

    const journalFiltre = await app.inject({ method: "GET", url: "/api/v1/audit?tableCible=produit", headers: authHeader(tokenAdmin) });
    expect(journalFiltre.statusCode).toBe(200);
    expect(journalFiltre.json()).toHaveLength(0);
  });

  // 11.5 : "création/désactivation d'utilisateur" — action sensible à journaliser
  it("journalise la création puis la désactivation d'un compte utilisateur, avec l'administrateur auteur", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const tokenAdmin = await connecterAdmin(app);

    const creation = await app.inject({
      method: "POST",
      url: "/api/v1/utilisateurs",
      headers: authHeader(tokenAdmin),
      payload: { siteId, nom: "Nga", prenom: "Valentin", identifiant: "vnga", motDePasse: "motdepasse-secret", role: "CAISSIER" },
    });
    expect(creation.statusCode).toBe(201);
    const idNouveauCompte = creation.json().idUser as number;

    await app.inject({
      method: "PATCH",
      url: `/api/v1/utilisateurs/${idNouveauCompte}`,
      headers: authHeader(tokenAdmin),
      payload: { actif: false },
    });

    const journal = await app.inject({ method: "GET", url: "/api/v1/audit?tableCible=utilisateur", headers: authHeader(tokenAdmin) });
    expect(journal.statusCode).toBe(200);
    const evenements = journal.json() as { action: string; idCible: string }[];
    expect(evenements.filter((e) => e.idCible === String(idNouveauCompte)).map((e) => e.action).sort()).toEqual(["CREATION", "MODIFICATION"]);
  });

  it("un caissier ne peut pas consulter le journal d'audit ni gérer les sites (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const tokenCaissier = await connecter(app);

    const audit = await app.inject({ method: "GET", url: "/api/v1/audit", headers: authHeader(tokenCaissier) });
    expect(audit.statusCode).toBe(403);

    const sites = await app.inject({ method: "GET", url: "/api/v1/sites", headers: authHeader(tokenCaissier) });
    expect(sites.statusCode).toBe(403);
  });
});

describe("Back-office catalogue : familles, formules, options (8.8)", () => {
  it("un administrateur crée une famille, une formule puis la modifie ; le catalogue de vente reflète le changement", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");

    const famille = await app.inject({
      method: "POST",
      url: "/api/v1/catalogue/familles",
      headers: authHeader(tokenAdmin),
      payload: { libelle: "MOREPLEX" },
    });
    expect(famille.statusCode).toBe(201);

    const formule = await app.inject({
      method: "POST",
      url: "/api/v1/catalogue/formules",
      headers: authHeader(tokenAdmin),
      payload: { idFamille: famille.json().idFamille, libelle: "ESSENTIEL", prix: 4000, rang: 1 },
    });
    expect(formule.statusCode).toBe(201);

    const catalogue = await app.inject({ method: "GET", url: "/api/v1/catalogue", headers: authHeader(tokenAdmin) });
    expect(catalogue.json().find((f: { libelle: string }) => f.libelle === "MOREPLEX").formules).toHaveLength(1);

    const modification = await app.inject({
      method: "PATCH",
      url: `/api/v1/catalogue/formules/${formule.json().idFormule}`,
      headers: authHeader(tokenAdmin),
      payload: { prix: 4500, actif: false },
    });
    expect(modification.statusCode).toBe(200);
    expect(modification.json().prix).toBe(4500);

    const catalogueApres = await app.inject({ method: "GET", url: "/api/v1/catalogue", headers: authHeader(tokenAdmin) });
    expect(catalogueApres.json().find((f: { libelle: string }) => f.libelle === "MOREPLEX").formules).toHaveLength(0);

    // le back-office, lui, continue de voir la formule désactivée
    const formulesBackOffice = await app.inject({
      method: "GET",
      url: `/api/v1/catalogue/formules?idFamille=${famille.json().idFamille}`,
      headers: authHeader(tokenAdmin),
    });
    expect(formulesBackOffice.statusCode).toBe(200);
    expect(formulesBackOffice.json()).toHaveLength(1);
    expect(formulesBackOffice.json()[0].actif).toBe(0);
  });

  it("crée une option, la lie à une formule avec un prix de surcharge, puis la délie", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");

    const option = await app.inject({
      method: "POST",
      url: "/api/v1/catalogue/options",
      headers: authHeader(tokenAdmin),
      payload: { libelle: "Bouquet Sport+", prix: 2000 },
    });
    expect(option.statusCode).toBe(201);

    const compat = await app.inject({
      method: "POST",
      url: "/api/v1/catalogue/options/compat",
      headers: authHeader(tokenAdmin),
      payload: { idFormule, idOption: option.json().idOption, prixSurcharge: 2500 },
    });
    expect(compat.statusCode).toBe(200);

    const liste = await app.inject({ method: "GET", url: "/api/v1/catalogue/options", headers: authHeader(tokenAdmin) });
    expect(liste.json()[0].formulesCompatibles).toEqual([{ idFormule, prixSurcharge: 2500 }]);

    const suppression = await app.inject({
      method: "DELETE",
      url: `/api/v1/catalogue/options/${option.json().idOption}/compat/${idFormule}`,
      headers: authHeader(tokenAdmin),
    });
    expect(suppression.statusCode).toBe(204);

    const listeApres = await app.inject({ method: "GET", url: "/api/v1/catalogue/options", headers: authHeader(tokenAdmin) });
    expect(listeApres.json()[0].formulesCompatibles).toHaveLength(0);
  });

  it("un caissier ne peut ni créer de famille, ni de formule, ni d'option (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const famille = await app.inject({ method: "POST", url: "/api/v1/catalogue/familles", headers: authHeader(token), payload: { libelle: "X" } });
    expect(famille.statusCode).toBe(403);

    const formule = await app.inject({
      method: "POST",
      url: "/api/v1/catalogue/formules",
      headers: authHeader(token),
      payload: { idFamille: 1, libelle: "X", prix: 1000, rang: 1 },
    });
    expect(formule.statusCode).toBe(403);

    const option = await app.inject({ method: "POST", url: "/api/v1/catalogue/options", headers: authHeader(token), payload: { libelle: "X", prix: 1000 } });
    expect(option.statusCode).toBe(403);
  });

  it("renvoie 404 pour la modification d'une formule inconnue", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");

    const reponse = await app.inject({
      method: "PATCH",
      url: "/api/v1/catalogue/formules/999999",
      headers: authHeader(tokenAdmin),
      payload: { prix: 1000 },
    });

    expect(reponse.statusCode).toBe(404);
  });
});

describe("Back-office catalogue : règles de prix dynamique des kits (5.1.1, 8.8)", () => {
  it("un administrateur crée un kit à différentiel, le modifie, et le catalogue de vente reflète le changement", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");
    const famille = db.insert(schema.familleAbonnement).values({ libelle: "STARTIMES" }).returning().get();
    const compaq = db.insert(schema.formule).values({ idFamille: famille.idFamille, libelle: "COMPAQ", prix: 13000, rang: 3 }).returning().get();

    const creation = await app.inject({
      method: "POST",
      url: "/api/v1/catalogue/kits",
      headers: authHeader(tokenAdmin),
      payload: { idFamille: famille.idFamille, libelle: "KIT DSTV COMPAQ", reglePrix: "PRIX_KIT_FIXE_PAR_DIFFERENTIEL", idFormuleReference: compaq.idFormule, prixKitReference: 55000 },
    });
    expect(creation.statusCode).toBe(201);
    const idKit = creation.json().idKit;

    const catalogue = await app.inject({ method: "GET", url: "/api/v1/catalogue", headers: authHeader(tokenAdmin) });
    const kitVente = catalogue.json().find((f: { idFamille: number }) => f.idFamille === famille.idFamille).kits[0];
    expect(kitVente.reglePrix).toBe("PRIX_KIT_FIXE_PAR_DIFFERENTIEL");
    expect(kitVente.prixKitReference).toBe(55000);

    const modification = await app.inject({
      method: "PATCH",
      url: `/api/v1/catalogue/kits/${idKit}`,
      headers: authHeader(tokenAdmin),
      payload: { prixKitReference: 58000 },
    });
    expect(modification.statusCode).toBe(200);
    expect(modification.json().prixKitReference).toBe(58000);

    const listeBackOffice = await app.inject({ method: "GET", url: `/api/v1/catalogue/kits?idFamille=${famille.idFamille}`, headers: authHeader(tokenAdmin) });
    expect(listeBackOffice.statusCode).toBe(200);
    expect(listeBackOffice.json()).toHaveLength(1);
  });

  it("définit puis retire un prix décodeur par formule sur un kit à prix variable", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");
    const famille = db.insert(schema.familleAbonnement).values({ libelle: "CANAL+" }).returning().get();
    const evasion = db.insert(schema.formule).values({ idFamille: famille.idFamille, libelle: "EVASION", prix: 10500, rang: 2 }).returning().get();
    const kit = (
      await app.inject({
        method: "POST",
        url: "/api/v1/catalogue/kits",
        headers: authHeader(tokenAdmin),
        payload: { idFamille: famille.idFamille, libelle: "KIT CANAL+ GLOBALZ", reglePrix: "PRIX_DECODEUR_VARIABLE_SELON_FORMULE" },
      })
    ).json();

    const definition = await app.inject({
      method: "POST",
      url: "/api/v1/catalogue/kits/prix-decodeur",
      headers: authHeader(tokenAdmin),
      payload: { idKit: kit.idKit, idFormule: evasion.idFormule, prixDecodeur: 5000 },
    });
    expect(definition.statusCode).toBe(200);

    const catalogue = await app.inject({ method: "GET", url: "/api/v1/catalogue", headers: authHeader(tokenAdmin) });
    const kitVente = catalogue.json().find((f: { idFamille: number }) => f.idFamille === famille.idFamille).kits[0];
    expect(kitVente.prixDecodeurParFormule[evasion.idFormule]).toBe(5000);

    const suppression = await app.inject({
      method: "DELETE",
      url: `/api/v1/catalogue/kits/${kit.idKit}/prix-decodeur/${evasion.idFormule}`,
      headers: authHeader(tokenAdmin),
    });
    expect(suppression.statusCode).toBe(204);

    const catalogueApres = await app.inject({ method: "GET", url: "/api/v1/catalogue", headers: authHeader(tokenAdmin) });
    const kitApres = catalogueApres.json().find((f: { idFamille: number }) => f.idFamille === famille.idFamille).kits[0];
    expect(kitApres.prixDecodeurParFormule[evasion.idFormule]).toBeUndefined();
  });

  it("un caissier ne peut ni créer ni modifier de kit (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const famille = db.insert(schema.familleAbonnement).values({ libelle: "MOREPLEX" }).returning().get();

    const creation = await app.inject({
      method: "POST",
      url: "/api/v1/catalogue/kits",
      headers: authHeader(token),
      payload: { idFamille: famille.idFamille, libelle: "KIT X", reglePrix: "PRIX_FIXE", prixFixe: 30000 },
    });
    expect(creation.statusCode).toBe(403);
  });

  it("renvoie 404 pour la modification d'un kit inconnu", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");

    const reponse = await app.inject({
      method: "PATCH",
      url: "/api/v1/catalogue/kits/999999",
      headers: authHeader(tokenAdmin),
      payload: { prixFixe: 1000 },
    });

    expect(reponse.statusCode).toBe(404);
  });

  it("5.1, 5.2 : définit puis retire un composant physique d'un kit, et la vente du kit décrémente son stock", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");
    const famille = db.insert(schema.familleAbonnement).values({ libelle: "CANAL+" }).returning().get();
    const formule = db.insert(schema.formule).values({ idFamille: famille.idFamille, libelle: "EVASION", prix: 10500, rang: 2 }).returning().get();
    const kit = (
      await app.inject({
        method: "POST",
        url: "/api/v1/catalogue/kits",
        headers: authHeader(tokenAdmin),
        payload: { idFamille: famille.idFamille, libelle: "KIT CANAL+ GLOBALZ", reglePrix: "PRIX_FIXE", prixFixe: 15000 },
      })
    ).json();
    const decodeur = db
      .insert(schema.produit)
      .values({ siteId, type: "BIEN", libelle: "Décodeur GLOBALZ", prixVente: 15000, suiviStock: 1, quantiteStock: 5 })
      .returning()
      .get();

    const definition = await app.inject({
      method: "POST",
      url: "/api/v1/catalogue/kits/composants",
      headers: authHeader(tokenAdmin),
      payload: { idKit: kit.idKit, idProduit: decodeur.idProduit, quantite: 1 },
    });
    expect(definition.statusCode).toBe(200);

    const composants = await app.inject({ method: "GET", url: `/api/v1/catalogue/kits/${kit.idKit}/composants`, headers: authHeader(tokenAdmin) });
    expect(composants.json()).toEqual([{ idKit: kit.idKit, idProduit: decodeur.idProduit, quantite: 1, libelle: expect.any(String), manqueIci: false }]);

    await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(tokenAdmin),
      payload: { siteId, userId, aujourdHui: "2025-11-16", abonne: { nom: "Nga", prenom: "Paul", telephone: "690000000" }, idFormule: formule.idFormule, idKit: kit.idKit, montantEncaisse: 0 },
    });
    const produitApresVente = await app.inject({ method: "GET", url: `/api/v1/produits?siteId=${siteId}`, headers: authHeader(tokenAdmin) });
    expect(produitApresVente.json().find((p: { idProduit: number }) => p.idProduit === decodeur.idProduit).quantiteStock).toBe(4);

    const suppression = await app.inject({
      method: "DELETE",
      url: `/api/v1/catalogue/kits/${kit.idKit}/composants/${decodeur.idProduit}`,
      headers: authHeader(tokenAdmin),
    });
    expect(suppression.statusCode).toBe(204);
    const composantsApres = await app.inject({ method: "GET", url: `/api/v1/catalogue/kits/${kit.idKit}/composants`, headers: authHeader(tokenAdmin) });
    expect(composantsApres.json()).toEqual([]);
  });

  // 3.2.2, 7.1 : "Décodeur/carte d'accès effectivement installés chez un abonné (numéros de série)"
  it("3.2.2, 7.1 : capture le numéro de série du matériel installé au recrutement, visible dans la fiche 360°", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const famille = db.insert(schema.familleAbonnement).values({ libelle: "CANAL+" }).returning().get();
    const formule = db.insert(schema.formule).values({ idFamille: famille.idFamille, libelle: "EVASION", prix: 10500, rang: 2 }).returning().get();
    const kit = db.insert(schema.kit).values({ idFamille: famille.idFamille, libelle: "KIT CANAL+ GLOBALZ", reglePrix: "PRIX_FIXE", prixFixe: 15000 }).returning().get();

    const recrutement = await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: {
        siteId,
        userId,
        aujourdHui: "2025-11-16",
        abonne: { nom: "Nga", prenom: "Paul", telephone: "690000000" },
        idFormule: formule.idFormule,
        idKit: kit.idKit,
        numeroSerie: "SN-001",
        montantEncaisse: 0,
      },
    });
    expect(recrutement.statusCode).toBe(201);

    const abonnes = await app.inject({ method: "GET", url: `/api/v1/abonnes?siteId=${siteId}&q=690000000`, headers: authHeader(token) });
    const idAbonne = abonnes.json()[0].idAbonne as number;
    const fiche = await app.inject({ method: "GET", url: `/api/v1/abonnes/${idAbonne}/fiche-360`, headers: authHeader(token) });

    expect(fiche.json().materiels).toEqual([expect.objectContaining({ typeMateriel: "DECODEUR", numeroSerie: "SN-001", statut: "ACTIF" })]);
  });

  it("un caissier ne peut pas définir de composant de kit (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const famille = db.insert(schema.familleAbonnement).values({ libelle: "CANAL+" }).returning().get();
    const kit = db.insert(schema.kit).values({ idFamille: famille.idFamille, libelle: "KIT X", reglePrix: "PRIX_FIXE", prixFixe: 1000 }).returning().get();
    const produit = db.insert(schema.produit).values({ siteId, type: "BIEN", libelle: "Décodeur", prixVente: 1000 }).returning().get();

    const definition = await app.inject({
      method: "POST",
      url: "/api/v1/catalogue/kits/composants",
      headers: authHeader(token),
      payload: { idKit: kit.idKit, idProduit: produit.idProduit, quantite: 1 },
    });
    expect(definition.statusCode).toBe(403);
  });
});

describe("GET /api/v1/entreprise (6.7)", () => {
  it("renvoie l'entreprise et le site pour l'en-tête des documents commerciaux, à tout rôle authentifié", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const reponse = await app.inject({ method: "GET", url: "/api/v1/entreprise", headers: authHeader(token) });

    expect(reponse.statusCode).toBe(200);
    expect(reponse.json().entreprise.nom).toBe("Boutique Test");
    expect(reponse.json().site.nom).toBe("Site A");
  });

  it("rejette une requête non authentifiée (401)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });

    const reponse = await app.inject({ method: "GET", url: "/api/v1/entreprise" });

    expect(reponse.statusCode).toBe(401);
  });

  it("un administrateur définit le taux de TVA et les mentions légales, reflétés dans l'en-tête", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");

    const modification = await app.inject({
      method: "PATCH",
      url: "/api/v1/entreprise",
      headers: authHeader(tokenAdmin),
      payload: { tauxTva: 1925, mentionsLegales: "RC/DLA/2024/B/1234", tauxCommissionVendeurDefaut: 100 },
    });
    expect(modification.statusCode).toBe(200);
    expect(modification.json().tauxTva).toBe(1925);
    expect(modification.json().tauxCommissionVendeurDefaut).toBe(100);

    const reponse = await app.inject({ method: "GET", url: "/api/v1/entreprise", headers: authHeader(tokenAdmin) });
    expect(reponse.json().entreprise.tauxTva).toBe(1925);
    expect(reponse.json().entreprise.mentionsLegales).toBe("RC/DLA/2024/B/1234");
    expect(reponse.json().entreprise.tauxCommissionVendeurDefaut).toBe(100);
  });

  it("un caissier ne peut pas modifier le taux de TVA ni les mentions légales (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const reponse = await app.inject({
      method: "PATCH",
      url: "/api/v1/entreprise",
      headers: authHeader(token),
      payload: { tauxTva: 1925 },
    });

    expect(reponse.statusCode).toBe(403);
  });

  // 8.8 : "Paramétrage (formules, tarifs, kits, options, taxes)" regroupe le
  // paramétrage catalogue (déjà ouvert au Gérant, gestionCatalogue) et le
  // paramétrage des taxes/mentions légales — le cahier ne distingue pas les
  // deux, contrairement à l'anonymisation RGPD ou à la licence éditeur qui
  // restent, elles, réservées à l'Administrateur seul.
  it("8.8 : un gérant peut aussi définir le taux de TVA et les mentions légales, comme le paramétrage catalogue", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Gerant", prenom: "G", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
    const tokenGerant = await connecter(app, "gerant1");

    const modification = await app.inject({
      method: "PATCH",
      url: "/api/v1/entreprise",
      headers: authHeader(tokenGerant),
      payload: { tauxTva: 1925, mentionsLegales: "RC/DLA/2024/B/1234" },
    });

    expect(modification.statusCode).toBe(200);
    expect(modification.json().tauxTva).toBe(1925);
  });

  it("8.8 : un gérant peut envoyer le logo de l'entreprise", async () => {
    const dossierTemp = mkdtempSync(join(tmpdir(), "mboapilot-test-logo-gerant-"));
    try {
      const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST, dossierLogos: dossierTemp });
      creerUtilisateur(db, { siteId, nom: "Gerant", prenom: "G", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
      const tokenGerant = await connecter(app, "gerant1");

      const frontiere = "----mboapilot-test-boundary";
      const corpsMultipart = Buffer.concat([
        Buffer.from(`--${frontiere}\r\nContent-Disposition: form-data; name="file"; filename="logo.png"\r\nContent-Type: image/png\r\n\r\n`),
        PNG_FACTICE,
        Buffer.from(`\r\n--${frontiere}--\r\n`),
      ]);

      const upload = await app.inject({
        method: "POST",
        url: "/api/v1/entreprise/logo",
        headers: { ...authHeader(tokenGerant), "content-type": `multipart/form-data; boundary=${frontiere}` },
        payload: corpsMultipart,
      });
      expect(upload.statusCode).toBe(201);
    } finally {
      rmSync(dossierTemp, { recursive: true, force: true });
    }
  });

  it("8.8 : un administrateur configure des jalons d'alerte personnalisés, reflétés dans la liste d'échéance", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");

    const modification = await app.inject({
      method: "PATCH",
      url: "/api/v1/entreprise",
      headers: authHeader(tokenAdmin),
      payload: { jalonAlerteUrgent: 2, jalonAlerteModere: 5, jalonAlerteAnticipe: 10 },
    });
    expect(modification.statusCode).toBe(200);
    expect(modification.json().jalonAlerteAnticipe).toBe(10);

    const abonne = db.insert(schema.abonne).values({ siteId, nom: "Nga", prenom: "Paul", telephone: "690000000" }).returning().get();
    const aujourdHui = dateDouala();
    const dateFin = new Date(aujourdHui);
    dateFin.setDate(dateFin.getDate() + 10);
    db.insert(schema.abonnement)
      .values({ idAbonne: abonne.idAbonne, idFormule, siteId, dateDebut: aujourdHui.toISOString().slice(0, 10), dateFin: dateFin.toISOString().slice(0, 10), statut: "ACTIF", creePar: userId })
      .run();

    const alertes = await app.inject({ method: "GET", url: `/api/v1/alertes-echeance?siteId=${siteId}`, headers: authHeader(tokenAdmin) });
    expect(alertes.statusCode).toBe(200);
    expect(alertes.json()).toHaveLength(1);
    expect(alertes.json()[0].jalon).toBe(10);
  });

  it("8.8 : rejette des jalons non strictement croissants (400)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");

    const reponse = await app.inject({
      method: "PATCH",
      url: "/api/v1/entreprise",
      headers: authHeader(tokenAdmin),
      payload: { jalonAlerteUrgent: 5, jalonAlerteModere: 3, jalonAlerteAnticipe: 7 },
    });

    expect(reponse.statusCode).toBe(400);
  });

  // 4.3, 8.8 : "délai de grâce" de réabonnement, paramétrable
  it("4.3 : un administrateur configure un délai de grâce de réabonnement, reflété dans les réponses de l'entreprise", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");

    const modification = await app.inject({
      method: "PATCH",
      url: "/api/v1/entreprise",
      headers: authHeader(tokenAdmin),
      payload: { delaiGraceReabonnementJours: 5 },
    });
    expect(modification.statusCode).toBe(200);
    expect(modification.json().delaiGraceReabonnementJours).toBe(5);

    const lecture = await app.inject({ method: "GET", url: "/api/v1/entreprise", headers: authHeader(tokenAdmin) });
    expect(lecture.json().entreprise.delaiGraceReabonnementJours).toBe(5);
  });

  it("4.3, 8.8 : rejette un délai de grâce négatif (400)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");

    const reponse = await app.inject({
      method: "PATCH",
      url: "/api/v1/entreprise",
      headers: authHeader(tokenAdmin),
      payload: { delaiGraceReabonnementJours: -1 },
    });

    expect(reponse.statusCode).toBe(400);
  });

  // 5.10, 7.3, 8.8 : "sous garantie (gratuit ou tarif réduit selon la politique)"
  it("5.10, 7.3 : un administrateur configure un taux de garantie, reflété dans les réponses de l'entreprise", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");

    const modification = await app.inject({
      method: "PATCH",
      url: "/api/v1/entreprise",
      headers: authHeader(tokenAdmin),
      payload: { tauxGarantiePourcent: 50 },
    });
    expect(modification.statusCode).toBe(200);
    expect(modification.json().tauxGarantiePourcent).toBe(50);

    const lecture = await app.inject({ method: "GET", url: "/api/v1/entreprise", headers: authHeader(tokenAdmin) });
    expect(lecture.json().entreprise.tauxGarantiePourcent).toBe(50);
  });

  it("5.10, 7.3, 8.8 : rejette un taux de garantie hors de la plage 0-100 (400)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");

    const reponse = await app.inject({
      method: "PATCH",
      url: "/api/v1/entreprise",
      headers: authHeader(tokenAdmin),
      payload: { tauxGarantiePourcent: 150 },
    });

    expect(reponse.statusCode).toBe(400);
  });

  // 3.2.1, 13.2 : "personnalisation par entreprise (logo...)" sur les documents commerciaux
  it("3.2.1, 13.2 : un administrateur envoie le logo de l'entreprise, retrouvé dans l'en-tête et téléchargeable", async () => {
    const dossierTemp = mkdtempSync(join(tmpdir(), "mboapilot-test-logo-app-"));
    try {
      const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST, dossierLogos: dossierTemp });
      creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
      const tokenAdmin = await connecter(app, "admin1");

      const frontiere = "----mboapilot-test-boundary";
      const corpsMultipart = Buffer.concat([
        Buffer.from(`--${frontiere}\r\nContent-Disposition: form-data; name="file"; filename="logo.png"\r\nContent-Type: image/png\r\n\r\n`),
        PNG_FACTICE,
        Buffer.from(`\r\n--${frontiere}--\r\n`),
      ]);

      const upload = await app.inject({
        method: "POST",
        url: "/api/v1/entreprise/logo",
        headers: { ...authHeader(tokenAdmin), "content-type": `multipart/form-data; boundary=${frontiere}` },
        payload: corpsMultipart,
      });
      expect(upload.statusCode).toBe(201);
      expect(upload.json().logoUrl).toMatch(/\.png$/);

      const infos = await app.inject({ method: "GET", url: "/api/v1/entreprise", headers: authHeader(tokenAdmin) });
      expect(infos.json().entreprise.logoUrl).toBe(upload.json().logoUrl);

      const fichier = await app.inject({ method: "GET", url: "/api/v1/entreprise/logo", headers: authHeader(tokenAdmin) });
      expect(fichier.statusCode).toBe(200);
      expect(fichier.headers["content-type"]).toBe("image/png");
      expect(fichier.rawPayload.equals(PNG_FACTICE)).toBe(true);
    } finally {
      rmSync(dossierTemp, { recursive: true, force: true });
    }
  });

  it("un caissier ne peut pas envoyer le logo de l'entreprise (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const frontiere = "----mboapilot-test-boundary";
    const corpsMultipart = Buffer.concat([
      Buffer.from(`--${frontiere}\r\nContent-Disposition: form-data; name="file"; filename="logo.png"\r\nContent-Type: image/png\r\n\r\n`),
      Buffer.from("x"),
      Buffer.from(`\r\n--${frontiere}--\r\n`),
    ]);

    const upload = await app.inject({
      method: "POST",
      url: "/api/v1/entreprise/logo",
      headers: { ...authHeader(token), "content-type": `multipart/form-data; boundary=${frontiere}` },
      payload: corpsMultipart,
    });

    expect(upload.statusCode).toBe(403);
  });
});

describe("Comptes partagés streaming (5.9)", () => {
  it("un administrateur crée un compte partagé, un caissier le liste et recrute un abonné dessus", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");
    const tokenCaissier = await connecter(app);

    const famille = db.insert(schema.familleAbonnement).values({ libelle: "NETFLIX" }).returning().get();
    const formule = db.insert(schema.formule).values({ idFamille: famille.idFamille, libelle: "PREMIUM", prix: 3500, rang: 1 }).returning().get();

    const creation = await app.inject({
      method: "POST",
      url: "/api/v1/comptes-partages",
      headers: authHeader(tokenAdmin),
      payload: { siteId, idFamille: famille.idFamille, libelle: "Compte Netflix #1", identifiant: "boutique@example.cm", motDePasse: "secret123", nombreEcransMax: 2 },
    });
    expect(creation.statusCode).toBe(201);
    const idComptePartage = creation.json().idComptePartage;

    const liste = await app.inject({ method: "GET", url: `/api/v1/comptes-partages?siteId=${siteId}`, headers: authHeader(tokenCaissier) });
    expect(liste.statusCode).toBe(200);
    expect(liste.json()[0].ecransOccupes).toBe(0);
    expect(liste.json()[0].motDePasse).toBe("secret123");

    // 11.2 : chiffré au repos — jamais en clair dans la base, même si l'API le renvoie déchiffré aux rôles habilités
    const brut = db.select().from(schema.comptePartageStreaming).where(eq(schema.comptePartageStreaming.idComptePartage, idComptePartage)).get();
    expect(brut?.motDePasse).not.toContain("secret123");
    expect(brut?.identifiant).not.toContain("boutique@example.cm");

    const recrutement = await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(tokenCaissier),
      payload: {
        siteId,
        userId,
        aujourdHui: "2025-11-16",
        abonne: { nom: "Nga", prenom: "Paul", telephone: "690000000" },
        idFormule: formule.idFormule,
        montantEncaisse: 3500,
        idComptePartage,
      },
    });
    expect(recrutement.statusCode).toBe(201);

    const fiche = await app.inject({ method: "GET", url: `/api/v1/comptes-partages/${idComptePartage}/fiche`, headers: authHeader(tokenCaissier) });
    expect(fiche.statusCode).toBe(200);
    expect(fiche.json().occupants).toHaveLength(1);
    expect(fiche.json().occupants[0].abonne.nom).toBe("Nga");

    const listeApres = await app.inject({ method: "GET", url: `/api/v1/comptes-partages?siteId=${siteId}`, headers: authHeader(tokenCaissier) });
    expect(listeApres.json()[0].ecransOccupes).toBe(1);
  });

  it("refuse le recrutement une fois la capacité du compte partagé atteinte (400)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const famille = db.insert(schema.familleAbonnement).values({ libelle: "NETFLIX" }).returning().get();
    const formule = db.insert(schema.formule).values({ idFamille: famille.idFamille, libelle: "PREMIUM", prix: 3500, rang: 1 }).returning().get();
    const compte = db
      .insert(schema.comptePartageStreaming)
      .values({ siteId, idFamille: famille.idFamille, libelle: "Compte Netflix #1", nombreEcransMax: 1 })
      .returning()
      .get();

    const premier = await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: { siteId, userId, aujourdHui: "2025-11-16", abonne: { nom: "Premier", prenom: "Occupant", telephone: "690000001" }, idFormule: formule.idFormule, montantEncaisse: 3500, idComptePartage: compte.idComptePartage },
    });
    expect(premier.statusCode).toBe(201);

    const second = await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: { siteId, userId, aujourdHui: "2025-11-16", abonne: { nom: "Second", prenom: "Occupant", telephone: "690000002" }, idFormule: formule.idFormule, montantEncaisse: 3500, idComptePartage: compte.idComptePartage },
    });
    expect(second.statusCode).toBe(400);
  });

  it("un caissier ne peut pas créer ni modifier de compte partagé (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const famille = db.insert(schema.familleAbonnement).values({ libelle: "NETFLIX" }).returning().get();

    const creation = await app.inject({
      method: "POST",
      url: "/api/v1/comptes-partages",
      headers: authHeader(token),
      payload: { siteId, idFamille: famille.idFamille, libelle: "Compte Netflix #1", nombreEcransMax: 4 },
    });
    expect(creation.statusCode).toBe(403);
  });

  // 2.5.2 : le siteId transmis en paramètre est ignoré — toujours celui de l'appelant
  it("ignore un siteId d'un autre site transmis en paramètre", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const famille = db.insert(schema.familleAbonnement).values({ libelle: "NETFLIX" }).returning().get();
    db.insert(schema.comptePartageStreaming).values({ siteId: autreSite, idFamille: famille.idFamille, libelle: "SECRET-SITE-B", nombreEcransMax: 4 }).run();

    const liste = await app.inject({ method: "GET", url: `/api/v1/comptes-partages?siteId=${autreSite}`, headers: authHeader(token) });

    expect(liste.statusCode).toBe(200);
    expect(liste.json()).toHaveLength(0);
  });

  // 2.5.2 : contrairement à la route de liste, la fiche d'un compte partagé
  // s'accède par son ID — un caissier ne doit pas pouvoir en consulter une
  // (identifiants déchiffrés y compris) appartenant à un autre site en
  // devinant/itérant son idComptePartage.
  it("refuse la fiche d'un compte partagé appartenant à un autre site (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const famille = db.insert(schema.familleAbonnement).values({ libelle: "NETFLIX" }).returning().get();
    const compteAutreSite = db
      .insert(schema.comptePartageStreaming)
      .values({ siteId: autreSite, idFamille: famille.idFamille, libelle: "SECRET-SITE-B", nombreEcransMax: 4 })
      .returning()
      .get();

    const fiche = await app.inject({
      method: "GET",
      url: `/api/v1/comptes-partages/${compteAutreSite.idComptePartage}/fiche`,
      headers: authHeader(token),
    });

    expect(fiche.statusCode).toBe(403);
  });
});

describe("Sauvegarde et export des données (2.6)", () => {
  let dossierSauvegardes: string;

  beforeEach(() => {
    dossierSauvegardes = mkdtempSync(join(tmpdir(), "mboapilot-test-sauvegarde-"));
  });

  afterEach(() => {
    rmSync(dossierSauvegardes, { recursive: true, force: true });
  });

  it("un administrateur exporte les données (téléchargement) puis retrouve la sauvegarde dans la liste", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST, dossierSauvegardes });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");

    const export1 = await app.inject({ method: "POST", url: "/api/v1/sauvegarde/export", headers: authHeader(tokenAdmin) });
    expect(export1.statusCode).toBe(200);
    expect(export1.headers["content-disposition"]).toContain("attachment");
    expect(export1.rawPayload.length).toBeGreaterThan(0);

    const liste = await app.inject({ method: "GET", url: "/api/v1/sauvegarde", headers: authHeader(tokenAdmin) });
    expect(liste.statusCode).toBe(200);
    expect(liste.json()).toHaveLength(1);
  });

  it("un caissier ne peut ni exporter ni lister les sauvegardes (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST, dossierSauvegardes });
    const token = await connecter(app);

    const export1 = await app.inject({ method: "POST", url: "/api/v1/sauvegarde/export", headers: authHeader(token) });
    expect(export1.statusCode).toBe(403);
    const liste = await app.inject({ method: "GET", url: "/api/v1/sauvegarde", headers: authHeader(token) });
    expect(liste.statusCode).toBe(403);
  });
});

// 13.1 : "fond de caisse d'ouverture, comptage de fermeture, écart
// théorique/réel par mode de paiement, avec validation par un rôle habilité"
describe("Clôture de caisse quotidienne (13.1)", () => {
  it("un caissier ouvre la caisse, encaisse une vente, puis un gérant clôture avec l'écart théorique/réel", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const tokenCaissier = await connecter(app);
    creerUtilisateur(db, { siteId, nom: "Ger", prenom: "F", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
    const tokenGerant = await connecter(app, "gerant1");

    const ouverture = await app.inject({
      method: "POST",
      url: "/api/v1/cloture-caisse/ouvrir",
      headers: authHeader(tokenCaissier),
      payload: { siteId, userId, fondOuverture: 20000 },
    });
    expect(ouverture.statusCode).toBe(201);
    const { idCloture } = ouverture.json();

    const vente = await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(tokenCaissier),
      payload: { siteId, userId, aujourdHui: "2025-11-16", abonne: { nom: "Nga", prenom: "Paul", telephone: "690000000" }, idFormule, montantEncaisse: 13000 },
    });
    expect(vente.statusCode).toBe(201);

    const fermeture = await app.inject({
      method: "POST",
      url: `/api/v1/cloture-caisse/${idCloture}/fermer`,
      headers: authHeader(tokenGerant),
      payload: { userId, comptages: [{ mode: "CASH", montantCompte: 33000 }] },
    });

    expect(fermeture.statusCode).toBe(200);
    const corps = fermeture.json();
    expect(corps.cloture.statut).toBe("FERMEE");
    expect(corps.cloture.ecartTotal).toBe(0); // 20000 (fond) + 13000 (vente) = 33000 compté
    const cash = corps.comptages.find((c: { mode: string }) => c.mode === "CASH");
    expect(cash.montantTheorique).toBe(33000);
  });

  // Constaté en test grandeur nature : l'unique sauvegarde automatique du jour est faite au démarrage du serveur ; après une journée de
  // ventes elle ne contenait rien de la journée. La clôture, fin de journée naturelle, déclenche donc une sauvegarde.
  describe("sauvegarde de fin de journée", () => {
    let dossierSauvegardes: string;
    beforeEach(() => {
      dossierSauvegardes = mkdtempSync(join(tmpdir(), "mboapilot-test-cloture-sauvegarde-"));
    });
    afterEach(() => {
      rmSync(dossierSauvegardes, { recursive: true, force: true });
    });

    async function ouvrirVendreCloturer(dossier: string) {
      const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST, dossierSauvegardes: dossier });
      const tokenCaissier = await connecter(app);
      creerUtilisateur(db, { siteId, nom: "Ger", prenom: "F", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
      const tokenGerant = await connecter(app, "gerant1");
      const { idCloture } = (await app.inject({ method: "POST", url: "/api/v1/cloture-caisse/ouvrir", headers: authHeader(tokenCaissier), payload: { siteId, userId, fondOuverture: 20000 } })).json();
      await app.inject({
        method: "POST",
        url: "/api/v1/recrutements",
        headers: authHeader(tokenCaissier),
        payload: { siteId, userId, aujourdHui: "2025-11-16", abonne: { nom: "Nga", prenom: "Paul", telephone: "690000000" }, idFormule, montantEncaisse: 13000 },
      });
      return app.inject({ method: "POST", url: `/api/v1/cloture-caisse/${idCloture}/fermer`, headers: authHeader(tokenGerant), payload: { userId, comptages: [{ mode: "CASH", montantCompte: 33000 }] } });
    }

    it("clôturer la caisse sauvegarde les données de la journée, y compris la clôture elle-même", async () => {
      const fermeture = await ouvrirVendreCloturer(dossierSauvegardes);

      expect(fermeture.statusCode).toBe(200);
      const fichiers = readdirSync(dossierSauvegardes);
      expect(fichiers).toHaveLength(1);
      const copie = new Database(join(dossierSauvegardes, fichiers[0]), { readonly: true });
      try {
        expect((copie.prepare("select count(*) n from paiement").get() as { n: number }).n).toBe(1);
        expect((copie.prepare("select statut from cloture_caisse").get() as { statut: string }).statut).toBe("FERMEE");
      } finally {
        copie.close();
      }
    });

    it("une sauvegarde impossible (dossier inaccessible) ne fait jamais échouer la clôture", async () => {
      const fichierBloquant = join(dossierSauvegardes, "pas-un-dossier");
      writeFileSync(fichierBloquant, "x");

      const fermeture = await ouvrirVendreCloturer(join(fichierBloquant, "sous-dossier"));

      expect(fermeture.statusCode).toBe(200);
      expect(fermeture.json().cloture.statut).toBe("FERMEE");
    });
  });

  it("un caissier ne peut pas clôturer la caisse (403) — validation réservée à l'encadrement", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const ouverture = await app.inject({
      method: "POST",
      url: "/api/v1/cloture-caisse/ouvrir",
      headers: authHeader(token),
      payload: { siteId, userId, fondOuverture: 20000 },
    });
    const { idCloture } = ouverture.json();

    const fermeture = await app.inject({
      method: "POST",
      url: `/api/v1/cloture-caisse/${idCloture}/fermer`,
      headers: authHeader(token),
      payload: { userId, comptages: [{ mode: "CASH", montantCompte: 20000 }] },
    });
    expect(fermeture.statusCode).toBe(403);
  });

  it("refuse d'ouvrir une deuxième session tant que la précédente n'est pas fermée (400)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    await app.inject({ method: "POST", url: "/api/v1/cloture-caisse/ouvrir", headers: authHeader(token), payload: { siteId, userId, fondOuverture: 20000 } });
    const deuxieme = await app.inject({
      method: "POST",
      url: "/api/v1/cloture-caisse/ouvrir",
      headers: authHeader(token),
      payload: { siteId, userId, fondOuverture: 10000 },
    });
    expect(deuxieme.statusCode).toBe(400);
  });

  // 2.5.2 : le siteId transmis (query ou body) est ignoré — toujours celui de l'appelant
  it("ignore un siteId d'un autre site transmis en paramètre ou dans le corps de la requête", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const autreUserId = creerUtilisateur(db, { siteId: autreSite, nom: "B", prenom: "B", identifiant: "bsite", motDePasse: "motdepasse-secret", role: "CAISSIER" }).idUser;
    db.insert(schema.clotureCaisse).values({ siteId: autreSite, statut: "OUVERTE", fondOuverture: 50000, ouvertPar: autreUserId }).run();

    const ouverte = await app.inject({ method: "GET", url: `/api/v1/cloture-caisse/ouverte?siteId=${autreSite}`, headers: authHeader(token) });
    expect(ouverte.statusCode).toBe(200);
    expect(ouverte.json()).toBeNull();

    // la liste de l'historique est réservée à l'encadrement : un gérant demande le site B et ne reçoit que le sien
    creerUtilisateur(db, { siteId, nom: "Ger", prenom: "F", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
    const tokenGerant = await connecter(app, "gerant1");
    const liste = await app.inject({ method: "GET", url: `/api/v1/cloture-caisse?siteId=${autreSite}`, headers: authHeader(tokenGerant) });
    expect(liste.statusCode).toBe(200);
    expect(liste.json()).toHaveLength(0);

    const ouverture = await app.inject({
      method: "POST",
      url: "/api/v1/cloture-caisse/ouvrir",
      headers: authHeader(token),
      payload: { siteId: autreSite, userId, fondOuverture: 20000 },
    });
    expect(ouverture.statusCode).toBe(201);
    expect(db.select().from(schema.clotureCaisse).where(eq(schema.clotureCaisse.idCloture, ouverture.json().idCloture)).get()?.siteId).toBe(siteId);
  });

  // 13.1 : l'historique des sessions montre les écarts de caisse de chacun — réservé à l'encadrement qui valide les clôtures, pas au
  // caissier dont le tiroir est justement contrôlé
  it("réserve l'historique des sessions et leurs comptages à l'encadrement (403 pour un caissier)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Ger", prenom: "F", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
    const tokenGerant = await connecter(app, "gerant1");
    const tokenCaissier = await connecter(app);
    const cloture = db.insert(schema.clotureCaisse).values({ siteId, statut: "OUVERTE", fondOuverture: 10000, ouvertPar: userId }).returning().get();

    const listeCaissier = await app.inject({ method: "GET", url: "/api/v1/cloture-caisse", headers: authHeader(tokenCaissier) });
    const comptagesCaissier = await app.inject({ method: "GET", url: `/api/v1/cloture-caisse/${cloture.idCloture}/comptages`, headers: authHeader(tokenCaissier) });
    const listeGerant = await app.inject({ method: "GET", url: "/api/v1/cloture-caisse", headers: authHeader(tokenGerant) });

    expect(listeCaissier.statusCode).toBe(403);
    expect(comptagesCaissier.statusCode).toBe(403);
    expect(listeGerant.statusCode).toBe(200);
    expect(listeGerant.json()).toMatchObject([{ idCloture: cloture.idCloture, fondOuverture: 10000, ouvertParNom: "B A", fermeParNom: null }]);
  });

  it("laisse un caissier ouvrir la caisse et consulter la session ouverte", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const tokenCaissier = await connecter(app);

    const ouverture = await app.inject({ method: "POST", url: "/api/v1/cloture-caisse/ouvrir", headers: authHeader(tokenCaissier), payload: { fondOuverture: 5000 } });
    const ouverte = await app.inject({ method: "GET", url: "/api/v1/cloture-caisse/ouverte", headers: authHeader(tokenCaissier) });

    expect(ouverture.statusCode).toBe(201);
    expect(ouverte.statusCode).toBe(200);
    expect(ouverte.json()).toMatchObject({ fondOuverture: 5000, statut: "OUVERTE" });
  });

  // 2.5.2 : contrairement à l'ouverture et à la liste (cloisonnées par le
  // siteId de l'appelant), les routes par idCloture ne vérifiaient pas du
  // tout le site de la session ciblée — un gérant pouvait clôturer (avec des
  // comptages arbitraires) une session de caisse d'un AUTRE site.
  it("refuse de consulter les comptages et de clôturer une session de caisse d'un autre site (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Ger", prenom: "F", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
    const tokenGerant = await connecter(app, "gerant1");
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const autreUserId = creerUtilisateur(db, { siteId: autreSite, nom: "B", prenom: "B", identifiant: "bsite", motDePasse: "motdepasse-secret", role: "CAISSIER" }).idUser;
    const clotureAutreSite = db
      .insert(schema.clotureCaisse)
      .values({ siteId: autreSite, statut: "OUVERTE", fondOuverture: 50000, ouvertPar: autreUserId })
      .returning()
      .get();

    const comptages = await app.inject({
      method: "GET",
      url: `/api/v1/cloture-caisse/${clotureAutreSite.idCloture}/comptages`,
      headers: authHeader(tokenGerant),
    });
    expect(comptages.statusCode).toBe(403);

    const fermeture = await app.inject({
      method: "POST",
      url: `/api/v1/cloture-caisse/${clotureAutreSite.idCloture}/fermer`,
      headers: authHeader(tokenGerant),
      payload: { userId, comptages: [{ mode: "CASH", montantCompte: 50000 }] },
    });
    expect(fermeture.statusCode).toBe(403);

    const clotureInchangee = db.select().from(schema.clotureCaisse).where(eq(schema.clotureCaisse.idCloture, clotureAutreSite.idCloture)).get();
    expect(clotureInchangee?.statut).toBe("OUVERTE");
  });
});

// 11.4, 6.7 : "Compatibilité imprimante thermique 80mm (protocole ESC/POS)
// pour les tickets de caisse"
describe("Impression ESC/POS du ticket de caisse (11.4, 6.7)", () => {
  it("un gérant configure l'imprimante réseau du site", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Gerant", prenom: "G", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
    const token = await connecter(app, "gerant1");

    const config = await app.inject({
      method: "PATCH",
      url: "/api/v1/site/imprimante",
      headers: authHeader(token),
      payload: { imprimanteHote: "192.168.1.50", imprimantePort: 9100 },
    });

    expect(config.statusCode).toBe(200);
    expect(config.json()).toMatchObject({ imprimanteHote: "192.168.1.50", imprimantePort: 9100 });
  });

  // la modification n'était pas protégée par un try/catch : un corps vide
  // (« No values to set ») renvoyait une 500 au lieu d'un refus explicite
  it("refuse une configuration vide par un 400, jamais un 500", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Gerant", prenom: "G", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
    const token = await connecter(app, "gerant1");

    const config = await app.inject({ method: "PATCH", url: "/api/v1/site/imprimante", headers: authHeader(token), payload: {} });

    expect(config.statusCode).toBe(400);
  });

  it("un caissier ne peut pas configurer l'imprimante (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const config = await app.inject({
      method: "PATCH",
      url: "/api/v1/site/imprimante",
      headers: authHeader(token),
      payload: { imprimanteHote: "192.168.1.50" },
    });

    expect(config.statusCode).toBe(403);
  });

  it("imprime le ticket sur l'imprimante configurée, sans erreur si aucune ne l'est", async () => {
    const fournisseur = new SimulateurImpression();
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST, fournisseurImpression: fournisseur });
    const token = await connecter(app);

    const idFacture = db.insert(schema.facture).values({ siteId, statut: "VALIDEE", montantTotal: 5000, creePar: userId }).returning().get().idFacture;
    const ticketPayload = {
      operation: "Vente",
      numeroAbonnement: null,
      lignes: [{ libelle: "Installation à domicile", montant: 5000 }],
      total: 5000,
      montantTaxe: 0,
      modePaiement: "CASH",
      montantEncaisse: 5000,
      dateHeure: "2026-09-13T12:00:00.000Z",
      idFacture,
    };

    const sansImprimante = await app.inject({ method: "POST", url: "/api/v1/impression/ticket", headers: authHeader(token), payload: ticketPayload });
    expect(sansImprimante.json()).toEqual({ imprime: false });
    expect(fournisseur.envois).toHaveLength(0);

    await db.update(schema.site).set({ imprimanteHote: "192.168.1.50", imprimantePort: 9100 }).where(eq(schema.site.idSite, siteId)).run();

    const avecImprimante = await app.inject({ method: "POST", url: "/api/v1/impression/ticket", headers: authHeader(token), payload: ticketPayload });
    expect(avecImprimante.json()).toEqual({ imprime: true });
    expect(fournisseur.envois).toHaveLength(1);
    expect(fournisseur.envois[0].hote).toBe("192.168.1.50");
  });

  // 6.4 (règle 2) : jamais d'impression d'une facture BROUILLON (vente non encaissée)
  it("refuse (400) d'imprimer le ticket d'une facture BROUILLON, sans rien envoyer à l'imprimante", async () => {
    const fournisseur = new SimulateurImpression();
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST, fournisseurImpression: fournisseur });
    const token = await connecter(app);
    db.update(schema.site).set({ imprimanteHote: "192.168.1.50", imprimantePort: 9100 }).where(eq(schema.site.idSite, siteId)).run();
    const brouillon = db.insert(schema.facture).values({ siteId, statut: "BROUILLON", montantTotal: 5000, creePar: userId }).returning().get();

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/impression/ticket",
      headers: authHeader(token),
      payload: { operation: "Vente", numeroAbonnement: null, lignes: [{ libelle: "Câble", montant: 5000 }], total: 5000, montantTaxe: 0, modePaiement: "CASH", montantEncaisse: 0, dateHeure: "2026-09-13T12:00:00.000Z", idFacture: brouillon.idFacture },
    });

    expect(reponse.statusCode).toBe(400);
    expect(reponse.json().erreur).toMatch(/brouillon/i);
    expect(fournisseur.envois).toHaveLength(0);
  });

  it("un technicien SAV ne peut pas déclencher l'impression (403)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Tech", prenom: "T", identifiant: "tech1", motDePasse: "motdepasse-secret", role: "TECHNICIEN_SAV" });
    const token = await connecter(app, "tech1");

    const impression = await app.inject({
      method: "POST",
      url: "/api/v1/impression/ticket",
      headers: authHeader(token),
      payload: { operation: "Vente", numeroAbonnement: null, lignes: [], total: 0, montantTaxe: 0, modePaiement: "CASH", montantEncaisse: 0, dateHeure: "2026-09-13T12:00:00.000Z" },
    });

    expect(impression.statusCode).toBe(403);
  });
});

// 13.1 : "QR code de vérification sur factures et tickets... renvoyant vers
// la fiche numérique de la facture (authenticité, état du dossier SAV)"
describe("Fiche de vérification publique d'une facture (13.1)", () => {
  it("consultable sans authentification avec le bon jeton", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const facture = db.insert(schema.facture).values({ siteId, statut: "VALIDEE", montantTotal: 7500, creePar: userId }).returning().get();

    const reponse = await app.inject({ method: "GET", url: `/api/v1/verification/factures/${facture.idFacture}/${facture.jetonVerification}` });

    expect(reponse.statusCode).toBe(200);
    expect(reponse.json()).toMatchObject({ valide: true, facture: { idFacture: facture.idFacture, montantTotal: 7500 }, dossierSav: null });
  });

  it("rejette un jeton incorrect (404), sans jamais exposer la facture", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const facture = db.insert(schema.facture).values({ siteId, statut: "VALIDEE", montantTotal: 7500, creePar: userId }).returning().get();

    const reponse = await app.inject({ method: "GET", url: `/api/v1/verification/factures/${facture.idFacture}/jeton-invente` });

    expect(reponse.statusCode).toBe(404);
    expect(reponse.json()).toEqual({ valide: false });
  });

  it("inclut le statut du dossier SAV quand la facture y est rattachée", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const facture = db.insert(schema.facture).values({ siteId, statut: "VALIDEE", montantTotal: 3000, creePar: userId }).returning().get();
    const abonne = db.insert(schema.abonne).values({ siteId, nom: "Client", prenom: "Test", telephone: "690000000" }).returning().get();
    db.insert(schema.savDossier).values({ siteId, idAbonne: abonne.idAbonne, descriptionPanne: "Panne", statut: "PRET", idFacture: facture.idFacture }).run();

    const reponse = await app.inject({ method: "GET", url: `/api/v1/verification/factures/${facture.idFacture}/${facture.jetonVerification}` });

    expect(reponse.json().dossierSav).toEqual({ statut: "PRET" });
  });
});

// 11.5 : "journal d'audit immuable" — l'auteur d'une action est toujours
// l'utilisateur authentifié, jamais un userId fourni par le client. Constaté
// en test grandeur nature : un administrateur connecté pouvait créer une
// vente, ou annuler un paiement, en déclarant le userId d'un autre compte, et
// le journal d'audit comme les champs « créé par » l'attribuaient à ce tiers.
describe("Attribution des actions à l'utilisateur authentifié (11.5)", () => {
  it("ignore un userId d'un autre utilisateur transmis dans le corps — la vente est attribuée à l'appelant", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const autreUtilisateur = creerUtilisateur(db, {
      siteId,
      nom: "Autre",
      prenom: "C",
      identifiant: "caissier2",
      motDePasse: "motdepasse-secret",
      role: "CAISSIER",
    }).idUser;
    const idProduit = db
      .insert(schema.produit)
      .values({ siteId, type: "SERVICE", libelle: "Installation", prixVente: 5000 })
      .returning()
      .get().idProduit;

    const vente = await app.inject({
      method: "POST",
      url: "/api/v1/ventes",
      headers: authHeader(token),
      payload: { siteId, userId: autreUtilisateur, lignes: [{ idProduit, quantite: 1 }], montantEncaisse: 5000 },
    });

    expect(vente.statusCode).toBe(201);
    const facture = db.select().from(schema.facture).where(eq(schema.facture.idFacture, vente.json().idFacture)).get()!;
    expect(facture.creePar).toBe(userId);
    const paiement = db.select().from(schema.paiement).where(eq(schema.paiement.idFacture, facture.idFacture)).get()!;
    expect(paiement.utilisateurId).toBe(userId);
  });

  it("ignore un userId d'un autre utilisateur transmis en paramètre — l'annulation de paiement est journalisée au nom de l'appelant", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const idGerant = creerUtilisateur(db, {
      siteId,
      nom: "Gerant",
      prenom: "G",
      identifiant: "gerant1",
      motDePasse: "motdepasse-secret",
      role: "GERANT",
    }).idUser;
    const token = await connecter(app, "gerant1");
    const facture = db.insert(schema.facture).values({ siteId, statut: "VALIDEE", montantTotal: 5000, creePar: userId }).returning().get();
    const paiement = db
      .insert(schema.paiement)
      .values({ idFacture: facture.idFacture, mode: "CASH", montant: 5000, utilisateurId: userId })
      .returning()
      .get();

    const reponse = await app.inject({
      method: "DELETE",
      url: `/api/v1/paiements/${paiement.idPaiement}?userId=${userId}`,
      headers: authHeader(token),
    });

    expect(reponse.statusCode).toBe(200);
    const audit = db.select().from(schema.journalAudit).where(eq(schema.journalAudit.tableCible, "paiement")).all();
    expect(audit).toHaveLength(1);
    expect(audit[0].utilisateurId).toBe(idGerant);
  });

  // la route des règlements de commission nomme ce champ « utilisateurId »
  // (et non « userId ») : le décaissement ne doit pas pouvoir être imputé à
  // un autre compte non plus.
  it("ignore un utilisateurId d'un autre utilisateur transmis dans le corps — le règlement de commission est attribué à l'appelant", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const idGerant = creerUtilisateur(db, {
      siteId,
      nom: "Gerant",
      prenom: "G",
      identifiant: "gerant1",
      motDePasse: "motdepasse-secret",
      role: "GERANT",
    }).idUser;
    const token = await connecter(app, "gerant1");
    const apporteur = db.insert(schema.sousDistributeur).values({ nom: "Jean Apporteur", tauxCommissionDefaut: 500 }).returning().get();
    const abonne = db.insert(schema.abonne).values({ siteId, nom: "Nga", prenom: "Paul", telephone: "690000000" }).returning().get();
    const abonnement = db
      .insert(schema.abonnement)
      .values({ idAbonne: abonne.idAbonne, idFormule, siteId, dateDebut: "2025-01-01", dateFin: "2025-01-30", creePar: userId })
      .returning()
      .get();
    db.insert(schema.suiviCommissionCanalplus)
      .values({
        numeroAbonnement: abonnement.numeroAbonnement,
        vendeurId: userId,
        apporteurId: apporteur.idApporteur,
        montantCommission: 5000,
        dateFinProbatoire: "2025-05-01",
        statut: "CONFIRMEE",
      })
      .run();

    const reponse = await app.inject({
      method: "POST",
      url: `/api/v1/apporteurs/${apporteur.idApporteur}/reglements`,
      headers: authHeader(token),
      payload: { montant: 3000, modePaiement: "CASH", utilisateurId: userId },
    });

    expect(reponse.statusCode).toBe(201);
    const reglement = db.select().from(schema.reglementCommission).get()!;
    expect(reglement.utilisateurId).toBe(idGerant);
  });

  // constaté en test grandeur nature : le serveur n'imposait l'auteur que si le client en avait
  // envoyé un. Sans userId, l'anonymisation d'un client (action destructrice, 11.3) était
  // journalisée SANS auteur, l'annulation d'un paiement recevait NaN et la clôture de caisse
  // échouait en « champs obligatoires » : l'auteur vient toujours de la session.
  it("journalise l'anonymisation d'un client au nom de l'appelant, même sans userId dans le corps", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const idAdmin = creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" }).idUser;
    const token = await connecter(app, "admin1");
    const abonne = db.insert(schema.abonne).values({ siteId, nom: "Nga", prenom: "Paul", telephone: "690000000" }).returning().get();

    const reponse = await app.inject({ method: "POST", url: `/api/v1/abonnes/${abonne.idAbonne}/anonymiser`, headers: authHeader(token), payload: {} });

    expect(reponse.statusCode).toBe(200);
    const audit = db.select().from(schema.journalAudit).where(eq(schema.journalAudit.tableCible, "abonne")).all();
    expect(audit.length).toBeGreaterThan(0);
    expect(audit.every((ligne) => ligne.utilisateurId === idAdmin)).toBe(true);
  });

  it("journalise l'annulation d'un paiement au nom de l'appelant, même sans ?userId= dans l'adresse", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const idGerant = creerUtilisateur(db, { siteId, nom: "Gerant", prenom: "G", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" }).idUser;
    const token = await connecter(app, "gerant1");
    const facture = db.insert(schema.facture).values({ siteId, statut: "VALIDEE", montantTotal: 5000, creePar: userId }).returning().get();
    const paiement = db.insert(schema.paiement).values({ idFacture: facture.idFacture, mode: "CASH", montant: 5000, utilisateurId: userId }).returning().get();

    const reponse = await app.inject({ method: "DELETE", url: `/api/v1/paiements/${paiement.idPaiement}`, headers: authHeader(token) });

    expect(reponse.statusCode).toBe(200);
    const audit = db.select().from(schema.journalAudit).where(eq(schema.journalAudit.tableCible, "paiement")).all();
    expect(audit).toHaveLength(1);
    expect(audit[0].utilisateurId).toBe(idGerant);
  });

  it("répond 400 (message lisible), jamais 500, quand une écriture arrive sans corps ou avec un corps vide, nul ou en tableau", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Gerant", prenom: "G", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
    const token = await connecter(app, "gerant1");

    for (const url of ["/api/v1/ventes", "/api/v1/stock/achats", "/api/v1/abonnes/fusion", "/api/v1/sav/dossiers", "/api/v1/paiements-mobiles"]) {
      const entetes = { ...authHeader(token), "content-type": "application/json" };
      const sansCorps = await app.inject({ method: "POST", url, headers: authHeader(token) });
      const nul = await app.inject({ method: "POST", url, headers: entetes, payload: "null" });
      const tableau = await app.inject({ method: "POST", url, headers: entetes, payload: "[1,2]" });
      for (const reponse of [sansCorps, nul, tableau]) {
        expect(reponse.statusCode, url).toBeLessThan(500);
        expect(reponse.json().erreur, url).toEqual(expect.any(String));
      }
    }
  });
});

// 11.1 : le tableau de bord filtre désormais les factures par plage de dates
// en SQL — un paramètre `aujourdHui` absent ou mal formé doit être refusé
// proprement (400), pas faire échouer le calcul de la plage en 500.
describe("Tableau de bord : paramètre aujourdHui (11.1)", () => {
  const ROUTES = ["indicateurs", "evolution-ca", "encaissements-jour", "ventilation-ca", "marge-par-article"];

  it.each(ROUTES)("%s : 400 si aujourdHui est absent ou n'est pas une date AAAA-MM-JJ", async (route) => {
    creerUtilisateur(db, { siteId, nom: "G", prenom: "G", identifiant: "gerant-tb", motDePasse: "motdepasse-secret", role: "GERANT" });
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app, "gerant-tb");

    for (const query of ["", "?aujourdHui=", "?aujourdHui=hier", "?aujourdHui=2026-13-45", "?aujourdHui=2026-02-30"]) {
      const reponse = await app.inject({ method: "GET", url: `/api/v1/tableau-bord/${route}${query}`, headers: authHeader(token) });
      expect(reponse.statusCode, `${route}${query}`).toBe(400);
      expect(reponse.json().erreur).toMatch(/date/i);
    }
  });

  it.each(ROUTES)("%s : 200 avec une date valide", async (route) => {
    creerUtilisateur(db, { siteId, nom: "G", prenom: "G", identifiant: "gerant-tb", motDePasse: "motdepasse-secret", role: "GERANT" });
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app, "gerant-tb");

    const reponse = await app.inject({ method: "GET", url: `/api/v1/tableau-bord/${route}?aujourdHui=2026-02-28`, headers: authHeader(token) });

    expect(reponse.statusCode).toBe(200);
  });
});

// 8.1, 4.5 : constaté par fuzz des routes GET — sans paramètre `q`, la recherche
// d'abonnés répondait 500 (« Cannot read properties of undefined ») ; un `q` vide
// renvoyait tous les abonnés du site (50 000 lignes à la volumétrie visée).
describe("GET /api/v1/abonnes : paramètre de recherche q (4.5)", () => {
  async function chercher(url: string) {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    db.insert(schema.abonne).values({ siteId, nom: "Nga", prenom: "Valentin", telephone: "690000000" }).run();
    return app.inject({ method: "GET", url, headers: authHeader(token) });
  }

  it("400 si q est absent", async () => {
    const reponse = await chercher("/api/v1/abonnes");
    expect(reponse.statusCode).toBe(400);
    expect(reponse.json().erreur).toMatch(/recherche/i);
  });

  it("400 si q est répété (tableau)", async () => {
    const reponse = await chercher("/api/v1/abonnes?q=a&q=b");
    expect(reponse.statusCode).toBe(400);
  });

  it.each(["q=", "q=%20%20"])("un terme vide (%s) ne renvoie aucun abonné au lieu de toute la base", async (query) => {
    const reponse = await chercher(`/api/v1/abonnes?${query}`);
    expect(reponse.statusCode).toBe(200);
    expect(reponse.json()).toEqual([]);
  });

  it("trouve toujours un abonné par son nom", async () => {
    const reponse = await chercher("/api/v1/abonnes?q=nga");
    expect(reponse.statusCode).toBe(200);
    expect(reponse.json()).toHaveLength(1);
  });
});

// 10.3, 10.4 : le mode dégradé (lecture seule) n'était testé qu'au niveau du service ;
// et son explication partait sous la clé « message » alors que l'interface ne lit que
// « erreur » — l'utilisateur voyait « Erreur inattendue » au lieu de la raison du blocage.
describe("mode dégradé de la licence : blocage des écritures (10.4)", () => {
  function expirerLicence() {
    db.insert(schema.licence).values({ empreinteInstallation: "inst-test", dateExpirationAbonnement: "2026-10-01", derniereRevalidationReussie: new Date().toISOString() }).run();
  }

  it("refuse une écriture avec une explication lisible sous la clé « erreur » (celle que l'interface affiche)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    expirerLicence();

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/ventes",
      headers: authHeader(token),
      payload: { siteId, userId, lignes: [{ idProduit: 1, quantite: 1 }], montantEncaisse: 0 },
    });

    expect(reponse.statusCode).toBe(403);
    expect(reponse.json().erreur).toMatch(/mode dégradé/i);
  });

  // Un client paie par Mobile Money, puis la licence bascule en mode dégradé avant la confirmation : l'argent est pris. Enregistrer ce
  // paiement n'est pas une nouvelle vente, c'est constater de l'argent déjà encaissé ; le refuser le laissait sans trace dans l'application.
  it("laisse enregistrer le paiement Mobile Money d'une transaction déjà initiée, mais refuse toute nouvelle vente ou initiation", async () => {
    const fournisseur = new FournisseurPaiementMobileFactice();
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST, fournisseurPaiementMobile: fournisseur });
    const token = await connecter(app);
    const recrutement = await app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: { siteId, userId, aujourdHui: "2025-11-16", abonne: { nom: "Nga", prenom: "Paul", telephone: "690000000" }, idFormule, montantEncaisse: 0 },
    });
    const { idFacture } = recrutement.json();
    const initiation = await app.inject({
      method: "POST",
      url: "/api/v1/paiements-mobiles",
      headers: authHeader(token),
      payload: { idFacture, numeroTelephone: "690000000", montant: 13000, parcours: "USSD_CLIENT" },
    });
    expect(initiation.statusCode).toBe(201);

    // la licence bascule après l'initiation, avant la confirmation (celle de l'installation existe déjà : on l'expire, on n'en ajoute pas une)
    db.update(schema.licence).set({ dateExpirationAbonnement: "2026-10-01" }).run();
    fournisseur.statut = "REUSSIE"; // le client a été débité

    const confirmation = await app.inject({ method: "POST", url: `/api/v1/paiements-mobiles/${initiation.json().idTransaction}/actualiser`, headers: authHeader(token) });
    expect(confirmation.statusCode).toBe(200);
    expect(confirmation.json().statut).toBe("REUSSIE");
    expect(db.select().from(schema.facture).where(eq(schema.facture.idFacture, idFacture)).get()?.statut).toBe("VALIDEE");

    // tout le reste reste en lecture seule
    const nouvelleInitiation = await app.inject({
      method: "POST",
      url: "/api/v1/paiements-mobiles",
      headers: authHeader(token),
      payload: { idFacture, numeroTelephone: "690000000", montant: 1000, parcours: "USSD_CLIENT" },
    });
    const vente = await app.inject({ method: "POST", url: "/api/v1/ventes", headers: authHeader(token), payload: { siteId, userId, lignes: [{ idProduit: 1, quantite: 1 }], montantEncaisse: 0 } });
    expect(nouvelleInitiation.statusCode).toBe(403);
    expect(vente.statusCode).toBe(403);
  });

  // la cause change l'action à mener : une échéance se prolonge (administrateur), un délai de grâce dépassé se lève par une revalidation
  it("dit « expirée » quand l'abonnement a expiré, et « non revalidée » quand seul le délai de grâce hors ligne est dépassé", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const vendre = () =>
      app.inject({ method: "POST", url: "/api/v1/ventes", headers: authHeader(token), payload: { siteId, userId, lignes: [{ idProduit: 1, quantite: 1 }], montantEncaisse: 0 } });

    expirerLicence();
    const echeance = (await vendre()).json().erreur as string;
    db.delete(schema.licence).run();
    db.insert(schema.licence)
      .values({ empreinteInstallation: "inst-test", dateExpirationAbonnement: "2099-01-01", derniereRevalidationReussie: new Date(Date.now() - 40 * 86_400_000).toISOString() })
      .run();
    const grace = (await vendre()).json().erreur as string;

    expect(echeance).toMatch(/expirée/i);
    expect(echeance).toMatch(/prolong/i);
    expect(grace).not.toMatch(/expirée/i);
    expect(grace).toMatch(/revalid/i);
    expect(grace).toMatch(/mode dégradé/i);
  });

  it("laisse passer les lectures, l'état de la licence et la connexion", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    expirerLicence();

    const lecture = await app.inject({ method: "GET", url: "/api/v1/abonnes?q=a", headers: authHeader(token) });
    const etat = await app.inject({ method: "GET", url: "/api/v1/licence/etat", headers: authHeader(token) });
    const connexion = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { identifiant: "caissier1", motDePasse: "motdepasse-secret" } });

    expect(lecture.statusCode).toBe(200);
    expect(etat.json().etat).toBe("DEGRADE");
    expect(connexion.statusCode).toBe(200);
  });

  it("ne bloque rien tant que la licence est active", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/ventes",
      headers: authHeader(token),
      payload: { siteId, userId, lignes: [{ idProduit: 999999, quantite: 1 }], montantEncaisse: 0 },
    });

    expect(reponse.statusCode).not.toBe(403); // refusée pour un autre motif (produit introuvable), pas pour la licence
  });
});

// Les erreurs que Fastify produit lui-même (JSON invalide, corps trop gros, exception non
// prévue) utilisent la clé « message » et, pour les 500, citent le message interne.
describe("erreurs générées par Fastify (format commun)", () => {
  it("un corps JSON invalide donne une erreur lisible sous la clé « erreur »", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/ventes",
      headers: { ...authHeader(token), "content-type": "application/json" },
      payload: "{ pas du json",
    });

    expect(reponse.statusCode).toBe(400);
    expect(typeof reponse.json().erreur).toBe("string");
    expect(reponse.json().erreur.length).toBeGreaterThan(0);
  });
});

describe("POST /api/v1/auth/login : corps mal formés (11.2)", () => {
  it.each([
    ["identifiant objet", { identifiant: { x: 1 }, motDePasse: "abc" }],
    ["mot de passe nombre", { identifiant: "caissier1", motDePasse: 123 }],
    ["mot de passe objet", { identifiant: "caissier1", motDePasse: { $ne: "" } }],
    ["corps vide", {}],
    ["tableau", [1, 2]],
    ["null", null],
  ])("%s : 401 et message générique, sans détail interne", async (_libelle, payload) => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify(payload),
    });

    expect(reponse.statusCode).toBe(401);
    expect(reponse.json().erreur).toBe("Identifiants invalides");
  });
});

// 11.2 : le logo (et les photos SAV) doit être contrôlé sur son CONTENU, et le logo avoir un
// plafond de taille explicite (la limite par défaut du multipart refusait tout logo > 1 Mo
// avec un message technique en anglais).
describe("POST /api/v1/entreprise/logo : contenu et taille (11.2)", () => {
  function multipart(contenu: Buffer, typeMime = "image/png", nom = "logo.png") {
    const frontiere = "----mboapilot-test-boundary";
    return {
      headers: { "content-type": `multipart/form-data; boundary=${frontiere}` },
      payload: Buffer.concat([
        Buffer.from(`--${frontiere}\r\nContent-Disposition: form-data; name="file"; filename="${nom}"\r\nContent-Type: ${typeMime}\r\n\r\n`),
        contenu,
        Buffer.from(`\r\n--${frontiere}--\r\n`),
      ]),
    };
  }

  async function envoyer(contenu: Buffer, typeMime?: string) {
    const dossierTemp = mkdtempSync(join(tmpdir(), "mboapilot-test-logo-route-"));
    try {
      const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST, dossierLogos: dossierTemp });
      creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin-logo", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
      const token = await connecter(app, "admin-logo");
      const { headers, payload } = multipart(contenu, typeMime);
      return await app.inject({ method: "POST", url: "/api/v1/entreprise/logo", headers: { ...authHeader(token), ...headers }, payload });
    } finally {
      rmSync(dossierTemp, { recursive: true, force: true });
    }
  }

  it("refuse un HTML annoncé « image/png » (400, message lisible)", async () => {
    const reponse = await envoyer(Buffer.from("<html><script>alert(1)</script></html>"));
    expect(reponse.statusCode).toBe(400);
    expect(reponse.json().erreur).toMatch(/image valide/i);
  });

  it("accepte un logo de 1,5 Mo (au-dessus de l'ancienne limite par défaut)", async () => {
    const reponse = await envoyer(Buffer.concat([PNG_FACTICE, Buffer.alloc(1_500_000)]));
    expect(reponse.statusCode).toBe(201);
  });

  it("refuse un logo de plus de 2 Mo avec un message en français (413)", async () => {
    const reponse = await envoyer(Buffer.concat([PNG_FACTICE, Buffer.alloc(3_000_000)]));
    expect(reponse.statusCode).toBe(413);
    expect(reponse.json().erreur).toMatch(/2 Mo/);
  });
});

// 2.5.2 : constaté en test grandeur nature — POST /produits et POST /comptes-partages
// enregistraient le siteId du CORPS : un gérant lié au site A pouvait créer un article ou un
// compte partagé dans la boutique B. Comme pour les ventes, le SAV et les recrutements, le
// siteId transmis n'est qu'une indication client : celui de l'appelant fait foi.
describe("Création d'article et de compte partagé : cloisonnement multi-site (2.5.2)", () => {
  async function gerantEtAutreSite() {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Gerant", prenom: "G", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
    const token = await connecter(app, "gerant1");
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    return { app, token, autreSite };
  }

  it("crée l'article sur le site de l'appelant, même si le corps désigne un autre site", async () => {
    const { app, token, autreSite } = await gerantEtAutreSite();

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/produits",
      headers: authHeader(token),
      payload: { siteId: autreSite, type: "BIEN", libelle: "Câble piégé", prixVente: 1000 },
    });

    expect(reponse.statusCode).toBe(201);
    expect(reponse.json().siteId).toBe(siteId);
    expect(db.select().from(schema.produit).where(eq(schema.produit.siteId, autreSite)).all()).toHaveLength(0);
  });

  it("crée le compte partagé sur le site de l'appelant, même si le corps désigne un autre site", async () => {
    const { app, token, autreSite } = await gerantEtAutreSite();

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/comptes-partages",
      headers: authHeader(token),
      payload: { siteId: autreSite, idFamille: 1, libelle: "Compte piégé", nombreEcransMax: 2 },
    });

    expect(reponse.statusCode).toBe(201);
    expect(reponse.json().siteId).toBe(siteId);
    expect(db.select().from(schema.comptePartageStreaming).where(eq(schema.comptePartageStreaming.siteId, autreSite)).all()).toHaveLength(0);
  });

  it("crée l'article sur le site de l'appelant quand le corps ne donne pas de siteId", async () => {
    const { app, token } = await gerantEtAutreSite();

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/produits",
      headers: authHeader(token),
      payload: { type: "BIEN", libelle: "Câble sans site", prixVente: 1000 },
    });

    expect(reponse.statusCode).toBe(201);
    expect(reponse.json().siteId).toBe(siteId);
  });

  // le serveur n'écrasait l'auteur que si le client avait envoyé un userId : sans lui, la
  // modification d'un prix échouait en « champs obligatoires manquants » (400) alors que
  // l'auteur est connu de la session
  it("modifie le prix d'un article sans que le client ait à fournir userId, et historise l'appelant", async () => {
    const { app, token } = await gerantEtAutreSite();
    const article = db.insert(schema.produit).values({ siteId, type: "BIEN", libelle: "Câble", prixVente: 1000, coutRevient: 400 }).returning().get();

    const reponse = await app.inject({ method: "PATCH", url: `/api/v1/produits/${article.idProduit}`, headers: authHeader(token), payload: { prixVente: 1500 } });

    expect(reponse.statusCode).toBe(200);
    const historique = db.select().from(schema.historiquePrixProduit).where(eq(schema.historiquePrixProduit.idProduit, article.idProduit)).all();
    expect(historique).toHaveLength(1);
    expect(historique[0].utilisateurId).not.toBeNull();
    expect(historique[0].utilisateurId).not.toBe(userId);
  });

  it("met à jour un prix par import CSV sans userId dans le corps, et historise l'appelant", async () => {
    const { app, token } = await gerantEtAutreSite();
    const article = db.insert(schema.produit).values({ siteId, type: "BIEN", libelle: "Câble", prixVente: 1000, coutRevient: 400 }).returning().get();

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/produits/import-csv",
      headers: authHeader(token),
      payload: { contenuCsv: "Type,Libelle,Categorie,PrixVente,CoutRevient,SuiviStock,SeuilAlerte\r\nBIEN,Câble,,1800,,0," },
    });

    expect(reponse.statusCode).toBe(200);
    expect(reponse.json()).toEqual({ crees: 0, misAJour: 1, erreurs: [], stockInitialise: 0, stockIgnore: 0 });
    const historique = db.select().from(schema.historiquePrixProduit).where(eq(schema.historiquePrixProduit.idProduit, article.idProduit)).all();
    expect(historique).toHaveLength(1);
    expect(historique[0].utilisateurId).not.toBeNull();
  });
});

// 2.5.2 : PATCH /comptes-partages/:id ne vérifiait pas le site du compte ciblé (contrairement à
// la fiche, en GET) : un gérant lié au site A pouvait désactiver un compte de la boutique B,
// en changer le libellé, le nombre d'écrans ou les identifiants de connexion.
describe("Modification d'un compte partagé : cloisonnement multi-site (2.5.2)", () => {
  async function gerantEtCompteAutreSite() {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Gerant", prenom: "G", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
    const token = await connecter(app, "gerant1");
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const compte = db
      .insert(schema.comptePartageStreaming)
      .values({ siteId: autreSite, idFamille: 1, libelle: "Compte du site B", nombreEcransMax: 3 })
      .returning()
      .get();
    return { app, token, compte };
  }

  it("refuse (403) de modifier un compte partagé d'un autre site, sans rien changer", async () => {
    const { app, token, compte } = await gerantEtCompteAutreSite();

    const reponse = await app.inject({
      method: "PATCH",
      url: `/api/v1/comptes-partages/${compte.idComptePartage}`,
      headers: authHeader(token),
      payload: { libelle: "Détourné", actif: false },
    });

    expect(reponse.statusCode).toBe(403);
    const apres = db.select().from(schema.comptePartageStreaming).where(eq(schema.comptePartageStreaming.idComptePartage, compte.idComptePartage)).get()!;
    expect(apres.libelle).toBe("Compte du site B");
    expect(apres.actif).toBe(1);
  });

  it("un compte partagé inconnu reste signalé en 404, pas en 403", async () => {
    const { app, token } = await gerantEtCompteAutreSite();

    const reponse = await app.inject({ method: "PATCH", url: "/api/v1/comptes-partages/99999", headers: authHeader(token), payload: { libelle: "X" } });

    expect(reponse.statusCode).toBe(404);
  });

  it("autorise toujours la modification d'un compte de son propre site", async () => {
    const { app, token } = await gerantEtCompteAutreSite();
    const propre = db.insert(schema.comptePartageStreaming).values({ siteId, idFamille: 1, libelle: "Compte A", nombreEcransMax: 2 }).returning().get();

    const reponse = await app.inject({ method: "PATCH", url: `/api/v1/comptes-partages/${propre.idComptePartage}`, headers: authHeader(token), payload: { libelle: "Compte A bis" } });

    expect(reponse.statusCode).toBe(200);
    expect(reponse.json().libelle).toBe("Compte A bis");
  });
});

// 2.5.2 : POST /abonnes/fusion vérifiait seulement que les deux fiches sont du même site
// entre elles, pas que ce site est celui de l'appelant : un gérant du site A pouvait fusionner
// (donc supprimer) deux clients de la boutique B. Et sans userId dans le corps, la suppression
// était journalisée sans auteur.
describe("Fusion de doublons : cloisonnement multi-site et auteur (2.5.2, 11.5)", () => {
  async function gerantEtSites() {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const gerant = creerUtilisateur(db, { siteId, nom: "Gerant", prenom: "G", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
    const token = await connecter(app, "gerant1");
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const abonne = (site: number, nom: string, telephone: string) =>
      db.insert(schema.abonne).values({ siteId: site, nom, prenom: "X", telephone }).returning().get().idAbonne;
    return { app, token, gerant, autreSite, abonne };
  }

  it("refuse (403) de fusionner deux fiches d'un autre site, sans rien supprimer", async () => {
    const { app, token, autreSite, abonne } = await gerantEtSites();
    const principal = abonne(autreSite, "ClientB1", "691000001");
    const doublon = abonne(autreSite, "ClientB2", "691000002");

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/abonnes/fusion",
      headers: authHeader(token),
      payload: { idAbonnePrincipal: principal, idAbonneDoublon: doublon },
    });

    expect(reponse.statusCode).toBe(403);
    expect(db.select().from(schema.abonne).where(eq(schema.abonne.siteId, autreSite)).all()).toHaveLength(2);
    expect(db.select().from(schema.journalAudit).where(eq(schema.journalAudit.tableCible, "abonne")).all()).toHaveLength(0);
  });

  it("refuse aussi quand une seule des deux fiches est d'un autre site", async () => {
    const { app, token, autreSite, abonne } = await gerantEtSites();
    const propre = abonne(siteId, "ClientA", "691000003");
    const etranger = abonne(autreSite, "ClientB", "691000004");

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/abonnes/fusion",
      headers: authHeader(token),
      payload: { idAbonnePrincipal: propre, idAbonneDoublon: etranger },
    });

    expect(reponse.statusCode).toBe(403);
    expect(db.select().from(schema.abonne).all()).toHaveLength(2);
  });

  it("fusionne deux fiches de son site et journalise l'appelant même sans userId dans le corps", async () => {
    const { app, token, gerant, abonne } = await gerantEtSites();
    const principal = abonne(siteId, "ClientA1", "691000005");
    const doublon = abonne(siteId, "ClientA2", "691000006");

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/abonnes/fusion",
      headers: authHeader(token),
      payload: { idAbonnePrincipal: principal, idAbonneDoublon: doublon },
    });

    expect(reponse.statusCode).toBe(200);
    const audit = db.select().from(schema.journalAudit).where(eq(schema.journalAudit.tableCible, "abonne")).all();
    expect(audit).toHaveLength(1);
    expect(audit[0].utilisateurId).toBe(gerant.idUser);
  });
});

// 2.5.2, 11.5 : les opérations de stock enregistraient le siteId et l'auteur du CORPS. Un gérant
// pouvait rattacher un mouvement de stock d'un article de son site à une autre boutique (le
// stock de la boutique B se retrouvait faussé), et sans userId la requête échouait en
// « champs obligatoires manquants » alors que l'auteur est connu de la session.
describe("Opérations de stock : site de l'article et auteur de la session (2.5.2, 11.5)", () => {
  async function contexte() {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const gerant = creerUtilisateur(db, { siteId, nom: "Gerant", prenom: "G", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
    const token = await connecter(app, "gerant1");
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const produit = db.insert(schema.produit).values({ siteId, type: "BIEN", libelle: "Câble", prixVente: 2000, coutRevient: 700, suiviStock: 1, quantiteStock: 10 }).returning().get();
    const mouvements = () => db.select().from(schema.stockMouvement).where(eq(schema.stockMouvement.idProduit, produit.idProduit)).all();
    return { app, token, gerant, autreSite, produit, mouvements };
  }

  it("rattache l'achat au site de l'article et à l'appelant, malgré un siteId et un userId étrangers dans le corps", async () => {
    const { app, token, gerant, autreSite, produit, mouvements } = await contexte();

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/stock/achats",
      headers: authHeader(token),
      payload: { idProduit: produit.idProduit, siteId: autreSite, quantite: 4, coutUnitaire: 900, userId: userId },
    });

    expect(reponse.statusCode).toBe(201);
    expect(mouvements()).toHaveLength(1);
    expect(mouvements()[0].siteId).toBe(siteId);
    expect(mouvements()[0].utilisateurId).toBe(gerant.idUser);
  });

  it.each([
    ["l'achat", "/api/v1/stock/achats", { quantite: 2, coutUnitaire: 900 }],
    ["la casse", "/api/v1/stock/casses", { quantite: 1, motif: "Cassé au transport" }],
    ["l'inventaire", "/api/v1/stock/inventaires", { quantiteComptee: 3, motif: "Comptage" }],
  ])("accepte %s sans siteId ni userId dans le corps, et les déduit de l'article et de la session", async (_nom, url, corps) => {
    const { app, token, gerant, produit, mouvements } = await contexte();

    const reponse = await app.inject({ method: "POST", url, headers: authHeader(token), payload: { idProduit: produit.idProduit, ...corps } });

    expect(reponse.statusCode).toBe(201);
    expect(mouvements()).toHaveLength(1);
    expect(mouvements()[0].siteId).toBe(siteId);
    expect(mouvements()[0].utilisateurId).toBe(gerant.idUser);
  });

  it("accepte le transfert sans userId dans le corps et journalise l'appelant", async () => {
    const { app, token, gerant, autreSite, produit } = await contexte();
    await app.inject({ method: "POST", url: "/api/v1/stock/achats", headers: authHeader(token), payload: { idProduit: produit.idProduit, quantite: 10, coutUnitaire: 700 } });

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/stock/transferts",
      headers: authHeader(token),
      payload: { idProduitSource: produit.idProduit, siteDestinationId: autreSite, quantite: 3 },
    });

    expect(reponse.statusCode).toBe(201);
    const sortie = db.select().from(schema.stockMouvement).where(eq(schema.stockMouvement.typeMouvement, "TRANSFERT_SORTIE")).all();
    expect(sortie).toHaveLength(1);
    expect(sortie[0].utilisateurId).toBe(gerant.idUser);
  });

  it("un administrateur qui réceptionne un article d'un autre site rattache le mouvement à ce site", async () => {
    const { app, autreSite } = await contexte();
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const tokenAdmin = await connecter(app, "admin1");
    const articleB = db.insert(schema.produit).values({ siteId: autreSite, type: "BIEN", libelle: "Câble B", prixVente: 2000, coutRevient: 700, suiviStock: 1 }).returning().get();

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/stock/achats",
      headers: authHeader(tokenAdmin),
      payload: { idProduit: articleB.idProduit, quantite: 5, coutUnitaire: 700 },
    });

    expect(reponse.statusCode).toBe(201);
    const mouvement = db.select().from(schema.stockMouvement).where(eq(schema.stockMouvement.idProduit, articleB.idProduit)).get()!;
    expect(mouvement.siteId).toBe(autreSite);
  });
});

// Constaté en test grandeur nature : le navigateur garde le rôle reçu à la connexion et ne le relit jamais.
// Un gérant rétrogradé en caissier pendant sa session voyait encore « Importer CSV », Administration…,
// avec de faux états vides (« Aucun encaissement aujourd'hui ») au lieu d'un accès refusé. Cette route
// lui permet de relire son profil réel (rôle et site de la base, jamais ceux figés dans le jeton).
describe("GET /api/v1/auth/moi : profil courant (2.5.1, 11.2)", () => {
  it("renvoie le profil de la base, sans le hash du mot de passe", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const reponse = await app.inject({ method: "GET", url: "/api/v1/auth/moi", headers: authHeader(token) });

    expect(reponse.statusCode).toBe(200);
    // une seule boutique : aucun nom à rappeler à l'écran
    expect(reponse.json()).toEqual({ idUser: userId, siteId, nom: "A", prenom: "B", identifiant: "caissier1", role: "CAISSIER", idApporteur: null, boutique: null });
    expect(JSON.stringify(reponse.json())).not.toMatch(/hash|motDePasse/i);
  });

  it("renvoie le rôle ACTUEL de la base, même si le jeton en annonce un autre (rôle changé en cours de session)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Gerant", prenom: "G", identifiant: "gerant1", motDePasse: "motdepasse-secret", role: "GERANT" });
    const token = await connecter(app, "gerant1");
    db.update(schema.utilisateur).set({ role: "CAISSIER" }).where(eq(schema.utilisateur.identifiant, "gerant1")).run();

    const reponse = await app.inject({ method: "GET", url: "/api/v1/auth/moi", headers: authHeader(token) });

    expect(reponse.statusCode).toBe(200);
    expect(reponse.json().role).toBe("CAISSIER");
  });

  it("refuse (401) sans jeton, et pour un compte désactivé depuis la connexion", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    expect((await app.inject({ method: "GET", url: "/api/v1/auth/moi" })).statusCode).toBe(401);

    db.update(schema.utilisateur).set({ actif: 0 }).where(eq(schema.utilisateur.idUser, userId)).run();
    expect((await app.inject({ method: "GET", url: "/api/v1/auth/moi", headers: authHeader(token) })).statusCode).toBe(401);
  });
});

describe("GET /api/v1/audit : pagination (11.5)", () => {
  it("borne la liste, remonte avec le curseur et refuse une limite ou un curseur invalides (400)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const token = await connecter(app, "admin1");
    const valeurs = Array.from({ length: 300 }, (_, i) => ({ utilisateurId: userId, action: "MODIFICATION" as const, tableCible: "produit", idCible: String(i) }));
    db.insert(schema.journalAudit).values(valeurs).run();

    const premiere = await app.inject({ method: "GET", url: "/api/v1/audit", headers: authHeader(token) });
    expect(premiere.statusCode).toBe(200);
    expect(premiere.json()).toHaveLength(200);

    const derniere = premiere.json()[199].curseur;
    const suite = await app.inject({ method: "GET", url: `/api/v1/audit?limite=500&curseur=${encodeURIComponent(derniere)}`, headers: authHeader(token) });
    const dejaVus = new Set(premiere.json().map((e: { curseur: string }) => e.curseur));
    expect(suite.json().some((e: { curseur: string }) => dejaVus.has(e.curseur))).toBe(false);
    expect(suite.json().length).toBeGreaterThan(0);

    for (const url of ["/api/v1/audit?limite=abc", "/api/v1/audit?limite=0", "/api/v1/audit?curseur=abc"]) {
      const refus = await app.inject({ method: "GET", url, headers: authHeader(token) });
      expect(refus.statusCode, url).toBe(400);
      expect(refus.json().erreur).toEqual(expect.any(String));
    }
  });

  // spec 11.5 : « création de facture, encaissement » — au journal, mais hors du périmètre par défaut (chaque vente ajoute deux lignes)
  it("montre les factures et les encaissements dans le périmètre « ventes », pas par défaut, et refuse un périmètre inconnu (400)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "D", identifiant: "admin1", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const token = await connecter(app, "admin1");
    const f = db.insert(schema.facture).values({ siteId, statut: "VALIDEE", montantTotal: 5000, creePar: userId }).returning().get();
    db.insert(schema.paiement).values({ idFacture: f.idFacture, mode: "CASH", montant: 5000, utilisateurId: userId }).run();

    const parDefaut = await app.inject({ method: "GET", url: "/api/v1/audit", headers: authHeader(token) });
    const ventes = await app.inject({ method: "GET", url: "/api/v1/audit?perimetre=ventes", headers: authHeader(token) });
    const refus = await app.inject({ method: "GET", url: "/api/v1/audit?perimetre=n-importe-quoi", headers: authHeader(token) });

    expect(parDefaut.json().some((e: { tableCible: string }) => e.tableCible === "facture" || e.tableCible === "paiement")).toBe(false);
    expect(ventes.json().map((e: { tableCible: string }) => e.tableCible).sort()).toEqual(["facture", "paiement"]);
    expect(refus.statusCode).toBe(400);
    expect(refus.json().erreur).toMatch(/périmètre/i);
  });
});

// docs/exploitation.md §3 : restaurer sur un autre poste sans copier `logos/` ni `sav-photos/` est un cas
// prévu. La base référence alors des fichiers absents ; l'API répondait « Erreur interne du serveur » (500).
describe("Fichiers de logo et de photos SAV absents du disque (restauration sur un autre poste)", () => {
  it("GET /entreprise/logo répond 404 lisible quand le fichier du logo a disparu", async () => {
    const dossierVide = mkdtempSync(join(tmpdir(), "mboapilot-test-logo-absent-"));
    try {
      const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
      db.update(schema.entreprise).set({ logoUrl: "entreprise-1.png" }).where(eq(schema.entreprise.idEntreprise, idEntreprise)).run();
      const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST, dossierLogos: dossierVide });
      const token = await connecter(app);

      const reponse = await app.inject({ method: "GET", url: "/api/v1/entreprise/logo", headers: authHeader(token) });

      expect(reponse.statusCode).toBe(404);
      expect(reponse.json().erreur).toMatch(/logo/i);
    } finally {
      rmSync(dossierVide, { recursive: true, force: true });
    }
  });

  it("GET /sav/photos/:id répond 404 lisible quand le fichier de la photo a disparu", async () => {
    const dossierVide = mkdtempSync(join(tmpdir(), "mboapilot-test-photo-absente-"));
    try {
      const dossier = db.insert(schema.savDossier).values({ siteId, clientNom: "Client", clientTelephone: "699999999", descriptionPanne: "Panne", sousGarantie: 0 }).returning().get();
      const photo = db.insert(schema.savPhoto).values({ idDossierSav: dossier.idDossierSav, nomFichier: "absente.jpg", nomFichierOriginal: "avant.jpg", typeMime: "image/jpeg" }).returning().get();
      const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST, dossierPhotosSav: dossierVide });
      const token = await connecter(app);

      const reponse = await app.inject({ method: "GET", url: `/api/v1/sav/photos/${photo.idPhoto}`, headers: authHeader(token) });

      expect(reponse.statusCode).toBe(404);
      expect(reponse.json().erreur).toMatch(/photo/i);
    } finally {
      rmSync(dossierVide, { recursive: true, force: true });
    }
  });
});

// Le nom d'origine de la photo vient du client et était enregistré tel quel (aucune limite de longueur) ; il est ensuite renvoyé dans le détail du dossier et affiché en infobulle.
describe("Photo SAV : nom de fichier d'origine", () => {
  async function envoyerPhotoNommee(nom: string) {
    const dossierTemp = mkdtempSync(join(tmpdir(), "mboapilot-test-photo-nom-"));
    try {
      const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST, dossierPhotosSav: dossierTemp });
      const token = await connecter(app);
      const dossier = db.insert(schema.savDossier).values({ siteId, clientNom: "Client", clientTelephone: "699999999", descriptionPanne: "Panne", sousGarantie: 0 }).returning().get();
      const frontiere = "----mboapilot-test-boundary";
      const reponse = await app.inject({
        method: "POST",
        url: `/api/v1/sav/dossiers/${dossier.idDossierSav}/photos`,
        headers: { ...authHeader(token), "content-type": `multipart/form-data; boundary=${frontiere}` },
        payload: Buffer.concat([
          Buffer.from(`--${frontiere}\r\nContent-Disposition: form-data; name="file"; filename="${nom}"\r\nContent-Type: image/jpeg\r\n\r\n`),
          JPEG_FACTICE,
          Buffer.from(`\r\n--${frontiere}--\r\n`),
        ]),
      });
      return { reponse, fichiers: readdirSync(dossierTemp) };
    } finally {
      rmSync(dossierTemp, { recursive: true, force: true });
    }
  }

  it("raccourcit un nom de 5 000 caractères à 100 au plus", async () => {
    const { reponse } = await envoyerPhotoNommee(`${"a".repeat(5000)}.jpg`);
    expect(reponse.statusCode).toBe(201);
    expect(reponse.json().nomFichierOriginal.length).toBeLessThanOrEqual(100);
  });
});

describe("POST /api/v1/auth/mot-de-passe : changer son propre mot de passe (2.5.1)", () => {
  it("change le mot de passe de l'appelant ; l'ancien est refusé à la connexion, le nouveau accepté", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mot-de-passe",
      headers: authHeader(token),
      payload: { motDePasseActuel: "motdepasse-secret", nouveauMotDePasse: "nouveau-motdepasse-42" },
    });

    expect(reponse.statusCode).toBe(200);
    const ancien = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { identifiant: "caissier1", motDePasse: "motdepasse-secret" } });
    expect(ancien.statusCode).toBe(401);
    const nouveau = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { identifiant: "caissier1", motDePasse: "nouveau-motdepasse-42" } });
    expect(nouveau.statusCode).toBe(200);
  });

  it("refuse (400) un mot de passe actuel incorrect, sans rien changer", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const reponse = await app.inject({ method: "POST", url: "/api/v1/auth/mot-de-passe", headers: authHeader(token), payload: { motDePasseActuel: "faux", nouveauMotDePasse: "nouveau-motdepasse-42" } });

    expect(reponse.statusCode).toBe(400);
    expect(reponse.json().erreur).toMatch(/actuel est incorrect/i);
    expect((await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { identifiant: "caissier1", motDePasse: "motdepasse-secret" } })).statusCode).toBe(200);
  });

  it("exige d'être connecté (401) et un corps valide (400, jamais 500)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    expect((await app.inject({ method: "POST", url: "/api/v1/auth/mot-de-passe", payload: { motDePasseActuel: "a", nouveauMotDePasse: "b" } })).statusCode).toBe(401);

    const token = await connecter(app);
    const sansCorps = await app.inject({ method: "POST", url: "/api/v1/auth/mot-de-passe", headers: authHeader(token) });
    expect(sansCorps.statusCode).toBe(400);
  });
});

describe("POST /api/v1/factures/:id/avoir : remboursement enregistré avec l'avoir", () => {
  it("rembourse l'avoir en espèces (paiement négatif sur la facture d'origine) et renvoie le montant remboursé", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Gerant", prenom: "G", identifiant: "gerant-avoir", motDePasse: "motdepasse-secret", role: "GERANT" });
    const token = await connecter(app, "gerant-avoir");
    const facture = db.insert(schema.facture).values({ siteId, statut: "VALIDEE", montantTotal: 5000, creePar: userId }).returning().get();
    const ligne = db.insert(schema.ligneVente).values({ idFacture: facture.idFacture, quantite: 1, prixApplique: 5000 }).returning().get();
    db.insert(schema.paiement).values({ idFacture: facture.idFacture, mode: "CASH", montant: 5000, utilisateurId: userId }).run();

    const reponse = await app.inject({
      method: "POST",
      url: `/api/v1/factures/${facture.idFacture}/avoir`,
      headers: authHeader(token),
      payload: { lignes: [{ idLigneOrigine: ligne.idLigne, quantite: 1 }], restituerStock: false, remboursement: { mode: "CASH" } },
    });

    expect(reponse.statusCode).toBe(201);
    expect(reponse.json()).toMatchObject({ montantTotal: -5000, montantRembourse: 5000 });
    expect(db.select().from(schema.paiement).where(eq(schema.paiement.idFacture, facture.idFacture)).all().map((p) => p.montant).sort((a, b) => a - b)).toEqual([-5000, 5000]);
  });

  it("refuse (400) un remboursement non dû, sans émettre d'avoir", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Gerant", prenom: "G", identifiant: "gerant-avoir2", motDePasse: "motdepasse-secret", role: "GERANT" });
    const token = await connecter(app, "gerant-avoir2");
    const facture = db.insert(schema.facture).values({ siteId, statut: "VALIDEE", montantTotal: 5000, creePar: userId }).returning().get();
    const ligne = db.insert(schema.ligneVente).values({ idFacture: facture.idFacture, quantite: 1, prixApplique: 5000 }).returning().get();

    const reponse = await app.inject({
      method: "POST",
      url: `/api/v1/factures/${facture.idFacture}/avoir`,
      headers: authHeader(token),
      payload: { lignes: [{ idLigneOrigine: ligne.idLigne, quantite: 1 }], restituerStock: false, remboursement: { mode: "CASH" } },
    });

    expect(reponse.statusCode).toBe(400);
    expect(reponse.json().erreur).toMatch(/rembours/i);
    expect(db.select().from(schema.facture).where(eq(schema.facture.type, "AVOIR")).all()).toHaveLength(0);
  });
});

describe("PUT /api/v1/licence/expiration : prolonger l'abonnement (10.4, pilote)", () => {
  const dansUnAn = () => new Date(Date.now() + 400 * 24 * 3600 * 1000).toISOString().slice(0, 10);

  it("un administrateur prolonge la licence et reçoit le nouvel état", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "A", identifiant: "admin-licence", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const token = await connecter(app, "admin-licence");
    const date = dansUnAn();

    const reponse = await app.inject({ method: "PUT", url: "/api/v1/licence/expiration", headers: authHeader(token), payload: { dateExpiration: date } });

    expect(reponse.statusCode).toBe(200);
    expect(reponse.json()).toMatchObject({ dateExpirationAbonnement: date, etat: "ACTIVE" });
    expect(reponse.json().joursRestantsAbonnement).toBeGreaterThan(390);
  });

  it("refuse (403) un caissier", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const reponse = await app.inject({ method: "PUT", url: "/api/v1/licence/expiration", headers: authHeader(token), payload: { dateExpiration: dansUnAn() } });

    expect(reponse.statusCode).toBe(403);
  });

  it("refuse (400) une date invalide ou passée, et un corps absent, jamais un 500", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "A", identifiant: "admin-licence2", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const token = await connecter(app, "admin-licence2");

    expect((await app.inject({ method: "PUT", url: "/api/v1/licence/expiration", headers: authHeader(token), payload: { dateExpiration: "2020-01-01" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "PUT", url: "/api/v1/licence/expiration", headers: authHeader(token), payload: { dateExpiration: "demain" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "PUT", url: "/api/v1/licence/expiration", headers: authHeader(token) })).statusCode).toBe(400);
  });

  it("reste possible en mode dégradé : c'est là qu'on en a besoin", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    creerUtilisateur(db, { siteId, nom: "Admin", prenom: "A", identifiant: "admin-licence3", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const token = await connecter(app, "admin-licence3");
    db.insert(schema.licence).values({ empreinteInstallation: "e", dateExpirationAbonnement: "2026-10-01", derniereRevalidationReussie: new Date().toISOString() }).run();
    const bloque = await app.inject({ method: "POST", url: "/api/v1/sav/dossiers", headers: authHeader(token), payload: { descriptionPanne: "x", sousGarantie: false } });
    expect(bloque.statusCode).toBe(403); // lecture seule : une écriture ordinaire est refusée

    const reponse = await app.inject({ method: "PUT", url: "/api/v1/licence/expiration", headers: authHeader(token), payload: { dateExpiration: dansUnAn() } });

    expect(reponse.statusCode).toBe(200);
    expect(reponse.json().etat).toBe("ACTIVE");
  });
});


// 2.5.2, 11.3 : un apporteur est commun à l'entreprise, mais chaque boutique ne voit de lui que ses propres clients, son
// chiffre d'affaires et ses commissions. L'administrateur et l'apporteur lui-même gardent la vue complète.
describe("Fiche et suivi des apporteurs : cloisonnement par boutique", () => {
  let idApporteur: number;

  beforeEach(() => {
    const idEntreprise = db.select().from(schema.site).get()!.idEntreprise;
    const siteB = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const apporteur = db.insert(schema.sousDistributeur).values({ nom: "Apporteur commun" }).returning().get();
    idApporteur = apporteur.idApporteur;
    creerUtilisateur(db, { siteId: siteB, nom: "G", prenom: "B", identifiant: "gerant-b", motDePasse: "motdepasse-secret", role: "GERANT" });
    creerUtilisateur(db, { siteId, nom: "Ad", prenom: "A", identifiant: "admin-a", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    creerUtilisateur(db, { siteId, nom: "Ap", prenom: "A", identifiant: "apporteur-1", motDePasse: "motdepasse-secret", role: "APPORTEUR", idApporteur });
    for (const [site, nom, telephone] of [[siteId, "ClientDuSiteA", "690000001"], [siteB, "ClientDuSiteB", "690000002"]] as const) {
      const abonne = db.insert(schema.abonne).values({ siteId: site, nom, prenom: "C", telephone, apporteurId: idApporteur }).returning().get();
      const facture = db.insert(schema.facture).values({ siteId: site, idAbonne: abonne.idAbonne, statut: "VALIDEE", montantTotal: 13000, creePar: userId }).returning().get();
      db.insert(schema.ligneVente).values({ idFacture: facture.idFacture, prixApplique: 13000 }).run();
    }
  });

  async function fiche(identifiant: string) {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app, identifiant);
    const reponse = await app.inject({ method: "GET", url: `/api/v1/apporteurs/${idApporteur}/fiche`, headers: authHeader(token) });
    return { app, token, corps: reponse.json() };
  }

  it("le gérant d'une boutique ne voit que les clients et le chiffre d'affaires de sa boutique", async () => {
    const { corps } = await fiche("gerant-b");

    expect(corps.abonnes.map((a: { nom: string }) => a.nom)).toEqual(["ClientDuSiteB"]);
    expect(corps.chiffreAffaires).toBe(13000);
  });

  it("l'administrateur voit toutes les boutiques", async () => {
    const { corps } = await fiche("admin-a");

    expect(corps.abonnes).toHaveLength(2);
    expect(corps.chiffreAffaires).toBe(26000);
  });

  it("l'apporteur voit tous ses clients, quelle que soit la boutique", async () => {
    const { corps } = await fiche("apporteur-1");

    expect(corps.abonnes).toHaveLength(2);
    expect(corps.chiffreAffaires).toBe(26000);
  });

  it("le suivi des apporteurs du tableau de bord est cloisonné de la même façon", async () => {
    const { app, token: tokenGerant } = await fiche("gerant-b");
    const tokenAdmin = await connecter(app, "admin-a");

    const gerant = await app.inject({ method: "GET", url: "/api/v1/tableau-bord/apporteurs", headers: authHeader(tokenGerant) });
    const admin = await app.inject({ method: "GET", url: "/api/v1/tableau-bord/apporteurs", headers: authHeader(tokenAdmin) });

    expect(gerant.json()[0].chiffreAffaires).toBe(13000);
    expect(admin.json()[0].chiffreAffaires).toBe(26000);
  });
});

// 11.2 : constaté en test grandeur nature — un mot de passe réinitialisé « après compromission » (ou changé par l'utilisateur
// lui-même) laissait l'ancien jeton valable jusqu'à 12 h : un jeton volé survivait au remède. Le jeton porte désormais
// l'empreinte du mot de passe avec lequel il a été émis ; il est refusé dès que le mot de passe change.
describe("Session et changement de mot de passe (11.2)", () => {
  async function moi(app: FastifyInstance, token: string) {
    return (await app.inject({ method: "GET", url: "/api/v1/auth/moi", headers: authHeader(token) })).statusCode;
  }

  it("un jeton émis avant la réinitialisation du mot de passe par l'administrateur est refusé", async () => {
    creerUtilisateur(db, { siteId, nom: "Ad", prenom: "A", identifiant: "admin-a", motDePasse: "motdepasse-secret", role: "ADMINISTRATEUR" });
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const jetonVole = await connecter(app);
    const jetonAdmin = await connecter(app, "admin-a");
    expect(await moi(app, jetonVole)).toBe(200);

    const reinit = await app.inject({ method: "POST", url: `/api/v1/utilisateurs/${userId}/mot-de-passe`, headers: authHeader(jetonAdmin), payload: { motDePasse: "nouveau-secret-123" } });
    expect(reinit.statusCode).toBe(200);

    expect(await moi(app, jetonVole)).toBe(401);
    const frais = await connecter(app, "caissier1", "nouveau-secret-123");
    expect(await moi(app, frais)).toBe(200);
  });

  it("un jeton émis avant le changement de son propre mot de passe est refusé, la réponse en fournit un neuf", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const ancien = await connecter(app);

    const reponse = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mot-de-passe",
      headers: authHeader(ancien),
      payload: { motDePasseActuel: "motdepasse-secret", nouveauMotDePasse: "autre-secret-456" },
    });

    expect(reponse.statusCode).toBe(200);
    expect(await moi(app, ancien)).toBe(401);
    const neuf = reponse.json().token as string;
    expect(neuf).toBeTypeOf("string");
    expect(await moi(app, neuf)).toBe(200);
  });

  it("un jeton valide reste valide tant que le mot de passe ne change pas (changement de rôle, nouvelle connexion)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const premier = await connecter(app);
    const second = await connecter(app);

    expect(await moi(app, premier)).toBe(200);
    expect(await moi(app, second)).toBe(200);
  });

  it("un jeton d'un ancien format, sans empreinte de mot de passe, est refusé (reconnexion nécessaire une fois)", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    await app.ready();
    const ancienFormat = app.jwt.sign({ idUser: userId, siteId, role: "CAISSIER", idApporteur: null });

    expect(await moi(app, ancienFormat)).toBe(401);
  });
});

// Constaté par un test de robustesse de toutes les routes : un identifiant en tableau ou en objet dans le corps d'une requête
// donnait une erreur interne (500) ; c'est un « introuvable » ou une demande invalide (4xx).
describe("Identifiants illisibles dans un corps de requête : jamais d'erreur interne", () => {
  const ILLISIBLES = [[], {}, [1], { a: 1 }, true];

  it.each(ILLISIBLES)("POST /api/v1/paiements-mobiles avec idFacture = %j", async (illisible) => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const reponse = await app.inject({ method: "POST", url: "/api/v1/paiements-mobiles", headers: authHeader(token), payload: { idFacture: illisible, telephone: "690000000" } });

    expect(reponse.statusCode).toBeGreaterThanOrEqual(400);
    expect(reponse.statusCode).toBeLessThan(500);
  });

  it.each(ILLISIBLES)("POST /api/v1/sav/dossiers avec idAbonne = %j", async (illisible) => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const reponse = await app.inject({ method: "POST", url: "/api/v1/sav/dossiers", headers: authHeader(token), payload: { idAbonne: illisible, descriptionPanne: "Panne", sousGarantie: false } });

    expect(reponse.statusCode).toBeLessThan(500);
  });

  it.each(ILLISIBLES)("POST /api/v1/stock/achats avec idProduit = %j", async (illisible) => {
    creerUtilisateur(db, { siteId, nom: "G", prenom: "A", identifiant: "gerant-x", motDePasse: "motdepasse-secret", role: "GERANT" });
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app, "gerant-x");

    const reponse = await app.inject({ method: "POST", url: "/api/v1/stock/achats", headers: authHeader(token), payload: { idProduit: illisible, quantite: 1, coutUnitaire: 1 } });

    expect(reponse.statusCode).toBeLessThan(500);
  });
});

// Constaté par une matrice rôle × route : GET /entreprise était ouverte à tous les rôles et renvoyait tous les réglages, y compris
// à l'apporteur, un partenaire externe : taux de commission interne des vendeurs, plafond de remise des caissiers, durées de
// conservation, adresse réseau de l'imprimante du site. Il n'a besoin que de l'identité de l'entreprise et de la politique de
// mot de passe (sa fenêtre de changement de mot de passe).
describe("GET /api/v1/entreprise : un apporteur ne reçoit que l'essentiel", () => {
  async function entreprise(identifiant: string) {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app, identifiant);
    const reponse = await app.inject({ method: "GET", url: "/api/v1/entreprise", headers: authHeader(token) });
    return { statut: reponse.statusCode, corps: reponse.json() };
  }

  beforeEach(() => {
    const apporteur = db.insert(schema.sousDistributeur).values({ nom: "Apporteur externe" }).returning().get();
    creerUtilisateur(db, { siteId, nom: "Ap", prenom: "E", identifiant: "apporteur-ext", motDePasse: "motdepasse-secret", role: "APPORTEUR", idApporteur: apporteur.idApporteur });
    db.update(schema.entreprise).set({ tauxCommissionVendeurDefaut: 100, plafondRemiseCaissierPourcent: 15 }).run();
    db.update(schema.site).set({ imprimanteHote: "192.168.1.50", imprimantePort: 9100 }).run();
  });

  it("l'apporteur reçoit l'identité de l'entreprise et la politique de mot de passe, rien d'interne", async () => {
    const { statut, corps } = await entreprise("apporteur-ext");

    expect(statut).toBe(200);
    expect(corps.entreprise.nom).toBe("Boutique Test");
    expect(corps.entreprise.politiqueMdpLongueurMin).toBeTypeOf("number");
    expect(corps.entreprise).not.toHaveProperty("tauxCommissionVendeurDefaut");
    expect(corps.entreprise).not.toHaveProperty("plafondRemiseCaissierPourcent");
    expect(corps.entreprise).not.toHaveProperty("dureeConservationDonneesJours");
    expect(corps.entreprise).not.toHaveProperty("tauxGarantiePourcent");
    expect(corps.site).not.toHaveProperty("imprimanteHote");
    expect(JSON.stringify(corps)).not.toContain("192.168.1.50");
  });

  it("un caissier garde les réglages dont la caisse a besoin, mais pas le taux de commission vendeur", async () => {
    const { corps } = await entreprise("caissier1");

    expect(corps.entreprise.plafondRemiseCaissierPourcent).toBe(15);
    expect(corps.entreprise.tauxCommissionVendeurDefaut).toBeNull();
    expect(corps.site.imprimanteHote).toBe("192.168.1.50");
  });
});

// Catalogue de départ (annexe 14.1) : un gérant charge les tarifs des opérateurs en un clic ; le personnel de vente ne le peut pas.
describe("Catalogue de départ : /api/v1/catalogue/depart", () => {
  beforeEach(() => {
    creerUtilisateur(db, { siteId, nom: "G", prenom: "A", identifiant: "gerant-depart", motDePasse: "motdepasse-secret", role: "GERANT" });
  });

  async function appeler(identifiant: string, methode: "GET" | "POST", payload?: unknown) {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app, identifiant);
    const reponse = await app.inject({ method: methode, url: "/api/v1/catalogue/depart", headers: authHeader(token), payload: payload as never });
    return { statut: reponse.statusCode, corps: reponse.json() };
  }

  it("un gérant liste les opérateurs proposés", async () => {
    const { statut, corps } = await appeler("gerant-depart", "GET");

    expect(statut).toBe(200);
    expect(corps.map((o: { libelle: string }) => o.libelle)).toEqual(["CANAL+", "DStv", "StarTimes", "24H Sport", "Moreplex", "Streaming et IPTV"]);
  });

  it("un gérant charge CANAL+ : les formules arrivent dans le catalogue de vente, avec le résumé", async () => {
    const charge = await appeler("gerant-depart", "POST", { operateurs: ["canal-plus"] });

    expect(charge.statut).toBe(201);
    expect(charge.corps.crees).toMatchObject({ familles: 1, formules: 5, kits: 4, options: 5 });
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app, "gerant-depart");
    const catalogue = (await app.inject({ method: "GET", url: "/api/v1/catalogue", headers: authHeader(token) })).json();
    const canal = catalogue.find((f: { libelle: string }) => f.libelle === "CANAL+");
    expect(canal.formules.map((f: { libelle: string }) => f.libelle)).toContain("TOUT CANAL+");
  });

  it("un opérateur inconnu ou une sélection vide donne une erreur claire, jamais un 500", async () => {
    const inconnu = await appeler("gerant-depart", "POST", { operateurs: ["nimporte"] });
    const vide = await appeler("gerant-depart", "POST", { operateurs: [] });
    const absent = await appeler("gerant-depart", "POST", {});

    expect([inconnu.statut, vide.statut, absent.statut]).toEqual([400, 400, 400]);
    expect(inconnu.corps.erreur).toMatch(/inconnu/i);
    expect(vide.corps.erreur).toMatch(/au moins un opérateur/i);
  });

  it("un caissier ne peut ni lister ni charger", async () => {
    const famillesAvant = db.select().from(schema.familleAbonnement).all().length;

    expect((await appeler("caissier1", "GET")).statut).toBe(403);
    expect((await appeler("caissier1", "POST", { operateurs: ["canal-plus"] })).statut).toBe(403);
    expect(db.select().from(schema.familleAbonnement).all()).toHaveLength(famillesAvant);
  });
});

// 7.1, 7.2, 7.4 : le jour de la vente est celui du serveur (heure de Douala), comme pour le job quotidien et les alertes. Une
// date envoyée par le poste n'est pas fiable : un caissier pouvait antidater un recrutement (abonnement « actif » déjà fini),
// le dater de l'an prochain, ou contourner le contrôle d'expiration de la migration.
describe("Abonnements : la date du jour vient du serveur, jamais du poste (7.1, 7.2, 7.4)", () => {
  const veille = () => new Date(dateDouala().getTime() - 24 * 3600 * 1000).toISOString().slice(0, 10);

  async function recruter(app: FastifyInstance, token: string, charge: Record<string, unknown> = {}) {
    return app.inject({
      method: "POST",
      url: "/api/v1/recrutements",
      headers: authHeader(token),
      payload: { siteId, userId, aujourdHui: jourDouala(), abonne: { nom: "Nga", prenom: "Paul", telephone: "690000000" }, idFormule, montantEncaisse: 13000, ...charge },
    });
  }

  it("un recrutement ignore la date du poste : l'abonnement démarre aujourd'hui, à Douala", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const reponse = await recruter(app, token, { aujourdHui: "2020-01-01" });

    expect(reponse.statusCode).toBe(201);
    const abonnement = db.select().from(schema.abonnement).where(eq(schema.abonnement.numeroAbonnement, reponse.json().numeroAbonnement)).get();
    expect(abonnement?.dateDebut).toBe(jourDouala());
  });

  it("un recrutement ignore aussi une date de début imposée par le poste", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const reponse = await recruter(app, token, { dateDebut: "2020-01-01" });

    expect(reponse.statusCode).toBe(201);
    const abonnement = db.select().from(schema.abonnement).where(eq(schema.abonnement.numeroAbonnement, reponse.json().numeroAbonnement)).get();
    expect(abonnement?.dateDebut).toBe(jourDouala());
  });

  it("un recrutement sans date du poste réussit : le serveur connaît le jour", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const reponse = await recruter(app, token, { aujourdHui: undefined });

    expect(reponse.statusCode).toBe(201);
  });

  it("une date du poste mal formée ne produit plus d'erreur « Invalid time value »", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);

    const reponse = await recruter(app, token, { aujourdHui: "demain" });

    expect(reponse.statusCode).toBe(201);
  });

  it("un réabonnement ignore la date du poste : la nouvelle échéance part d'aujourd'hui", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const { numeroAbonnement } = (await recruter(app, token)).json();
    db.update(schema.abonnement).set({ dateDebut: "2025-01-01", dateFin: "2025-01-30", statut: "EXPIRE" }).where(eq(schema.abonnement.numeroAbonnement, numeroAbonnement)).run();

    const reponse = await app.inject({
      method: "POST",
      url: `/api/v1/abonnements/${numeroAbonnement}/reabonnements`,
      headers: authHeader(token),
      payload: { siteId, userId, aujourdHui: "2025-01-15", montantEncaisse: 13000 },
    });

    expect(reponse.statusCode).toBe(200);
    const abonnement = db.select().from(schema.abonnement).where(eq(schema.abonnement.numeroAbonnement, numeroAbonnement)).get();
    expect(abonnement?.dateDebut).toBe(jourDouala());
  });

  it("la migration d'un abonnement dont la date de fin est dépassée reste refusée, même antidatée", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const { numeroAbonnement } = (await recruter(app, token)).json();
    const idFormuleSuperieure = db
      .insert(schema.formule)
      .values({ idFamille: db.select().from(schema.formule).where(eq(schema.formule.idFormule, idFormule)).get()!.idFamille, libelle: "PREMIUM", prix: 28000, rang: 5 })
      .returning()
      .get().idFormule;
    // le job quotidien n'a pas encore tourné : la date de fin est passée mais le statut affiche encore ACTIF
    db.update(schema.abonnement).set({ dateDebut: "2025-01-01", dateFin: veille(), statut: "ACTIF" }).where(eq(schema.abonnement.numeroAbonnement, numeroAbonnement)).run();

    const reponse = await app.inject({
      method: "POST",
      url: `/api/v1/abonnements/${numeroAbonnement}/changement-formule`,
      headers: authHeader(token),
      payload: { siteId, userId, aujourdHui: veille(), idNouvelleFormule: idFormuleSuperieure, montantEncaisse: 15000 },
    });

    expect(reponse.statusCode).toBe(400);
    expect(reponse.json().erreur).toContain("abonnement actif");
    const abonnement = db.select().from(schema.abonnement).where(eq(schema.abonnement.numeroAbonnement, numeroAbonnement)).get();
    expect(abonnement?.idFormule).toBe(idFormule);
  });
});

describe("POST /api/v1/abonnements/:numeroAbonnement/changement-formule : total attendu (7.4)", () => {
  it("refuse en 400 sans rien encaisser quand le prix de la formule a changé depuis l'affichage", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const idFamille = db.select().from(schema.formule).where(eq(schema.formule.idFormule, idFormule)).get()!.idFamille;
    const idSuperieure = db.insert(schema.formule).values({ idFamille, libelle: "PREMIUM", prix: 28000, rang: 5 }).returning().get().idFormule;
    const { numeroAbonnement } = (
      await app.inject({
        method: "POST",
        url: "/api/v1/recrutements",
        headers: authHeader(token),
        payload: { abonne: { nom: "Nga", prenom: "Paul", telephone: "690000000" }, idFormule, montantEncaisse: 13000 },
      })
    ).json();
    // le gérant relève le prix pendant que la fenêtre de migration est ouverte
    db.update(schema.formule).set({ prix: 30000 }).where(eq(schema.formule.idFormule, idSuperieure)).run();
    const facturesAvant = db.select().from(schema.facture).all().length;

    const refus = await app.inject({
      method: "POST",
      url: `/api/v1/abonnements/${numeroAbonnement}/changement-formule`,
      headers: authHeader(token),
      payload: { idNouvelleFormule: idSuperieure, montantEncaisse: 15000, totalAttendu: 15000 },
    });

    expect(refus.statusCode).toBe(400);
    expect(refus.json().erreur).toMatch(/prix a changé/i);
    expect(db.select().from(schema.facture).all()).toHaveLength(facturesAvant);
    expect(db.select().from(schema.paiement).all()).toHaveLength(1); // seul le paiement du recrutement
    expect(db.select().from(schema.abonnement).where(eq(schema.abonnement.numeroAbonnement, numeroAbonnement)).get()?.idFormule).toBe(idFormule);

    const accepte = await app.inject({
      method: "POST",
      url: `/api/v1/abonnements/${numeroAbonnement}/changement-formule`,
      headers: authHeader(token),
      payload: { idNouvelleFormule: idSuperieure, montantEncaisse: 17000, totalAttendu: 17000 },
    });
    expect(accepte.statusCode).toBe(200);
  });
});

// 11.2 : session glissante. Un jeton vaut 12 h depuis la connexion : un caissier connecté à 8 h était éjecté à 20 h, en pleine vente,
// et perdait son ticket. Tant que l'application reste ouverte, elle renouvelle la session ; fermée plus de 12 h, elle expire.
describe("POST /api/v1/auth/renouveler : session glissante (11.2)", () => {
  const renouveler = (app: FastifyInstance, token?: string) =>
    app.inject({ method: "POST", url: "/api/v1/auth/renouveler", headers: token ? authHeader(token) : {} });

  it("renvoie un jeton neuf qui expire plus tard que l'ancien et que le serveur accepte", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    // le jeton d'origine : celui de la connexion, avec l'empreinte du mot de passe (le plugin JWT n'existe qu'une fois le serveur prêt)
    const connexion = await connecter(app);
    const ancien = app.jwt.sign({ idUser: userId, siteId, role: "CAISSIER", idApporteur: null }, { expiresIn: "1h" });

    const reponse = await renouveler(app, connexion);

    expect(reponse.statusCode).toBe(200);
    const nouveau = reponse.json().token as string;
    const moi = await app.inject({ method: "GET", url: "/api/v1/auth/moi", headers: authHeader(nouveau) });
    expect(moi.statusCode).toBe(200);
    expect(moi.json().idUser).toBe(userId);
    expect((app.jwt.decode(nouveau) as { exp: number }).exp).toBeGreaterThan((app.jwt.decode(ancien) as { exp: number }).exp);
  });

  it("refuse sans jeton, avec un jeton expiré ou falsifié", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const connexion = await connecter(app);
    const expire = app.jwt.sign({ idUser: userId, siteId, role: "CAISSIER", idApporteur: null }, { expiresIn: "-1s" });

    expect((await renouveler(app)).statusCode).toBe(401);
    expect((await renouveler(app, expire)).statusCode).toBe(401);
    expect((await renouveler(app, `${connexion}x`)).statusCode).toBe(401);
  });

  it("ne prolonge pas la session d'un compte désactivé ou dont le mot de passe a changé depuis", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const connexion = await connecter(app);
    const changement = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mot-de-passe",
      headers: authHeader(connexion),
      payload: { motDePasseActuel: "motdepasse-secret", nouveauMotDePasse: "nouveau-motdepasse-42" },
    });
    expect(changement.statusCode).toBe(200);

    expect((await renouveler(app, connexion)).statusCode).toBe(401); // jeton émis avec l'ancien mot de passe

    const neuf = changement.json().token as string;
    db.update(schema.utilisateur).set({ actif: 0 }).where(eq(schema.utilisateur.idUser, userId)).run();
    expect((await renouveler(app, neuf)).statusCode).toBe(401);
  });

  it("renvoie le jeton du compte qui l'appelle, jamais celui d'un autre", async () => {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const autre = creerUtilisateur(db, { siteId, nom: "Z", prenom: "Y", identifiant: "autre", motDePasse: "motdepasse-secret", role: "GERANT" }).idUser;
    const connexion = await connecter(app);

    const reponse = await app.inject({ method: "POST", url: "/api/v1/auth/renouveler", headers: authHeader(connexion), payload: { idUser: autre, userId: autre } });

    expect(reponse.statusCode).toBe(200);
    expect((app.jwt.decode(reponse.json().token) as { idUser: number }).idUser).toBe(userId);
  });
});

// un client qui a perdu son ticket : le caissier réimprime le reçu d'une facture encaissée, avec la mention DUPLICATA côté écran
describe("GET /api/v1/factures/:idFacture/recu (réimpression d'un reçu)", () => {
  async function venteEncaissee() {
    const app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
    const token = await connecter(app);
    const produit = db.insert(schema.produit).values({ siteId, type: "BIEN", libelle: "Câble HDMI", prixVente: 2500, coutRevient: 1000 }).returning().get();
    const vente = await app.inject({ method: "POST", url: "/api/v1/ventes", headers: authHeader(token), payload: { lignes: [{ idProduit: produit.idProduit, quantite: 2 }], montantEncaisse: 5000 } });
    expect(vente.statusCode).toBe(201);
    return { app, token, idFacture: vente.json().idFacture as number };
  }

  it("un caissier obtient le reçu : lignes, total, paiements et jeton de vérification", async () => {
    const { app, token, idFacture } = await venteEncaissee();

    const reponse = await app.inject({ method: "GET", url: `/api/v1/factures/${idFacture}/recu`, headers: authHeader(token) });

    expect(reponse.statusCode).toBe(200);
    expect(reponse.json()).toMatchObject({ idFacture, total: 5000, lignes: [{ libelle: "Câble HDMI × 2", montant: 5000 }], paiements: [{ mode: "CASH", montant: 5000 }] });
    expect(reponse.json().jetonVerification).toEqual(expect.any(String));
  });

  it("un comptable ne réimprime pas : lecture seule (403)", async () => {
    const { app, idFacture } = await venteEncaissee();
    creerUtilisateur(db, { siteId, nom: "Comptable", prenom: "C", identifiant: "compta1", motDePasse: "motdepasse-secret", role: "COMPTABLE" });
    const tokenComptable = await connecter(app, "compta1");

    const reponse = await app.inject({ method: "GET", url: `/api/v1/factures/${idFacture}/recu`, headers: authHeader(tokenComptable) });

    expect(reponse.statusCode).toBe(403);
  });

  it("refuse la facture d'une autre boutique (403)", async () => {
    const { app, token } = await venteEncaissee();
    const idEntreprise = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get()!.idEntreprise;
    const autreSite = db.insert(schema.site).values({ idEntreprise, nom: "Site B" }).returning().get().idSite;
    const autreFacture = db.insert(schema.facture).values({ siteId: autreSite, statut: "VALIDEE", montantTotal: 1000, creePar: userId }).returning().get().idFacture;

    const reponse = await app.inject({ method: "GET", url: `/api/v1/factures/${autreFacture}/recu`, headers: authHeader(token) });

    expect(reponse.statusCode).toBe(403);
  });

  it("une facture inconnue donne 404, une facture sans encaissement 400 : jamais un 500", async () => {
    const { app, token } = await venteEncaissee();
    const brouillon = db.insert(schema.facture).values({ siteId, statut: "BROUILLON", montantTotal: 1000, creePar: userId }).returning().get().idFacture;

    const inconnue = await app.inject({ method: "GET", url: `/api/v1/factures/999999/recu`, headers: authHeader(token) });
    const sansEncaissement = await app.inject({ method: "GET", url: `/api/v1/factures/${brouillon}/recu`, headers: authHeader(token) });

    expect(inconnue.statusCode).toBe(404);
    expect(sansEncaissement.statusCode).toBe(400);
    expect(sansEncaissement.json().erreur).toMatch(/sans encaissement/);
  });
});
