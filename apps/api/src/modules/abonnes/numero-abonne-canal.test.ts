import { describe, it, expect, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { creerDbTest, type Db } from "../../test-utils/db.js";
import { buildApp } from "../../app.js";
import { creerUtilisateur } from "../utilisateurs/utilisateur.repository.js";
import * as schema from "../../db/schema.js";

// Précisé par la boutique : le n° d'abonné est celui de CANAL+, fourni après le recrutement ; il est unique et ne change jamais. La facture
// imprimait jusque-là le numéro interne du client, sans valeur pour CANAL+.
const JWT_SECRET_TEST = "secret-de-test-ne-jamais-utiliser-en-prod";

type Qui = "admin" | "gerant" | "caisse" | "autre";
let db: Db;
let app: FastifyInstance;
let jetons: Record<Qui, string>;
let idKit: number;
let idFormule: number;
let telephone: number;

async function appel(qui: Qui, method: "GET" | "POST" | "PATCH", url: string, payload?: object) {
  const reponse = await app.inject({ method, url: `/api/v1${url}`, payload, headers: { authorization: `Bearer ${jetons[qui]}` } });
  return { statut: reponse.statusCode, corps: reponse.json() };
}

async function reussir(qui: Qui, method: "GET" | "POST" | "PATCH", url: string, payload?: object) {
  const reponse = await appel(qui, method, url, payload);
  if (reponse.statut >= 300) throw new Error(`${method} ${url} : ${reponse.statut} ${JSON.stringify(reponse.corps)}`);
  return reponse.corps;
}

beforeEach(async () => {
  db = creerDbTest();
  const ent = db.insert(schema.entreprise).values({ nom: "Boutique Test" }).returning().get();
  const siteId = db.insert(schema.site).values({ idEntreprise: ent.idEntreprise, nom: "Site A" }).returning().get().idSite;
  const autreSite = db.insert(schema.site).values({ idEntreprise: ent.idEntreprise, nom: "Site B" }).returning().get().idSite;
  app = buildApp(db, { jwtSecret: JWT_SECRET_TEST });
  jetons = {} as Record<Qui, string>;
  for (const [identifiant, role, site] of [["admin", "ADMINISTRATEUR", siteId], ["gerant", "GERANT", siteId], ["caisse", "CAISSIER", siteId], ["autre", "GERANT", autreSite]] as const) {
    creerUtilisateur(db, { siteId: site, nom: "Test", prenom: identifiant, identifiant, motDePasse: "motdepasse-secret", role });
    jetons[identifiant] = (await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { identifiant, motDePasse: "motdepasse-secret" } })).json().token;
  }
  await reussir("admin", "POST", "/catalogue/depart", { operateurs: ["canal-plus"] });
  const kit = db.select().from(schema.kit).all()[0];
  idKit = kit.idKit;
  idFormule = db.select().from(schema.formule).all().filter((f) => f.idFamille === kit.idFamille).sort((a, b) => a.rang - b.rang)[0].idFormule;
  await reussir("admin", "POST", "/catalogue/kits/prix-decodeur", { idKit, idFormule, prixDecodeur: 10000 });
  telephone = 677000100;
  await reussir("caisse", "POST", "/cloture-caisse/ouvrir", { fondOuverture: 0 });
});

const recruter = (extra: object = {}) =>
  reussir("caisse", "POST", "/recrutements", { abonne: { nom: "Client", prenom: "Test", telephone: String(telephone++) }, idFormule, montantEncaisse: 1_000_000, ...extra });
const numeroDe = (idAbonne: number) => db.select().from(schema.abonne).all().find((a) => a.idAbonne === idAbonne)?.numeroAbonneCanal ?? null;
const idAbonneDe = (numeroAbonnement: number) => db.select().from(schema.abonnement).all().find((a) => a.numeroAbonnement === numeroAbonnement)!.idAbonne;
const definir = (qui: Qui, idAbonne: number, numero: unknown) => appel(qui, "POST", `/abonnes/${idAbonne}/numero-canal`, { numero });

describe("saisie du n° d'abonné CANAL+", () => {
  it("la caisse le saisit une fois reçu de CANAL+ : enregistré sans espaces, tracé au journal, porté par la fiche", async () => {
    const abonne = idAbonneDe((await recruter()).numeroAbonnement);

    const reponse = await definir("caisse", abonne, "  15290946 / 1 ");

    expect(reponse.statut).toBe(200);
    expect(reponse.corps).toEqual({ numeroAbonneCanal: "15290946/1" });
    expect(numeroDe(abonne)).toBe("15290946/1");
    const journal = db.select().from(schema.journalAudit).all().filter((j) => j.tableCible === "abonne" && j.idCible === String(abonne));
    expect(journal).toHaveLength(1);
    expect(journal[0]).toMatchObject({ action: "CREATION", valeurAvant: null });
    expect((await reussir("caisse", "GET", `/abonnes/${abonne}/fiche-360`)).abonne.numeroAbonneCanal).toBe("15290946/1");
  });

  it("un numéro vide, trop court ou avec des caractères étrangers est refusé", async () => {
    const abonne = idAbonneDe((await recruter()).numeroAbonnement);
    for (const mauvais of ["", "   ", "12", "ABC DEF ghi!", "<script>", 12345678, null]) {
      expect((await definir("caisse", abonne, mauvais)).statut).toBe(400);
    }
    expect(numeroDe(abonne)).toBeNull();
  });

  it("un numéro déjà attribué à un autre client est refusé, majuscules ou espaces compris", async () => {
    const a = idAbonneDe((await recruter()).numeroAbonnement);
    const b = idAbonneDe((await recruter()).numeroAbonnement);
    await reussir("caisse", "POST", `/abonnes/${a}/numero-canal`, { numero: "AB-1234" });

    const reponse = await definir("caisse", b, " ab-1234 ");

    expect(reponse.statut).toBe(409);
    expect(reponse.corps.erreur).toContain("déjà");
    expect(numeroDe(b)).toBeNull();
  });

  it("une fois saisi, il ne change plus depuis la caisse (même valeur acceptée), et l'encadrement peut corriger une faute", async () => {
    const abonne = idAbonneDe((await recruter()).numeroAbonnement);
    await reussir("caisse", "POST", `/abonnes/${abonne}/numero-canal`, { numero: "11112222" });

    expect((await definir("caisse", abonne, "11112222")).statut).toBe(200);
    const refus = await definir("caisse", abonne, "99998888");
    expect(refus.statut).toBe(403);
    expect(numeroDe(abonne)).toBe("11112222");

    expect((await definir("gerant", abonne, "11112223")).statut).toBe(200);
    expect(numeroDe(abonne)).toBe("11112223");
    const journal = db.select().from(schema.journalAudit).all().filter((j) => j.tableCible === "abonne" && j.idCible === String(abonne));
    expect(journal.map((j) => j.action)).toEqual(["CREATION", "MODIFICATION"]);
    expect(JSON.parse(journal[1].valeurAvant!)).toMatchObject({ numeroAbonneCanal: "11112222" });
  });

  it("le gérant d'un autre site ne le touche pas ; la fiche modifiée ne le change pas non plus", async () => {
    const abonne = idAbonneDe((await recruter()).numeroAbonnement);
    expect((await definir("autre", abonne, "55556666")).statut).toBe(403);
    await reussir("caisse", "POST", `/abonnes/${abonne}/numero-canal`, { numero: "11112222" });

    await appel("gerant", "PATCH", `/abonnes/${abonne}`, { nom: "Nouveau nom", numeroAbonneCanal: "00000000" });

    expect(numeroDe(abonne)).toBe("11112222");
  });
});

describe("recrutement avec le n° d'abonné CANAL+", () => {
  it("le numéro déjà connu au recrutement est enregistré sur le nouveau client", async () => {
    const recrutement = await recruter({ numeroAbonneCanal: "30303030" });

    expect(numeroDe(idAbonneDe(recrutement.numeroAbonnement))).toBe("30303030");
  });

  it("un client qui a déjà un autre numéro, ou un numéro pris par un autre client, bloque la vente sans rien créer", async () => {
    const premier = idAbonneDe((await recruter({ numeroAbonneCanal: "30303030" })).numeroAbonnement);
    const avant = db.select().from(schema.abonnement).all().length;

    const autreNumero = await appel("caisse", "POST", "/recrutements", { abonne: { idAbonne: premier }, idFormule, montantEncaisse: 1_000_000, numeroAbonneCanal: "40404040" });
    const numeroPris = await appel("caisse", "POST", "/recrutements", { abonne: { nom: "X", prenom: "Y", telephone: "677888888" }, idFormule, montantEncaisse: 1_000_000, numeroAbonneCanal: "30303030" });

    expect(autreNumero.statut).toBeGreaterThanOrEqual(400);
    expect(numeroPris.statut).toBeGreaterThanOrEqual(400);
    expect(db.select().from(schema.abonnement).all()).toHaveLength(avant);
    expect(db.select().from(schema.abonne).all().filter((a) => a.telephone === "677888888")).toHaveLength(0);
    expect(numeroDe(premier)).toBe("30303030");
  });

  it("le même numéro sur un client qui l'a déjà passe sans rien changer", async () => {
    const premier = idAbonneDe((await recruter({ numeroAbonneCanal: "30303030" })).numeroAbonnement);

    await reussir("caisse", "POST", "/recrutements", { abonne: { idAbonne: premier }, idFormule, montantEncaisse: 1_000_000, numeroAbonneCanal: "30303030" });

    expect(numeroDe(premier)).toBe("30303030");
  });
});

describe("n° d'abonné et de décodeur sur la facture", () => {
  it("la facture porte le n° CANAL+ (plus le numéro interne), absent tant qu'il n'est pas saisi", async () => {
    const recrutement = await recruter({ numeroSerie: "DEC-1" });
    const abonne = idAbonneDe(recrutement.numeroAbonnement);

    const sans = await reussir("caisse", "GET", `/factures/${recrutement.idFacture}/reperes`);
    expect(sans.numeroAbonne).toBeNull();

    await reussir("caisse", "POST", `/abonnes/${abonne}/numero-canal`, { numero: "15290946" });
    const avec = await reussir("caisse", "GET", `/factures/${recrutement.idFacture}/reperes`);
    expect(avec.numeroAbonne).toBe("15290946");
  });

  it("le décodeur est toujours celui d'aujourd'hui, même sur une facture plus ancienne", async () => {
    const recrutement = await recruter({ numeroSerie: "DEC-1" });

    await reussir("gerant", "POST", `/abonnements/${recrutement.numeroAbonnement}/decodeur`, { numeroSerie: "DEC-2" });

    expect((await reussir("caisse", "GET", `/factures/${recrutement.idFacture}/reperes`)).numerosDecodeur).toEqual(["DEC-2"]);
  });
});

describe("fusion et anonymisation", () => {
  it("la fusion garde le numéro du principal, ou reprend celui du doublon s'il n'en a pas", async () => {
    const a = idAbonneDe((await recruter()).numeroAbonnement);
    const b = idAbonneDe((await recruter({ numeroAbonneCanal: "70707070" })).numeroAbonnement);

    await reussir("gerant", "POST", "/abonnes/fusion", { idAbonnePrincipal: a, idAbonneDoublon: b });

    expect(numeroDe(a)).toBe("70707070");
  });

  it("deux clients qui ont chacun leur numéro ne se fusionnent pas : ce seraient deux abonnés CANAL+", async () => {
    const a = idAbonneDe((await recruter({ numeroAbonneCanal: "80808080" })).numeroAbonnement);
    const b = idAbonneDe((await recruter({ numeroAbonneCanal: "90909090" })).numeroAbonnement);

    const reponse = await appel("gerant", "POST", "/abonnes/fusion", { idAbonnePrincipal: a, idAbonneDoublon: b });

    expect(reponse.statut).toBeGreaterThanOrEqual(400);
    expect(numeroDe(a)).toBe("80808080");
    expect(numeroDe(b)).toBe("90909090");
  });
});
