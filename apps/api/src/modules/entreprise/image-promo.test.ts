import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { creerDbTest, type Db } from "../../test-utils/db.js";
import { buildApp } from "../../app.js";
import { creerUtilisateur } from "../utilisateurs/utilisateur.repository.js";
import * as schema from "../../db/schema.js";

// Demandé par la boutique : la promotion imprimée sur la facture peut être une image, un texte, ou les deux.
const JWT_SECRET_TEST = "secret-de-test-ne-jamais-utiliser-en-prod";
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 2)]);

let db: Db;
let app: FastifyInstance;
let dossier: string;
let jetons: Record<"gerant" | "caisse", string>;

beforeEach(async () => {
  dossier = mkdtempSync(join(tmpdir(), "mboapilot-test-promo-"));
  db = creerDbTest();
  const ent = db.insert(schema.entreprise).values({ nom: "Boutique Test" }).returning().get();
  const siteId = db.insert(schema.site).values({ idEntreprise: ent.idEntreprise, nom: "Site A" }).returning().get().idSite;
  app = buildApp(db, { jwtSecret: JWT_SECRET_TEST, dossierLogos: dossier });
  jetons = {} as typeof jetons;
  for (const [identifiant, role] of [["gerant", "GERANT"], ["caisse", "CAISSIER"]] as const) {
    creerUtilisateur(db, { siteId, nom: "Test", prenom: identifiant, identifiant, motDePasse: "motdepasse-secret", role });
    jetons[identifiant] = (await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { identifiant, motDePasse: "motdepasse-secret" } })).json().token;
  }
});

afterEach(() => rmSync(dossier, { recursive: true, force: true }));

const entete = (qui: "gerant" | "caisse") => ({ authorization: `Bearer ${jetons[qui]}` });

function envoyer(contenu: Buffer, qui: "gerant" | "caisse" = "gerant", chemin = "image-promo") {
  const frontiere = "----mboapilot-test-boundary";
  const payload = Buffer.concat([
    Buffer.from(`--${frontiere}\r\nContent-Disposition: form-data; name="file"; filename="promo.png"\r\nContent-Type: image/png\r\n\r\n`),
    contenu,
    Buffer.from(`\r\n--${frontiere}--\r\n`),
  ]);
  return app.inject({ method: "POST", url: `/api/v1/entreprise/${chemin}`, payload, headers: { ...entete(qui), "content-type": `multipart/form-data; boundary=${frontiere}` } });
}
const lire = (qui: "gerant" | "caisse" = "caisse") => app.inject({ method: "GET", url: "/api/v1/entreprise/image-promo", headers: entete(qui) });
const imagePromo = async () => (await app.inject({ method: "GET", url: "/api/v1/entreprise", headers: entete("caisse") })).json().entreprise.imagePromo;

describe("image de la promotion", () => {
  it("s'envoie par l'encadrement et se lit par la caisse qui imprime", async () => {
    expect(await imagePromo()).toBeNull();
    expect((await lire()).statusCode).toBe(404);

    expect((await envoyer(PNG)).statusCode).toBe(201);

    const image = await lire();
    expect(image.statusCode).toBe(200);
    expect(image.headers["content-type"]).toBe("image/png");
    expect(image.rawPayload.equals(PNG)).toBe(true);
    expect(await imagePromo()).toMatch(/^promo-\d+\.png$/);
  });

  it("remplace l'image précédente sans laisser de fichier, et sans toucher au logo", async () => {
    await envoyer(PNG, "gerant", "logo");
    await envoyer(PNG);

    await envoyer(JPEG);

    expect((await lire()).headers["content-type"]).toBe("image/jpeg");
    expect(readdirSync(dossier).sort()).toEqual(["entreprise-1.png", "promo-1.jpg"]);
  });

  it("se retire : la fiche et le fichier disparaissent", async () => {
    await envoyer(PNG);

    const retrait = await app.inject({ method: "DELETE", url: "/api/v1/entreprise/image-promo", headers: entete("gerant") });

    expect(retrait.statusCode).toBe(200);
    expect(await imagePromo()).toBeNull();
    expect(existsSync(join(dossier, "promo-1.png"))).toBe(false);
  });

  it("refuse un fichier qui n'est pas une image, trop gros, ou envoyé par un caissier", async () => {
    expect((await envoyer(Buffer.from("<html><script>alert(1)</script></html>"))).statusCode).toBe(400);
    expect((await envoyer(Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024, 1)]))).statusCode).toBe(413);
    expect((await envoyer(PNG, "caisse")).statusCode).toBe(403);
    expect((await app.inject({ method: "DELETE", url: "/api/v1/entreprise/image-promo", headers: entete("caisse") })).statusCode).toBe(403);
    expect(await imagePromo()).toBeNull();
  });
});
