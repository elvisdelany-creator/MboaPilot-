import { createHash } from "node:crypto";
import fastifyJwt from "@fastify/jwt";
import { eq } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Db } from "../../db/types.js";
import * as schema from "../../db/schema.js";
import type { Role } from "../utilisateurs/utilisateur.repository.js";

declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: { idUser: number; siteId: number; role: Role; idApporteur: number | null; e?: string };
    user: { idUser: number; siteId: number; role: Role; idApporteur: number | null; e?: string };
  }
}

export type Guard = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
export interface RouteGuards {
  authRequis: Guard;
  ventes: Guard;
}

// 11.2 : un jeton sans expiration resterait valide indéfiniment (jeton volé,
// poste partagé, mot de passe réinitialisé après compromission) — une journée de
// travail laisse une session de caisse aller au bout d'un service sans coupure.
const DUREE_SESSION = "12h";

export function registerAuthPlugin(app: FastifyInstance, jwtSecret: string) {
  app.register(fastifyJwt, { secret: jwtSecret, sign: { expiresIn: DUREE_SESSION } });
}

// 11.2 : le jeton porte l'empreinte du mot de passe avec lequel il a été émis. Réinitialiser ou changer le mot de passe
// (« après compromission ») met fin à toutes les sessions ouvertes avec l'ancien : sans cela, un jeton volé restait
// exploitable jusqu'à 12 h. L'empreinte dérive du hash bcrypt, jamais du mot de passe, et n'est qu'un repère de version.
function empreinteSession(motDePasseHash: string): string {
  return createHash("sha256").update(motDePasseHash).digest("hex").slice(0, 16);
}

// signe la session d'un utilisateur : à la connexion, à l'installation et après un changement de mot de passe
export function signerSession(app: FastifyInstance, db: Db, idUser: number): string {
  const utilisateur = db.select().from(schema.utilisateur).where(eq(schema.utilisateur.idUser, idUser)).get()!;
  return app.jwt.sign({
    idUser: utilisateur.idUser,
    siteId: utilisateur.siteId,
    role: utilisateur.role,
    idApporteur: utilisateur.idApporteur,
    e: empreinteSession(utilisateur.motDePasseHash),
  });
}

// noms sous lesquels les routes acceptent aujourd'hui l'auteur d'une action
const CHAMPS_AUTEUR = ["userId", "utilisateurId"];
const METHODES_ECRITURE = new Set(["POST", "PUT", "PATCH", "DELETE"]);

// 11.2 : RBAC de bout en bout — jamais appliqué uniquement côté interface.
// Le jeton ne prouve que l'identité (idUser) ; rôle, site et statut actif
// sont toujours relus en base à chaque requête, jamais fait confiance à la
// valeur figée dans le jeton — sinon désactiver un compte ou changer son
// rôle (Administration) n'aurait aucun effet tant que le jeton n'expire pas.
export const MESSAGE_BOUTIQUE_DESACTIVEE = "Votre boutique est désactivée. Adressez-vous à l'administrateur de l'entreprise.";
const MESSAGE_ADMIN_BOUTIQUE_DESACTIVEE = "Votre boutique est désactivée : réactivez-la dans Administration → Sites avant d'y enregistrer une opération.";
// ce qu'un administrateur resté dans une boutique désactivée peut encore enregistrer : de quoi administrer, et s'en sortir
const ECRITURES_ADMIN_BOUTIQUE_DESACTIVEE = ["/api/v1/auth", "/api/v1/sites", "/api/v1/utilisateurs", "/api/v1/licence", "/api/v1/sauvegarde", "/api/v1/entreprise"];

export function boutiqueDesactivee(db: Db, siteId: number): boolean {
  return db.select({ actif: schema.site.actif }).from(schema.site).where(eq(schema.site.idSite, siteId)).get()?.actif !== 1;
}

// 2.5.2 : une boutique désactivée ne travaille plus. Son personnel n'a plus accès à l'application ; l'administrateur garde le sien pour la
// rouvrir, et l'apporteur, partenaire de l'entreprise entière, n'est pas concerné.
export function personnelDUneBoutiqueFermee(db: Db, utilisateur: { role: Role; siteId: number }): boolean {
  return utilisateur.role !== "ADMINISTRATEUR" && utilisateur.role !== "APPORTEUR" && boutiqueDesactivee(db, utilisateur.siteId);
}

// `refuserAcces` : contrôle appliqué à un utilisateur authentifié (places de la formule, 10.1) ; renvoie le message de refus, ou null.
export function creerAuthRequis(db: Db, refuserAcces?: (utilisateur: { idUser: number; role: Role }, route: string) => string | null) {
  return async function authRequis(request: FastifyRequest, reply: FastifyReply) {
    try {
      await request.jwtVerify();
    } catch {
      reply.code(401).send({ erreur: "Authentification requise" });
      return;
    }

    const utilisateurCourant = db.select().from(schema.utilisateur).where(eq(schema.utilisateur.idUser, request.user.idUser)).get();
    if (!utilisateurCourant || utilisateurCourant.actif !== 1) {
      reply.code(401).send({ erreur: "Authentification requise" });
      return;
    }
    if (personnelDUneBoutiqueFermee(db, utilisateurCourant)) {
      reply.code(401).send({ erreur: MESSAGE_BOUTIQUE_DESACTIVEE });
      return;
    }
    // jeton émis avec un autre mot de passe (ou avant l'introduction de l'empreinte) : session terminée
    if (request.user.e !== empreinteSession(utilisateurCourant.motDePasseHash)) {
      reply.code(401).send({ erreur: "Authentification requise" });
      return;
    }

    request.user = {
      idUser: utilisateurCourant.idUser,
      siteId: utilisateurCourant.siteId,
      role: utilisateurCourant.role,
      idApporteur: utilisateurCourant.idApporteur,
    };

    const route = request.routeOptions.url ?? "";
    if (
      request.user.role === "ADMINISTRATEUR" &&
      METHODES_ECRITURE.has(request.method) &&
      !ECRITURES_ADMIN_BOUTIQUE_DESACTIVEE.some((prefixe) => route.startsWith(prefixe)) &&
      boutiqueDesactivee(db, request.user.siteId)
    ) {
      await reply.code(403).send({ erreur: MESSAGE_ADMIN_BOUTIQUE_DESACTIVEE });
      return;
    }

    const refus = refuserAcces?.(request.user, route);
    if (refus) {
      // « await » : la suite (rôle, traitement) ne doit pas s'exécuter pendant que le refus part
      await reply.code(403).send({ erreur: refus });
      return;
    }

    // 11.5 : l'auteur d'une action (journal d'audit, « créé par », paiements)
    // est toujours l'utilisateur authentifié — un userId fourni par le client,
    // dans le corps ou en paramètre, est écrasé plutôt que cru, sinon un
    // compte pourrait imputer une opération à un autre.
    // Un client qui n'envoie pas d'auteur n'a pas à échouer ni à laisser une action sans auteur
    // (anonymisation journalisée sans nom, annulation de paiement avec NaN) : pour toute écriture,
    // les champs d'auteur sont imposés même absents. Les lectures (GET) restent intactes.
    const ecriture = METHODES_ECRITURE.has(request.method);
    // Une écriture sans corps (ou « null ») faisait échouer les routes qui lisent request.body.xxx
    // avant leur contrôle métier : TypeError, donc « Erreur interne » (500) au lieu d'un message clair.
    if (ecriture && (request.body === undefined || request.body === null)) request.body = {};
    for (const champ of CHAMPS_AUTEUR) {
      if (request.body && typeof request.body === "object" && !Array.isArray(request.body) && (ecriture || champ in request.body)) {
        (request.body as Record<string, unknown>)[champ] = utilisateurCourant.idUser;
      }
      if (request.query && typeof request.query === "object" && (champ in request.query || (request.method === "DELETE" && champ === "userId"))) {
        (request.query as Record<string, unknown>)[champ] = String(utilisateurCourant.idUser);
      }
    }
  };
}

// 2.5.2 : cloisonnement logique multi-site — un compte non-Administrateur
// n'agit jamais sur une ressource d'un site autre que le sien ; la "bascule
// de site" pour un rôle habilité à superviser plusieurs sites (ex. gérant
// multi-boutiques) est une vue dédiée différée en V2, pas une exception
// générale aux contrôles d'accès des routes métier existantes.
export function siteAutorise(utilisateur: { role: Role; siteId: number }, siteIdCible: number) {
  return utilisateur.role === "ADMINISTRATEUR" || utilisateur.siteId === siteIdCible;
}

export function exigerRole(...roles: Role[]) {
  return async function (request: FastifyRequest, reply: FastifyReply) {
    if (!roles.includes(request.user.role)) {
      reply.code(403).send({ erreur: "Rôle non autorisé pour cette opération" });
    }
  };
}
