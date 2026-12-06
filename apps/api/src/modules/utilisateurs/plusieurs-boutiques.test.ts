import { describe, it, expect, beforeEach } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { creerDbTest, type Db } from "../../test-utils/db.js";
import * as schema from "../../db/schema.js";
import { buildApp } from "../../app.js";
import { creerUtilisateur, type Role } from "./utilisateur.repository.js";

// Test grandeur nature « plusieurs boutiques » : le matériel d'un kit vendu dans la deuxième boutique sortait du stock de la première, une
// boutique désactivée continuait de vendre (et la désactiver permettait d'en ouvrir une autre malgré la formule), les comptes de la deuxième
// boutique n'apparaissaient nulle part, et le gérant lisait « Solde dû : 0 » sur des commissions bien dues.

const MDP = "Essai-Boutiques-1";
let db: Db;
let app: ReturnType<typeof buildApp>;
let A: number;
const jetons: Record<string, string> = {};

async function connexion(identifiant: string) {
  const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { identifiant, motDePasse: MDP } });
  if (r.statusCode === 200) jetons[identifiant] = r.json().token;
  return { code: r.statusCode, b: r.json() };
}
async function appel(qui: string, method: "GET" | "POST" | "PATCH" | "DELETE", url: string, corps?: object) {
  const r = await app.inject({ method, url: `/api/v1${url}`, payload: corps, headers: { authorization: `Bearer ${jetons[qui]}` } });
  let b: any;
  try {
    b = r.json();
  } catch {
    b = r.body;
  }
  return { code: r.statusCode, b };
}
async function reussi(qui: string, method: "GET" | "POST" | "PATCH" | "DELETE", url: string, corps?: object): Promise<any> {
  const r = await appel(qui, method, url, corps);
  expect(r.code, `${qui} ${method} ${url} : ${r.b?.erreur ?? ""}`).toBeLessThan(300);
  return r.b;
}
function compte(siteId: number, identifiant: string, role: Role, idApporteur?: number) {
  return creerUtilisateur(db, { siteId, nom: "Essai", prenom: identifiant, identifiant, motDePasse: MDP, role, ...(idApporteur !== undefined && { idApporteur }) }).idUser;
}

beforeEach(async () => {
  db = creerDbTest();
  const ent = db.insert(schema.entreprise).values({ nom: "Boutiques", tauxTva: 1925 }).returning().get();
  A = db.insert(schema.site).values({ idEntreprise: ent.idEntreprise, nom: "Akwa" }).returning().get().idSite;
  compte(A, "admin", "ADMINISTRATEUR");
  compte(A, "gerant.a", "GERANT");
  compte(A, "caisse.a", "CAISSIER");
  app = buildApp(db, { jwtSecret: "secret-essai-boutiques" });
  for (const qui of ["admin", "gerant.a", "caisse.a"]) await connexion(qui);
});

async function ouvrirBonaberi() {
  const site = await reussi("admin", "POST", "/sites", { nom: "Bonabéri" });
  const B: number = site.idSite;
  compte(B, "gerant.b", "GERANT");
  compte(B, "caisse.b", "CAISSIER");
  await connexion("gerant.b");
  await connexion("caisse.b");
  return B;
}

// un kit CANAL+ du catalogue de départ, avec un décodeur d'Akwa dans sa composition (10 en stock)
async function preparerKit() {
  await reussi("admin", "POST", "/catalogue/depart", { operateurs: ["canal-plus"] });
  const kit = db.select().from(schema.kit).orderBy(schema.kit.idKit).all()[0];
  const formule = db.select().from(schema.formule).where(and(eq(schema.formule.idFamille, kit.idFamille), eq(schema.formule.actif, 1))).orderBy(schema.formule.rang).all()[0];
  await reussi("admin", "POST", "/catalogue/kits/prix-decodeur", { idKit: kit.idKit, idFormule: formule.idFormule, prixDecodeur: 10000 });
  const decodeur = await reussi("admin", "POST", "/produits", { type: "BIEN", libelle: "Décodeur HD", prixVente: 20000, coutRevient: 12000, suiviStock: true });
  await reussi("admin", "POST", "/stock/achats", { idProduit: decodeur.idProduit, quantite: 10, coutUnitaire: 12000 });
  await reussi("admin", "POST", "/catalogue/kits/composants", { idKit: kit.idKit, idProduit: decodeur.idProduit, quantite: 1 });
  return { idKit: kit.idKit, idFormule: formule.idFormule, decodeurA: decodeur.idProduit as number };
}
const stock = (idProduit: number) => db.select().from(schema.produit).where(eq(schema.produit.idProduit, idProduit)).get()!.quantiteStock;
const articles = (siteId: number) => db.select().from(schema.produit).where(eq(schema.produit.siteId, siteId)).all();
async function transferer(idProduit: number, vers: number, quantite: number): Promise<number> {
  const r = await reussi("admin", "POST", "/stock/transferts", { idProduitSource: idProduit, siteDestinationId: vers, quantite });
  return r.produitDestination.idProduit;
}
let serie = 0;
const vendreKit = (qui: string, k: { idKit: number; idFormule: number }, montantEncaisse = 1_000_000, apporteurId?: number) =>
  appel(qui, "POST", "/recrutements", { abonne: { nom: "Client", prenom: `n°${++serie}`, telephone: `6770${String(serie).padStart(5, "0")}` }, idFormule: k.idFormule, idKit: k.idKit, numeroSerie: `SN-${serie}`, montantEncaisse, apporteurId });

describe("matériel d'un kit : toujours pris dans la boutique qui vend", () => {
  it("un kit vendu à Bonabéri sort de son stock, pas de celui d'Akwa", async () => {
    const k = await preparerKit();
    const B = await ouvrirBonaberi();
    const decodeurB = await transferer(k.decodeurA, B, 3);
    expect((await vendreKit("caisse.b", k)).code).toBe(201);
    expect([stock(k.decodeurA), stock(decodeurB)]).toEqual([7, 2]);
    expect(db.select().from(schema.stockMouvement).where(eq(schema.stockMouvement.idProduit, decodeurB)).all().at(-1)).toMatchObject({ typeMouvement: "VENTE", siteId: B });
  });

  it("une boutique qui n'a pas l'article ne vend pas le kit, et rien n'est enregistré", async () => {
    const k = await preparerKit();
    await ouvrirBonaberi();
    const r = await vendreKit("caisse.b", k);
    expect(r.code).toBe(400);
    expect(r.b.erreur).toMatch(/Décodeur HD.*(transf|créez)/i);
    expect(stock(k.decodeurA)).toBe(10);
    expect(db.select().from(schema.facture).all()).toHaveLength(0);
    expect(db.select().from(schema.abonne).all()).toHaveLength(0);
  });

  it("le stock de la boutique qui vend suffit, même quand Akwa n'en a plus", async () => {
    const k = await preparerKit();
    const B = await ouvrirBonaberi();
    const decodeurB = await transferer(k.decodeurA, B, 10);
    expect((await vendreKit("caisse.b", k)).code).toBe(201);
    expect([stock(k.decodeurA), stock(decodeurB)]).toEqual([0, 9]);
    const sansStock = await vendreKit("caisse.a", k);
    expect(sansStock.b.erreur).toMatch(/Stock insuffisant/);
  });

  it("le même article ajouté depuis une autre boutique ne fait pas une deuxième pièce", async () => {
    const k = await preparerKit();
    const B = await ouvrirBonaberi();
    const decodeurB = await transferer(k.decodeurA, B, 3);
    await reussi("gerant.b", "POST", "/catalogue/kits/composants", { idKit: k.idKit, idProduit: decodeurB, quantite: 1 });
    expect(db.select().from(schema.kitComposant).where(eq(schema.kitComposant.idKit, k.idKit)).all()).toHaveLength(1);
    await vendreKit("caisse.a", k);
    await vendreKit("caisse.b", k);
    expect([stock(k.decodeurA), stock(decodeurB)]).toEqual([6, 2]);
  });

  it("une composition déjà doublée (une ligne par boutique) ne retire qu'une pièce, dans la boutique qui vend", async () => {
    const k = await preparerKit();
    const B = await ouvrirBonaberi();
    const decodeurB = await transferer(k.decodeurA, B, 3);
    db.insert(schema.kitComposant).values({ idKit: k.idKit, idProduit: decodeurB, quantite: 1 }).run();
    await vendreKit("caisse.a", k);
    await vendreKit("caisse.b", k);
    expect([stock(k.decodeurA), stock(decodeurB)]).toEqual([6, 2]);
  });

  it("un avoir avec remise en stock rend le matériel à la boutique qui avait vendu", async () => {
    const k = await preparerKit();
    const B = await ouvrirBonaberi();
    const decodeurB = await transferer(k.decodeurA, B, 3);
    const vente = (await vendreKit("caisse.b", k)).b;
    expect([stock(k.decodeurA), stock(decodeurB)]).toEqual([7, 2]);
    const lignes = await reussi("gerant.b", "GET", `/factures/${vente.idFacture}/lignes`);
    const ligneKit = lignes.find((l: any) => l.idKit === k.idKit);
    await reussi("gerant.b", "POST", `/factures/${vente.idFacture}/avoir`, { lignes: [{ idLigneOrigine: ligneKit.idLigne, quantite: 1 }], restituerStock: true });
    expect([stock(k.decodeurA), stock(decodeurB)]).toEqual([7, 3]);
  });

  it("annuler une vente jamais encaissée rend le matériel à la boutique qui avait vendu", async () => {
    const k = await preparerKit();
    const B = await ouvrirBonaberi();
    const decodeurB = await transferer(k.decodeurA, B, 3);
    const vente = (await vendreKit("caisse.b", k, 0)).b;
    expect(stock(decodeurB)).toBe(2);
    await reussi("gerant.b", "DELETE", `/factures/${vente.idFacture}/en-attente`);
    expect([stock(k.decodeurA), stock(decodeurB)]).toEqual([7, 3]);
  });

  it("si l'article a changé de nom depuis la vente, le retour le recrée dans la boutique sans toucher à Akwa", async () => {
    const k = await preparerKit();
    const B = await ouvrirBonaberi();
    const decodeurB = await transferer(k.decodeurA, B, 3);
    const vente = (await vendreKit("caisse.b", k, 0)).b;
    db.update(schema.produit).set({ libelle: "Décodeur ancien modèle" }).where(eq(schema.produit.idProduit, decodeurB)).run();
    await reussi("gerant.b", "DELETE", `/factures/${vente.idFacture}/en-attente`);
    expect(stock(k.decodeurA)).toBe(7);
    const recree = articles(B).find((p) => p.libelle === "Décodeur HD");
    expect(recree?.quantiteStock).toBe(1);
  });

  it("un composant sans suivi de stock, absent de la boutique, n'empêche pas la vente", async () => {
    const k = await preparerKit();
    const notice = await reussi("admin", "POST", "/produits", { type: "SERVICE", libelle: "Notice", prixVente: 0 });
    await reussi("admin", "POST", "/catalogue/kits/composants", { idKit: k.idKit, idProduit: notice.idProduit, quantite: 1 });
    const B = await ouvrirBonaberi();
    await transferer(k.decodeurA, B, 1);
    expect((await vendreKit("caisse.b", k)).code).toBe(201);
  });

  it("la composition dit le nom de chaque article et s'il manque à la boutique qui la lit", async () => {
    const k = await preparerKit();
    const B = await ouvrirBonaberi();
    const avant = await reussi("gerant.b", "GET", `/catalogue/kits/${k.idKit}/composants`);
    expect(avant).toEqual([{ idKit: k.idKit, idProduit: k.decodeurA, quantite: 1, libelle: "Décodeur HD", manqueIci: true }]);
    await transferer(k.decodeurA, B, 1);
    expect((await reussi("gerant.b", "GET", `/catalogue/kits/${k.idKit}/composants`))[0].manqueIci).toBe(false);
  });
});

describe("boutique désactivée : elle ne travaille plus", () => {
  it("on ne désactive pas la boutique à laquelle son propre compte est rattaché", async () => {
    await ouvrirBonaberi();
    const r = await appel("admin", "PATCH", `/sites/${A}`, { actif: false });
    expect(r.code).toBe(400);
    expect(r.b.erreur).toMatch(/votre compte/i);
    expect(db.select().from(schema.site).where(eq(schema.site.idSite, A)).get()!.actif).toBe(1);
  });

  it.each(["GERANT", "CAISSIER", "TECHNICIEN_SAV", "COMPTABLE"] as const)("un compte %s d'une boutique désactivée ne se connecte plus et sa session s'arrête", async (role) => {
    const B = await ouvrirBonaberi();
    compte(B, "personne.b", role);
    expect((await connexion("personne.b")).code).toBe(200);
    await reussi("admin", "PATCH", `/sites/${B}`, { actif: false });
    expect((await appel("personne.b", "GET", "/auth/moi")).code).toBe(401);
    const reco = await connexion("personne.b");
    expect(reco.code).toBe(403);
    expect(reco.b.erreur).toMatch(/boutique est désactivée/i);
  });

  it("un mauvais mot de passe ne révèle pas que la boutique est désactivée", async () => {
    const B = await ouvrirBonaberi();
    await reussi("admin", "PATCH", `/sites/${B}`, { actif: false });
    const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { identifiant: "caisse.b", motDePasse: "faux-mot-de-passe" } });
    expect(r.statusCode).toBe(401);
    expect(r.json().erreur).not.toMatch(/boutique/i);
  });

  it("réactiver la boutique rend l'accès", async () => {
    const B = await ouvrirBonaberi();
    await reussi("admin", "PATCH", `/sites/${B}`, { actif: false });
    await reussi("admin", "PATCH", `/sites/${B}`, { actif: true });
    expect((await connexion("caisse.b")).code).toBe(200);
  });

  it("on ne crée pas de compte sur une boutique désactivée", async () => {
    const B = await ouvrirBonaberi();
    await reussi("admin", "PATCH", `/sites/${B}`, { actif: false });
    const r = await appel("admin", "POST", "/utilisateurs", { siteId: B, nom: "Essai", prenom: "Tard", identifiant: "tard.b", motDePasse: MDP, role: "CAISSIER" });
    expect(r.code).toBe(400);
    expect(r.b.erreur).toMatch(/désactivée/);
  });

  it("un administrateur resté dans une boutique désactivée la consulte et la réactive, sans rien y vendre", async () => {
    await ouvrirBonaberi();
    db.update(schema.site).set({ actif: 0 }).where(eq(schema.site.idSite, A)).run();
    expect((await connexion("admin")).code).toBe(200);
    expect((await appel("admin", "GET", "/utilisateurs")).code).toBe(200);
    for (const [url, corps] of [["/cloture-caisse/ouvrir", { fondOuverture: 0 }], ["/ventes", { lignes: [], montantEncaisse: 0 }], ["/produits", { type: "SERVICE", libelle: "Pose", prixVente: 1000 }]] as const) {
      const r = await appel("admin", "POST", url, corps);
      expect(r.code, url).toBe(403);
      expect(r.b.erreur).toMatch(/réactivez/i);
    }
    await reussi("admin", "PATCH", `/sites/${A}`, { actif: true });
    await reussi("admin", "POST", "/cloture-caisse/ouvrir", { fondOuverture: 0 });
  });

  it("le réglage de l'imprimante ne permet ni de renommer ni de désactiver la boutique", async () => {
    await reussi("gerant.a", "PATCH", "/site/imprimante", { imprimanteHote: "192.168.1.50", actif: false, nom: "Autre nom" });
    expect(db.select().from(schema.site).where(eq(schema.site.idSite, A)).get()).toMatchObject({ actif: 1, nom: "Akwa", imprimanteHote: "192.168.1.50" });
  });

  it.each(["ESSENTIEL", "PRO"])("formule %s : désactiver sa boutique n'est plus un moyen d'en ouvrir une autre", async (palier) => {
    const clePublique = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).toString("base64");
    app = buildApp(db, { jwtSecret: "secret-essai-boutiques", clePubliqueLicence: clePublique });
    await connexion("admin");
    await appel("admin", "GET", "/licence/etat");
    db.update(schema.licence).set({ palier: palier as "PRO", dateExpirationAbonnement: "2099-01-01", derniereRevalidationReussie: new Date().toISOString() }).run();
    expect((await appel("admin", "PATCH", `/sites/${A}`, { actif: false })).code).toBe(400);
    expect((await appel("admin", "POST", "/sites", { nom: "Deuxième" })).code).toBe(403);
  });
});

describe("comptes : l'administrateur voit et gère ceux de toutes les boutiques", () => {
  it("liste les comptes de chaque boutique avec son nom, sans mot de passe", async () => {
    await ouvrirBonaberi();
    const liste = await reussi("admin", "GET", "/utilisateurs");
    expect(liste.map((u: any) => [u.identifiant, u.nomSite])).toEqual([
      ["admin", "Akwa"], ["gerant.a", "Akwa"], ["caisse.a", "Akwa"], ["gerant.b", "Bonabéri"], ["caisse.b", "Bonabéri"],
    ]);
    expect(liste.every((u: any) => u.siteActif === 1 && !("motDePasseHash" in u))).toBe(true);
  });

  it("ses propres collègues viennent en premier, et une boutique désactivée est signalée", async () => {
    const B = await ouvrirBonaberi();
    compte(B, "admin.b", "ADMINISTRATEUR");
    await connexion("admin.b");
    const liste = await reussi("admin.b", "GET", "/utilisateurs");
    expect(liste[0].nomSite).toBe("Bonabéri");
    await reussi("admin", "PATCH", `/sites/${B}`, { actif: false });
    expect((await reussi("admin", "GET", "/utilisateurs")).find((u: any) => u.identifiant === "caisse.b").siteActif).toBe(0);
  });
});

describe("commissions : le gérant lit le vrai solde, ou apprend qu'il n'est pas pour lui", () => {
  // un recrutement avec kit à Akwa, présenté par un apporteur, commission confirmée
  async function commissionAAkwa() {
    const k = await preparerKit();
    const apporteur = await reussi("admin", "POST", "/apporteurs", { nom: "Mbarga", tauxCommissionDefaut: 100 });
    expect((await vendreKit("caisse.a", k, 1_000_000, apporteur.idApporteur)).code).toBe(201);
    db.update(schema.suiviCommissionCanalplus).set({ statut: "CONFIRMEE" }).run();
    const du = db.select().from(schema.suiviCommissionCanalplus).all()[0].montantCommission;
    expect(du).toBeGreaterThan(0);
    return { id: apporteur.idApporteur as number, du };
  }
  const fiche = (qui: string, id: number) => reussi(qui, "GET", `/apporteurs/${id}/fiche`);
  const regler = (qui: string, id: number, montant: number) => appel(qui, "POST", `/apporteurs/${id}/reglements`, { montant, modePaiement: "CASH" });

  it("avec une seule boutique, le gérant voit le solde, le paie et retrouve le règlement", async () => {
    const c = await commissionAAkwa();
    expect(await fiche("gerant.a", c.id)).toMatchObject({ montantCommissionConfirmee: c.du, soldeCommissionDu: c.du, motifMasquage: null });
    expect((await regler("gerant.a", c.id, c.du)).code).toBe(201);
    const apres = await fiche("gerant.a", c.id);
    expect(apres).toMatchObject({ montantCommissionRegle: c.du, soldeCommissionDu: 0 });
    expect(apres.reglements).toHaveLength(1);
  });

  it("avec plusieurs boutiques, seul l'administrateur voit le solde et paie", async () => {
    const c = await commissionAAkwa();
    await ouvrirBonaberi();
    for (const qui of ["gerant.a", "gerant.b"]) {
      expect(await fiche(qui, c.id)).toMatchObject({ motifMasquage: "PLUSIEURS_BOUTIQUES", reglements: [], soldeCommissionDu: 0 });
      const r = await regler(qui, c.id, c.du);
      expect(r.code, qui).toBe(403);
      expect(r.b.erreur).toMatch(/administrateur/i);
    }
    expect(db.select().from(schema.reglementCommission).all()).toHaveLength(0);
    expect(await fiche("admin", c.id)).toMatchObject({ soldeCommissionDu: c.du, motifMasquage: null });
    expect((await regler("admin", c.id, c.du)).code).toBe(201);
  });

  it("une deuxième boutique fermée et sans client de cet apporteur ne prive pas le gérant", async () => {
    const c = await commissionAAkwa();
    const B = await ouvrirBonaberi();
    await reussi("admin", "PATCH", `/sites/${B}`, { actif: false });
    expect(await fiche("gerant.a", c.id)).toMatchObject({ soldeCommissionDu: c.du, motifMasquage: null });
  });

  it("une boutique fermée où l'apporteur avait des clients reste l'affaire de l'administrateur", async () => {
    const c = await commissionAAkwa();
    const B = await ouvrirBonaberi();
    db.insert(schema.abonne).values({ siteId: B, nom: "Ancien", prenom: "Client", telephone: "699000000", apporteurId: c.id }).run();
    await reussi("admin", "PATCH", `/sites/${B}`, { actif: false });
    expect(await fiche("gerant.a", c.id)).toMatchObject({ motifMasquage: "PLUSIEURS_BOUTIQUES" });
    expect((await regler("gerant.a", c.id, c.du)).code).toBe(403);
  });

  it("le tableau de bord du gérant et du comptable d'une boutique unique annonce le solde dû", async () => {
    const c = await commissionAAkwa();
    compte(A, "compta.a", "COMPTABLE");
    await connexion("compta.a");
    for (const qui of ["gerant.a", "compta.a"]) expect((await reussi(qui, "GET", "/tableau-bord/apporteurs"))[0].soldeCommissionDu, qui).toBe(c.du);
    await ouvrirBonaberi();
    expect((await reussi("gerant.a", "GET", "/tableau-bord/apporteurs"))[0].soldeCommissionDu).toBe(0);
    expect((await reussi("admin", "GET", "/tableau-bord/apporteurs"))[0].soldeCommissionDu).toBe(c.du);
  });
});

describe("repères : chacun sait dans quelle boutique il travaille", () => {
  it("avec une seule boutique, aucun nom n'est ajouté à l'en-tête", async () => {
    expect((await connexion("caisse.a")).b.utilisateur.boutique).toBeNull();
  });

  it("avec plusieurs boutiques, la connexion et le profil donnent le nom de la sienne, tenu à jour", async () => {
    const B = await ouvrirBonaberi();
    expect((await connexion("caisse.b")).b.utilisateur.boutique).toBe("Bonabéri");
    expect((await reussi("caisse.a", "GET", "/auth/moi")).boutique).toBe("Akwa");
    await reussi("admin", "PATCH", `/sites/${B}`, { nom: "Bonabéri Marché" });
    expect((await reussi("caisse.b", "GET", "/auth/moi")).boutique).toBe("Bonabéri Marché");
  });
});
