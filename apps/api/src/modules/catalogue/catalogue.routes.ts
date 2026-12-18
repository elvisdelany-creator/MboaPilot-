import type { FastifyInstance, FastifyReply } from "fastify";
import type { Db } from "../../db/types.js";
import type { Guard } from "../auth/auth.plugin.js";
import {
  creerFamille,
  creerFormule,
  creerKit,
  creerOption,
  definirComposantKit,
  definirPrixDecodeurKit,
  delierOptionFormule,
  lierOptionFormule,
  listerCatalogue,
  listerPromosKit,
  definirPromoKit,
  supprimerPromoKit,
  type DefinirPromoKitInput,
  listerComposantsKitPourSite,
  listerFamilles,
  listerFormules,
  listerKits,
  listerOptions,
  modifierFormule,
  modifierKit,
  modifierOption,
  supprimerComposantKit,
  supprimerPrixDecodeurKit,
  type ComposantKitInput,
  type CreerFamilleInput,
  type CreerFormuleInput,
  type CreerKitInput,
  type CreerOptionInput,
  type DefinirPrixDecodeurInput,
  type LierOptionFormuleInput,
  type ModifierFormuleInput,
  type ModifierKitInput,
  type ModifierOptionInput,
} from "./catalogue.repository.js";
import { chargerCatalogueDepart, listerOperateursDepart } from "./catalogue-depart.js";
import { envoyerErreur } from "../../lib/erreurs-api.js";

// catalogue en lecture : accessible à tout utilisateur authentifié, quel que
// soit son rôle. Le back-office (8.8 : familles, formules, options, kits —
// sans intervention développeur) est réservé à l'encadrement (gestionCatalogue,
// même guard que la fiche article — 8.2).
export function registerCatalogueRoutes(app: FastifyInstance, db: Db, guards: { authRequis: Guard; gestionCatalogue: Guard; lectureInterne: Guard }) {
  app.get("/api/v1/catalogue", { preHandler: [guards.authRequis, guards.lectureInterne] }, async (_request, reply) => {
    reply.code(200).send(listerCatalogue(db));
  });

  app.get("/api/v1/catalogue/familles", { preHandler: [guards.authRequis, guards.lectureInterne] }, async (_request, reply) => {
    reply.code(200).send(listerFamilles(db));
  });

  app.post<{ Body: CreerFamilleInput }>(
    "/api/v1/catalogue/familles",
    { preHandler: [guards.authRequis, guards.gestionCatalogue] },
    async (request, reply) => {
      try {
        reply.code(201).send(creerFamille(db, request.body));
      } catch (erreur) {
        envoyerErreur(reply, erreur);
      }
    }
  );

  // 8.8 : toutes les formules d'une famille (y compris désactivées), pour le
  // back-office — réservé à l'encadrement, à la différence de /catalogue
  // (filtré actif = 1 pour la vente, ouvert à tout rôle authentifié)
  app.get<{ Querystring: { idFamille: string } }>(
    "/api/v1/catalogue/formules",
    { preHandler: [guards.authRequis, guards.gestionCatalogue] },
    async (request, reply) => {
      reply.code(200).send(listerFormules(db, Number(request.query.idFamille)));
    }
  );

  app.post<{ Body: CreerFormuleInput }>(
    "/api/v1/catalogue/formules",
    { preHandler: [guards.authRequis, guards.gestionCatalogue] },
    async (request, reply) => {
      try {
        reply.code(201).send(creerFormule(db, request.body, request.user.idUser));
      } catch (erreur) {
        envoyerErreur(reply, erreur);
      }
    }
  );

  app.patch<{ Params: { idFormule: string }; Body: ModifierFormuleInput }>(
    "/api/v1/catalogue/formules/:idFormule",
    { preHandler: [guards.authRequis, guards.gestionCatalogue] },
    async (request, reply) => {
      try {
        const formule = modifierFormule(db, Number(request.params.idFormule), request.body, request.user.idUser);
        if (!formule) throw new Error(`Formule ${request.params.idFormule} introuvable`);
        reply.code(200).send(formule);
      } catch (erreur) {
        envoyerErreur(reply, erreur);
      }
    }
  );

  app.get("/api/v1/catalogue/options", { preHandler: [guards.authRequis, guards.lectureInterne] }, async (_request, reply) => {
    reply.code(200).send(listerOptions(db));
  });

  app.post<{ Body: CreerOptionInput }>(
    "/api/v1/catalogue/options",
    { preHandler: [guards.authRequis, guards.gestionCatalogue] },
    async (request, reply) => {
      try {
        reply.code(201).send(creerOption(db, request.body, request.user.idUser));
      } catch (erreur) {
        envoyerErreur(reply, erreur);
      }
    }
  );

  app.patch<{ Params: { idOption: string }; Body: ModifierOptionInput }>(
    "/api/v1/catalogue/options/:idOption",
    { preHandler: [guards.authRequis, guards.gestionCatalogue] },
    async (request, reply) => {
      try {
        const option = modifierOption(db, Number(request.params.idOption), request.body, request.user.idUser);
        if (!option) throw new Error(`Option ${request.params.idOption} introuvable`);
        reply.code(200).send(option);
      } catch (erreur) {
        envoyerErreur(reply, erreur);
      }
    }
  );

  app.post<{ Body: LierOptionFormuleInput }>(
    "/api/v1/catalogue/options/compat",
    { preHandler: [guards.authRequis, guards.gestionCatalogue] },
    async (request, reply) => {
      try {
        reply.code(200).send(lierOptionFormule(db, request.body, request.user.idUser));
      } catch (erreur) {
        envoyerErreur(reply, erreur);
      }
    }
  );

  app.delete<{ Params: { idFormule: string; idOption: string } }>(
    "/api/v1/catalogue/options/:idOption/compat/:idFormule",
    { preHandler: [guards.authRequis, guards.gestionCatalogue] },
    async (request, reply) => {
      delierOptionFormule(db, Number(request.params.idFormule), Number(request.params.idOption), request.user.idUser);
      reply.code(204).send();
    }
  );

  // 5.1.1, 8.8 : back-office des kits (règles de prix dynamique) — réservé à
  // l'encadrement, comme les formules
  app.get<{ Querystring: { idFamille: string } }>(
    "/api/v1/catalogue/kits",
    { preHandler: [guards.authRequis, guards.gestionCatalogue] },
    async (request, reply) => {
      reply.code(200).send(listerKits(db, Number(request.query.idFamille)));
    }
  );

  app.post<{ Body: CreerKitInput }>(
    "/api/v1/catalogue/kits",
    { preHandler: [guards.authRequis, guards.gestionCatalogue] },
    async (request, reply) => {
      try {
        reply.code(201).send(creerKit(db, request.body, request.user.idUser));
      } catch (erreur) {
        envoyerErreur(reply, erreur);
      }
    }
  );

  app.patch<{ Params: { idKit: string }; Body: ModifierKitInput }>(
    "/api/v1/catalogue/kits/:idKit",
    { preHandler: [guards.authRequis, guards.gestionCatalogue] },
    async (request, reply) => {
      try {
        const kit = modifierKit(db, Number(request.params.idKit), request.body, request.user.idUser);
        if (!kit) throw new Error(`Kit ${request.params.idKit} introuvable`);
        reply.code(200).send(kit);
      } catch (erreur) {
        envoyerErreur(reply, erreur);
      }
    }
  );

  app.post<{ Body: DefinirPrixDecodeurInput }>(
    "/api/v1/catalogue/kits/prix-decodeur",
    { preHandler: [guards.authRequis, guards.gestionCatalogue] },
    async (request, reply) => {
      try {
        reply.code(200).send(definirPrixDecodeurKit(db, request.body, request.user.idUser));
      } catch (erreur) {
        envoyerErreur(reply, erreur);
      }
    }
  );

  app.delete<{ Params: { idKit: string; idFormule: string } }>(
    "/api/v1/catalogue/kits/:idKit/prix-decodeur/:idFormule",
    { preHandler: [guards.authRequis, guards.gestionCatalogue] },
    async (request, reply) => {
      supprimerPrixDecodeurKit(db, Number(request.params.idKit), Number(request.params.idFormule));
      reply.code(204).send();
    }
  );

  // promotion sur le matériel d'un kit — réservée à l'encadrement, comme les prix
  app.get<{ Params: { idKit: string } }>(
    "/api/v1/catalogue/kits/:idKit/promos",
    { preHandler: [guards.authRequis, guards.gestionCatalogue] },
    async (request, reply) => {
      reply.code(200).send(listerPromosKit(db, Number(request.params.idKit)));
    }
  );

  app.post<{ Body: DefinirPromoKitInput }>(
    "/api/v1/catalogue/kits/promos",
    { preHandler: [guards.authRequis, guards.gestionCatalogue] },
    async (request, reply) => {
      try {
        reply.code(200).send(definirPromoKit(db, request.body, request.user.idUser));
      } catch (erreur) {
        envoyerErreur(reply, erreur);
      }
    }
  );

  app.delete<{ Params: { idKit: string; idFormule: string } }>(
    "/api/v1/catalogue/kits/:idKit/promos/:idFormule",
    { preHandler: [guards.authRequis, guards.gestionCatalogue] },
    async (request, reply) => {
      supprimerPromoKit(db, Number(request.params.idKit), Number(request.params.idFormule), request.user.idUser);
      reply.code(204).send();
    }
  );

  // 5.1, 5.2 : composition physique d'un kit ("produit composé") — décrémentée
  // du stock à la vente (recrutement) ; consultation ouverte, édition réservée
  // à l'encadrement, comme le reste du back-office catalogue.
  app.get<{ Params: { idKit: string } }>(
    "/api/v1/catalogue/kits/:idKit/composants",
    { preHandler: [guards.authRequis, guards.lectureInterne] },
    async (request, reply) => {
      reply.code(200).send(listerComposantsKitPourSite(db, Number(request.params.idKit), request.user.siteId));
    }
  );

  app.post<{ Body: ComposantKitInput }>(
    "/api/v1/catalogue/kits/composants",
    { preHandler: [guards.authRequis, guards.gestionCatalogue] },
    async (request, reply) => {
      try {
        reply.code(200).send(definirComposantKit(db, request.body));
      } catch (erreur) {
        envoyerErreur(reply, erreur);
      }
    }
  );

  app.delete<{ Params: { idKit: string; idProduit: string } }>(
    "/api/v1/catalogue/kits/:idKit/composants/:idProduit",
    { preHandler: [guards.authRequis, guards.gestionCatalogue] },
    async (request, reply) => {
      supprimerComposantKit(db, Number(request.params.idKit), Number(request.params.idProduit));
      reply.code(204).send();
    }
  );

  // Catalogue de départ (annexe 14.1) : tarifs des opérateurs à charger en un clic plutôt qu'à saisir à la main — réservé à
  // l'encadrement, comme tout le back-office du catalogue (8.8)
  app.get("/api/v1/catalogue/depart", { preHandler: [guards.authRequis, guards.gestionCatalogue] }, async (_request, reply) => {
    reply.code(200).send(listerOperateursDepart());
  });

  app.post<{ Body: { operateurs?: string[] } }>(
    "/api/v1/catalogue/depart",
    { preHandler: [guards.authRequis, guards.gestionCatalogue] },
    async (request, reply) => {
      try {
        reply.code(201).send(chargerCatalogueDepart(db, request.body?.operateurs as string[], request.user.idUser));
      } catch (erreur) {
        envoyerErreur(reply, erreur);
      }
    }
  );
}
