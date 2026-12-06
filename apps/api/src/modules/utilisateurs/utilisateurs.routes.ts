import type { FastifyInstance, FastifyReply } from "fastify";
import type { Db } from "../../db/types.js";
import type { Guard } from "../auth/auth.plugin.js";
import {
  creerUtilisateur,
  listerUtilisateurs,
  modifierUtilisateur,
  reinitialiserMotDePasse,
  type CreerUtilisateurInput,
  type ModifierUtilisateurInput,
} from "./utilisateur.repository.js";
import { creerSite, listerSites, modifierSite, trouverSite, type CreerSiteInput, type ModifierSiteInput } from "./site.repository.js";
import { listerJournalUnifie, type PerimetreJournal } from "./audit.repository.js";
import { envoyerErreur } from "../../lib/erreurs-api.js";
import { exigerCorpsObjet, verifierEntier } from "../../lib/validation.js";

type CreerUtilisateurBody = Omit<CreerUtilisateurInput, "siteId"> & { siteId?: number };
type CreerSiteBody = Omit<CreerSiteInput, "idEntreprise">;

// 8.7, 2.5.1, 11.5 : gestion des comptes utilisateurs, des sites de
// l'entreprise et consultation du journal d'audit — réservé à
// l'Administrateur, qui gère les comptes de toutes les boutiques. La vue de
// supervision avec bascule entre sites (2.5.2) est différée en V2 (12.1).
export function registerUtilisateursRoutes(app: FastifyInstance, db: Db, guards: { authRequis: Guard; admin: Guard }) {
  app.get("/api/v1/utilisateurs", { preHandler: [guards.authRequis, guards.admin] }, async (request, reply) => {
    reply.code(200).send(listerUtilisateurs(db, request.user.siteId));
  });

  app.post<{ Body: CreerUtilisateurBody }>(
    "/api/v1/utilisateurs",
    { preHandler: [guards.authRequis, guards.admin] },
    async (request, reply) => {
      try {
        // un site ou un apporteur en tableau ou en objet faisait échouer la liaison SQL, avec un message générique
        exigerCorpsObjet(request.body);
        verifierEntier(request.body.siteId, "Le site", { min: 1, nullable: false });
        verifierEntier(request.body.idApporteur, "L'apporteur", { min: 1 });
        const siteId = request.body.siteId ?? request.user.siteId;
        const site = trouverSite(db, siteId);
        if (!site) throw new Error(`Site ${siteId} introuvable`);
        if (site.actif !== 1) throw new Error(`La boutique « ${site.nom} » est désactivée : réactivez-la avant d'y créer un compte`);
        const { motDePasseHash: _motDePasseHash, ...utilisateur } = creerUtilisateur(db, { ...request.body, siteId }, request.user.idUser);
        reply.code(201).send(utilisateur);
      } catch (erreur) {
        envoyerErreur(reply, erreur);
      }
    }
  );

  app.patch<{ Params: { idUser: string }; Body: ModifierUtilisateurInput }>(
    "/api/v1/utilisateurs/:idUser",
    { preHandler: [guards.authRequis, guards.admin] },
    async (request, reply) => {
      const idUser = Number(request.params.idUser);
      // 2.5.1 : un administrateur ne peut pas se désactiver lui-même — évite
      // qu'un site se retrouve sans compte habilité à administrer
      if (idUser === request.user.idUser && request.body.actif === false) {
        reply.code(400).send({ erreur: "Impossible de désactiver votre propre compte" });
        return;
      }
      // même raison : se retirer son propre rôle d'administrateur laisserait
      // l'application sans compte habilité, sans autre issue qu'une intervention en base
      if (idUser === request.user.idUser && request.body.role !== undefined && request.body.role !== "ADMINISTRATEUR") {
        reply.code(400).send({ erreur: "Impossible de retirer votre propre rôle d'administrateur" });
        return;
      }
      try {
        const utilisateur = modifierUtilisateur(db, idUser, request.body, request.user.idUser);
        if (!utilisateur) throw new Error(`Utilisateur ${idUser} introuvable`);
        reply.code(200).send(utilisateur);
      } catch (erreur) {
        envoyerErreur(reply, erreur);
      }
    }
  );

  // 8.7, 11.2 : réinitialisation du mot de passe d'un compte — réservée à
  // l'Administrateur, comme la création et la modification de compte.
  app.post<{ Params: { idUser: string }; Body: { motDePasse: string } }>(
    "/api/v1/utilisateurs/:idUser/mot-de-passe",
    { preHandler: [guards.authRequis, guards.admin] },
    async (request, reply) => {
      try {
        exigerCorpsObjet(request.body);
        const utilisateur = reinitialiserMotDePasse(db, Number(request.params.idUser), request.body.motDePasse, request.user.idUser);
        if (!utilisateur) throw new Error(`Utilisateur ${request.params.idUser} introuvable`);
        reply.code(200).send(utilisateur);
      } catch (erreur) {
        envoyerErreur(reply, erreur);
      }
    }
  );

  app.get("/api/v1/sites", { preHandler: [guards.authRequis, guards.admin] }, async (request, reply) => {
    const siteAppelant = trouverSite(db, request.user.siteId);
    if (!siteAppelant) {
      reply.code(404).send({ erreur: "Site introuvable" });
      return;
    }
    reply.code(200).send(listerSites(db, siteAppelant.idEntreprise));
  });

  app.post<{ Body: CreerSiteBody }>("/api/v1/sites", { preHandler: [guards.authRequis, guards.admin] }, async (request, reply) => {
    try {
      const siteAppelant = trouverSite(db, request.user.siteId);
      if (!siteAppelant) throw new Error("Site introuvable");
      reply.code(201).send(creerSite(db, { ...request.body, idEntreprise: siteAppelant.idEntreprise }));
    } catch (erreur) {
      envoyerErreur(reply, erreur);
    }
  });

  app.patch<{ Params: { idSite: string }; Body: ModifierSiteInput }>(
    "/api/v1/sites/:idSite",
    { preHandler: [guards.authRequis, guards.admin] },
    async (request, reply) => {
      // sinon plus personne n'est sûr de pouvoir la rouvrir, et la désactiver permettait d'en ouvrir une autre malgré la formule
      if (Number(request.params.idSite) === request.user.siteId && request.body?.actif === false) {
        reply.code(400).send({ erreur: "Impossible de désactiver la boutique à laquelle votre compte est rattaché" });
        return;
      }
      try {
        const site = modifierSite(db, Number(request.params.idSite), request.body);
        if (!site) throw new Error(`Site ${request.params.idSite} introuvable`);
        reply.code(200).send(site);
      } catch (erreur) {
        envoyerErreur(reply, erreur);
      }
    }
  );

  app.get<{ Querystring: { tableCible?: string; perimetre?: string; limite?: string; curseur?: string } }>(
    "/api/v1/audit",
    { preHandler: [guards.authRequis, guards.admin] },
    async (request, reply) => {
      const { tableCible, perimetre, limite, curseur } = request.query;
      try {
        reply.code(200).send(
          listerJournalUnifie(db, {
            tableCible,
            perimetre: perimetre as PerimetreJournal | undefined, // un périmètre inconnu est refusé (400) par le service

            limite: limite !== undefined ? Number(limite) : undefined,
            curseur,
          })
        );
      } catch (erreur) {
        envoyerErreur(reply, erreur);
      }
    }
  );
}
