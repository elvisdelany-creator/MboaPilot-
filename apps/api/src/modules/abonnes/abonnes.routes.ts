import type { FastifyInstance } from "fastify";
import type { Db } from "../../db/types.js";
import type { Guard, RouteGuards } from "../auth/auth.plugin.js";
import { siteAutorise } from "../auth/auth.plugin.js";
import { modifierAbonne, rechercherAbonnes, trouverAbonne, type ModifierAbonneInput } from "./abonne.repository.js";
import { construireFiche360 } from "./fiche-360.service.js";
import { fusionnerAbonnes, type FusionnerAbonnesParams } from "./fusion-abonnes.service.js";
import { anonymiserAbonne } from "./anonymisation.service.js";
import { definirNumeroAbonneCanal, NumeroAbonneCanalPrisError, numeroAbonneCanalDe } from "./numero-abonne-canal.service.js";
import { enregistrerRelanceWhatsApp, type EnregistrerRelanceWhatsAppParams } from "../notifications/notification.service.js";
import { envoyerErreur } from "../../lib/erreurs-api.js";

const ERREUR_SITE_ABONNE = { erreur: "Cet abonné n'appartient pas à votre site" };

// 8.1, 11.3 : gestion des clients/abonnés — recherche, consultation et
// modification de fiche (rôles de vente) ; fusion de doublons et
// anonymisation (droit de suppression), opérations destructrices, réservées
// respectivement à l'encadrement et, pour l'anonymisation, à l'Administrateur
// seul (sensibilité plus élevée — données personnelles, 11.3).
// 2.5.1 : "Comptable (lecture financière)" — la fiche et la fiche 360°
// (factures, paiements, solde) restent en lecture seule pour ce rôle, qui
// n'a aucun droit de modification/vente. La recherche elle-même (identité
// seule, aucune donnée financière) est ouverte plus largement, au Technicien
// SAV inclus (8.4, rattachement d'un abonné existant à un dossier).
export function registerAbonnesRoutes(
  app: FastifyInstance,
  db: Db,
  guards: RouteGuards & { fusionAbonnes: Guard; anonymisationAbonne: Guard; lectureFinanciere: Guard; rechercheAbonnes: Guard }
) {
  app.get<{ Querystring: { q: string } }>(
    "/api/v1/abonnes",
    { preHandler: [guards.authRequis, guards.rechercheAbonnes] },
    async (request, reply) => {
      const { q } = request.query;
      if (typeof q !== "string") {
        reply.code(400).send({ erreur: "Le terme de recherche est obligatoire" });
        return;
      }
      // un terme vide « contient » tout : sans ce garde-fou, la recherche renverrait
      // tous les abonnés du site (jusqu'à 50 000 lignes, 11.1)
      if (!q.trim()) {
        reply.code(200).send([]);
        return;
      }
      const resultats = rechercherAbonnes(db, request.user.siteId, q);
      reply.code(200).send(resultats);
    }
  );

  app.post<{ Body: Omit<FusionnerAbonnesParams, "userId"> }>(
    "/api/v1/abonnes/fusion",
    { preHandler: [guards.authRequis, guards.fusionAbonnes] },
    async (request, reply) => {
      // 2.5.2 : les deux fiches doivent être du site de l'appelant (l'Administrateur, lui, reste
      // exempté du cloisonnement) ; un identifiant inconnu est laissé au service (« introuvable »)
      for (const idAbonne of [request.body.idAbonnePrincipal, request.body.idAbonneDoublon]) {
        const abonne = trouverAbonne(db, idAbonne);
        if (abonne && !siteAutorise(request.user, abonne.siteId)) {
          reply.code(403).send({ erreur: "Cet abonné n'appartient pas à votre site" });
          return;
        }
      }
      try {
        // 11.5 : l'auteur de la suppression du doublon est l'utilisateur authentifié
        reply.code(200).send(fusionnerAbonnes(db, { ...request.body, userId: request.user.idUser }));
      } catch (erreur) {
        envoyerErreur(reply, erreur);
      }
    }
  );

  app.get<{ Params: { idAbonne: string } }>(
    "/api/v1/abonnes/:idAbonne",
    { preHandler: [guards.authRequis, guards.lectureFinanciere] },
    async (request, reply) => {
      const abonne = trouverAbonne(db, Number(request.params.idAbonne));
      if (!abonne) {
        reply.code(404).send({ erreur: "Abonné introuvable" });
        return;
      }
      if (!siteAutorise(request.user, abonne.siteId)) {
        reply.code(403).send(ERREUR_SITE_ABONNE);
        return;
      }
      reply.code(200).send(abonne);
    }
  );

  // Relance WhatsApp : la personne qui clique sur « Relancer sur WhatsApp » (tableau de bord) laisse une trace dans le journal des notifications du
  // client (statut « ouverte » : l'envoi est manuel). Mêmes rôles que les listes de relance du tableau de bord.
  app.post<{ Params: { idAbonne: string }; Body: Pick<EnregistrerRelanceWhatsAppParams, "evenement" | "message" | "numeroAbonnement"> }>(
    "/api/v1/abonnes/:idAbonne/relances-whatsapp",
    { preHandler: [guards.authRequis, guards.lectureFinanciere] },
    async (request, reply) => {
      const idAbonne = Number(request.params.idAbonne);
      const abonne = trouverAbonne(db, idAbonne);
      if (!abonne) {
        reply.code(404).send({ erreur: "Abonné introuvable" });
        return;
      }
      if (!siteAutorise(request.user, abonne.siteId)) {
        reply.code(403).send(ERREUR_SITE_ABONNE);
        return;
      }
      try {
        const { evenement, message, numeroAbonnement } = request.body ?? ({} as typeof request.body);
        reply.code(201).send(enregistrerRelanceWhatsApp(db, { idAbonne, evenement, message, numeroAbonnement, userId: request.user.idUser }));
      } catch (erreur) {
        envoyerErreur(reply, erreur);
      }
    }
  );

  app.patch<{ Params: { idAbonne: string }; Body: ModifierAbonneInput }>(
    "/api/v1/abonnes/:idAbonne",
    { preHandler: [guards.authRequis, guards.ventes] },
    async (request, reply) => {
      const idAbonne = Number(request.params.idAbonne);
      const abonne = trouverAbonne(db, idAbonne);
      if (abonne && !siteAutorise(request.user, abonne.siteId)) {
        reply.code(403).send(ERREUR_SITE_ABONNE);
        return;
      }
      // 6.3, 14.2 : "non modifiable après création sans droit administrateur"
      if (request.body.apporteurId !== undefined && request.user.role !== "ADMINISTRATEUR") {
        reply.code(403).send({ erreur: "Seul un administrateur peut modifier l'apporteur d'affaires d'un abonné" });
        return;
      }
      try {
        reply.code(200).send(modifierAbonne(db, idAbonne, request.body));
      } catch (erreur) {
        envoyerErreur(reply, erreur);
      }
    }
  );

  // n° d'abonné attribué par CANAL+ : la caisse le saisit quand il manque ; il ne change jamais, donc corriger un numéro enregistré revient à
  // l'encadrement (une faute de frappe, tracée au journal)
  app.post<{ Params: { idAbonne: string }; Body: { numero: unknown } }>(
    "/api/v1/abonnes/:idAbonne/numero-canal",
    { preHandler: [guards.authRequis, guards.ventes] },
    async (request, reply) => {
      const idAbonne = Number(request.params.idAbonne);
      const abonne = trouverAbonne(db, idAbonne);
      if (abonne && !siteAutorise(request.user, abonne.siteId)) {
        reply.code(403).send(ERREUR_SITE_ABONNE);
        return;
      }
      const encadrement = request.user.role === "ADMINISTRATEUR" || request.user.role === "GERANT";
      const actuel = numeroAbonneCanalDe(db, idAbonne);
      const saisie = typeof request.body?.numero === "string" ? request.body.numero.replace(/\s+/g, "").toUpperCase() : request.body?.numero;
      if (actuel && !encadrement && saisie !== actuel) {
        reply.code(403).send({ erreur: "Un n° d'abonné CANAL+ est déjà enregistré : seul un gérant ou un administrateur peut le corriger" });
        return;
      }
      try {
        reply.code(200).send(definirNumeroAbonneCanal(db, { idAbonne, numero: request.body?.numero, userId: request.user.idUser }));
      } catch (erreur) {
        if (erreur instanceof NumeroAbonneCanalPrisError) {
          reply.code(409).send({ erreur: erreur.message });
          return;
        }
        envoyerErreur(reply, erreur);
      }
    }
  );

  app.get<{ Params: { idAbonne: string } }>(
    "/api/v1/abonnes/:idAbonne/fiche-360",
    { preHandler: [guards.authRequis, guards.lectureFinanciere] },
    async (request, reply) => {
      const idAbonne = Number(request.params.idAbonne);
      const abonne = trouverAbonne(db, idAbonne);
      if (abonne && !siteAutorise(request.user, abonne.siteId)) {
        reply.code(403).send(ERREUR_SITE_ABONNE);
        return;
      }
      try {
        const fiche = construireFiche360(db, idAbonne);
        // le caissier n'a aucun écran de commissions : montants et statuts restent à l'encadrement
        reply.code(200).send(request.user.role === "CAISSIER" ? { ...fiche, commissionsCanalplus: [] } : fiche);
      } catch (erreur) {
        envoyerErreur(reply, erreur);
      }
    }
  );

  // 11.3 : droit de suppression — outil technique (voir avertissement dans
  // anonymisation.service.ts), réservé à l'Administrateur
  app.post<{ Params: { idAbonne: string }; Body: { userId: number } }>(
    "/api/v1/abonnes/:idAbonne/anonymiser",
    { preHandler: [guards.authRequis, guards.anonymisationAbonne] },
    async (request, reply) => {
      const idAbonne = Number(request.params.idAbonne);
      const abonne = trouverAbonne(db, idAbonne);
      if (abonne && !siteAutorise(request.user, abonne.siteId)) {
        reply.code(403).send(ERREUR_SITE_ABONNE);
        return;
      }
      try {
        reply.code(200).send(anonymiserAbonne(db, { idAbonne, userId: request.body.userId }));
      } catch (erreur) {
        envoyerErreur(reply, erreur);
      }
    }
  );
}
