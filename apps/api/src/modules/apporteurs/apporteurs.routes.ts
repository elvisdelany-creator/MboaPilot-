import type { FastifyInstance } from "fastify";
import type { Db } from "../../db/types.js";
import type { Guard, RouteGuards } from "../auth/auth.plugin.js";
import { creerApporteur, listerApporteurs, modifierApporteur, type CreerApporteurInput, type ModifierApporteurInput } from "./apporteur.repository.js";
import { construireFicheApporteur, enregistrerReglement, ficheSansChiffres, ficheVisibleParApporteur, perimetreFicheApporteur } from "./apporteur.service.js";
import { envoyerErreur } from "../../lib/erreurs-api.js";
import { exigerCorpsObjet } from "../../lib/validation.js";

// 6.3, 2.5.1 : gestion des apporteurs (Administrateur/Gérant) ; consultation
// de la fiche également accessible aux rôles de vente (pour choisir un
// apporteur au recrutement) ainsi qu'à l'apporteur lui-même, restreint à sa propre fiche.
export function registerApporteursRoutes(
  app: FastifyInstance,
  db: Db,
  guards: RouteGuards & { gestionApporteurs: Guard; consultationApporteurs: Guard }
) {
  app.get("/api/v1/apporteurs", { preHandler: [guards.authRequis, guards.consultationApporteurs] }, async (request, reply) => {
    const apporteurs = listerApporteurs(db);
    // 2.5.1 : "Apporteur d'affaires (lecture restreinte à ses propres
    // abonnés référés)" — un compte APPORTEUR ne doit jamais voir la liste
    // des autres apporteurs (noms, téléphones, taux de commission négociés)
    if (request.user.role === "APPORTEUR") {
      reply.code(200).send(apporteurs.filter((a) => a.idApporteur === request.user.idApporteur));
      return;
    }
    // le caissier choisit un apporteur au recrutement : il n'a pas besoin du taux de commission négocié
    reply.code(200).send(request.user.role === "CAISSIER" ? apporteurs.map((a) => ({ ...a, tauxCommissionDefaut: null })) : apporteurs);
  });

  app.post<{ Body: CreerApporteurInput }>(
    "/api/v1/apporteurs",
    { preHandler: [guards.authRequis, guards.gestionApporteurs] },
    async (request, reply) => {
      try {
        reply.code(201).send(creerApporteur(db, request.body));
      } catch (erreur) {
        envoyerErreur(reply, erreur);
      }
    }
  );

  app.patch<{ Params: { idApporteur: string }; Body: ModifierApporteurInput }>(
    "/api/v1/apporteurs/:idApporteur",
    { preHandler: [guards.authRequis, guards.gestionApporteurs] },
    async (request, reply) => {
      try {
        reply.code(200).send(modifierApporteur(db, Number(request.params.idApporteur), request.body));
      } catch (erreur) {
        envoyerErreur(reply, erreur);
      }
    }
  );

  app.get<{ Params: { idApporteur: string } }>(
    "/api/v1/apporteurs/:idApporteur/fiche",
    { preHandler: [guards.authRequis, guards.consultationApporteurs] },
    async (request, reply) => {
      const idApporteur = Number(request.params.idApporteur);
      // 2.5.1 : un compte APPORTEUR ne consulte que sa propre fiche
      if (request.user.role === "APPORTEUR" && request.user.idApporteur !== idApporteur) {
        reply.code(403).send({ erreur: "Accès restreint à votre propre fiche apporteur" });
        return;
      }
      try {
        // 2.5.2 : voir perimetreFicheApporteur
        const { siteId, motifMasquage } = perimetreFicheApporteur(db, request.user, idApporteur);
        const fiche = construireFicheApporteur(db, idApporteur, siteId);
        if (motifMasquage === "ROLE") {
          reply.code(200).send({ ...ficheSansChiffres(fiche.apporteur), motifMasquage });
          return;
        }
        reply.code(200).send(request.user.role === "APPORTEUR" ? ficheVisibleParApporteur(fiche) : { ...fiche, motifMasquage });
      } catch (erreur) {
        envoyerErreur(reply, erreur);
      }
    }
  );

  // 6.3 : "historique de règlement de ses commissions" — réservé à
  // l'encadrement, comme la création/édition de l'apporteur lui-même
  // (jamais l'apporteur lui-même, qui ne fait que consulter sa fiche)
  app.post<{
    Params: { idApporteur: string };
    Body: { montant: number; modePaiement: "CASH" | "CHEQUE" | "VIREMENT" | "MOBILE_MONEY"; reference?: string; utilisateurId: number };
  }>("/api/v1/apporteurs/:idApporteur/reglements", { preHandler: [guards.authRequis, guards.gestionApporteurs] }, async (request, reply) => {
    try {
      exigerCorpsObjet(request.body);
      // 6.3 : le gérant paie ce qu'il voit. Avec plusieurs boutiques, le solde les mêle : seul l'administrateur règle
      if (perimetreFicheApporteur(db, request.user, Number(request.params.idApporteur)).motifMasquage) {
        reply.code(403).send({ erreur: "Avec plusieurs boutiques, les commissions sont réglées par l'administrateur" });
        return;
      }
      // l'apporteur est celui de l'adresse : placé après le corps, un « apporteurId » du corps le remplaçait
      const reglement = enregistrerReglement(db, { ...request.body, apporteurId: Number(request.params.idApporteur) });
      reply.code(201).send(reglement);
    } catch (erreur) {
      envoyerErreur(reply, erreur);
    }
  });
}
