import { join } from "node:path";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { Db } from "../../db/types.js";
import type { Guard } from "../auth/auth.plugin.js";
import { modifierEntreprise, trouverInfosEntrepriseParSite, type ModifierEntrepriseInput } from "./entreprise.repository.js";
import { enregistrerImagePromo, enregistrerLogoEntreprise, resoudreTypeMimeLogo, retirerImagePromo } from "./logo.service.js";
import { modifierSite } from "../utilisateurs/site.repository.js";
import { envoyerErreur } from "../../lib/erreurs-api.js";
import { FichierTropGrosError, lireFichierStocke, lireFichierTeleverse } from "../../lib/televersement.js";

const TAILLE_MAX_LOGO_OCTETS = 2 * 1024 * 1024;

// 6.7 : identification de l'entreprise/site pour l'en-tête des documents
// commerciaux (ticket de caisse, pro-forma) — accessible à tout rôle
// authentifié, chacun devant pouvoir imprimer un document pour son site.
// 8.8 : "Paramétrage (formules, tarifs, kits, options, taxes)" regroupe le
// paramétrage catalogue (déjà ouvert au Gérant) et celui des taxes/mentions
// légales — le cahier ne distingue pas les deux ; seules l'anonymisation
// RGPD (11.3) et la licence éditeur (10.4) restent réservées à
// l'Administrateur seul.
function reduireInfosPourApporteur(infos: NonNullable<ReturnType<typeof trouverInfosEntrepriseParSite>>) {
  const { idEntreprise, nom, devise, logoUrl, politiqueMdpLongueurMin, politiqueMdpExigerMajuscule, politiqueMdpExigerChiffre, politiqueMdpExigerCaractereSpecial } = infos.entreprise;
  return {
    entreprise: { idEntreprise, nom, devise, logoUrl, politiqueMdpLongueurMin, politiqueMdpExigerMajuscule, politiqueMdpExigerChiffre, politiqueMdpExigerCaractereSpecial },
    site: { idSite: infos.site.idSite, nom: infos.site.nom, adresse: infos.site.adresse },
  };
}

export function registerEntrepriseRoutes(app: FastifyInstance, db: Db, dossierLogos: string, guards: { authRequis: Guard; gestionParametres: Guard }) {
  app.get("/api/v1/entreprise", { preHandler: [guards.authRequis] }, async (request, reply) => {
    const infos = trouverInfosEntrepriseParSite(db, request.user.siteId);
    if (!infos) {
      reply.code(404).send({ erreur: "Entreprise introuvable" });
      return;
    }
    // un apporteur est un partenaire externe : identité de l'entreprise et politique de mot de passe (sa fenêtre de changement de
    // mot de passe) seulement — ni taux de commission interne, ni plafond de remise, ni durées de conservation, ni adresse
    // réseau de l'imprimante du site
    if (request.user.role === "APPORTEUR") {
      reply.code(200).send(reduireInfosPourApporteur(infos));
      return;
    }
    // le taux de commission vendeur sert au calcul côté serveur ; le caissier n'a pas à le lire
    reply.code(200).send(request.user.role === "CAISSIER" ? { ...infos, entreprise: { ...infos.entreprise, tauxCommissionVendeurDefaut: null } } : infos);
  });

  app.patch<{ Body: ModifierEntrepriseInput }>(
    "/api/v1/entreprise",
    { preHandler: [guards.authRequis, guards.gestionParametres] },
    async (request, reply) => {
      const infosActuelles = trouverInfosEntrepriseParSite(db, request.user.siteId);
      if (!infosActuelles) {
        reply.code(404).send({ erreur: "Entreprise introuvable" });
        return;
      }
      try {
        const entreprise = modifierEntreprise(db, infosActuelles.entreprise.idEntreprise, request.body, request.user.idUser);
        reply.code(200).send(entreprise);
      } catch (erreur) {
        envoyerErreur(reply, erreur);
      }
    }
  );

  // 3.2.1, 13.2 : "personnalisation par entreprise (logo...)" sur les
  // documents commerciaux — envoi réservé à l'encadrement (8.8), comme le
  // reste du paramétrage ; consultation ouverte à tout rôle authentifié
  // (comme le reste de l'en-tête, 6.7)
  app.post("/api/v1/entreprise/logo", { preHandler: [guards.authRequis, guards.gestionParametres] }, async (request, reply) => {
    const infos = trouverInfosEntrepriseParSite(db, request.user.siteId);
    if (!infos) {
      reply.code(404).send({ erreur: "Entreprise introuvable" });
      return;
    }
    try {
      // plafond explicite (la limite par défaut du multipart refusait des logos ordinaires)
      const fichier = await lireFichierTeleverse(request, TAILLE_MAX_LOGO_OCTETS);
      const entreprise = enregistrerLogoEntreprise(db, dossierLogos, {
        idEntreprise: infos.entreprise.idEntreprise,
        contenu: fichier.contenu,
        typeMime: fichier.typeMime,
      });
      reply.code(201).send(entreprise);
    } catch (erreur) {
      if (erreur instanceof FichierTropGrosError) {
        reply.code(413).send({ erreur: "Le logo dépasse la taille maximale autorisée de 2 Mo" });
        return;
      }
      envoyerErreur(reply, erreur);
    }
  });

  app.get("/api/v1/entreprise/logo", { preHandler: [guards.authRequis] }, async (request, reply) => {
    const infos = trouverInfosEntrepriseParSite(db, request.user.siteId);
    if (!infos?.entreprise.logoUrl) {
      reply.code(404).send({ erreur: "Aucun logo enregistré" });
      return;
    }
    const contenu = lireFichierStocke(join(dossierLogos, infos.entreprise.logoUrl));
    if (!contenu) {
      reply.code(404).send({ erreur: "Le fichier du logo est introuvable sur ce poste : renvoyez le logo depuis les paramètres" });
      return;
    }
    reply.code(200).header("Content-Type", resoudreTypeMimeLogo(infos.entreprise.logoUrl)).send(contenu);
  });

  // publicité ou promotion en image, imprimée au bas des factures : envoi et retrait par l'encadrement, lecture par qui imprime
  app.post("/api/v1/entreprise/image-promo", { preHandler: [guards.authRequis, guards.gestionParametres] }, async (request, reply) => {
    const infos = trouverInfosEntrepriseParSite(db, request.user.siteId);
    if (!infos) {
      reply.code(404).send({ erreur: "Entreprise introuvable" });
      return;
    }
    try {
      const fichier = await lireFichierTeleverse(request, TAILLE_MAX_LOGO_OCTETS);
      reply.code(201).send(enregistrerImagePromo(db, dossierLogos, { idEntreprise: infos.entreprise.idEntreprise, contenu: fichier.contenu, typeMime: fichier.typeMime }));
    } catch (erreur) {
      if (erreur instanceof FichierTropGrosError) {
        reply.code(413).send({ erreur: "L'image dépasse la taille maximale autorisée de 2 Mo" });
        return;
      }
      envoyerErreur(reply, erreur);
    }
  });

  app.delete("/api/v1/entreprise/image-promo", { preHandler: [guards.authRequis, guards.gestionParametres] }, async (request, reply) => {
    const infos = trouverInfosEntrepriseParSite(db, request.user.siteId);
    if (!infos) {
      reply.code(404).send({ erreur: "Entreprise introuvable" });
      return;
    }
    reply.code(200).send(retirerImagePromo(db, dossierLogos, infos.entreprise.idEntreprise));
  });

  app.get("/api/v1/entreprise/image-promo", { preHandler: [guards.authRequis] }, async (request, reply) => {
    const nom = trouverInfosEntrepriseParSite(db, request.user.siteId)?.entreprise.imagePromo;
    const contenu = nom ? lireFichierStocke(join(dossierLogos, nom)) : null;
    if (!nom || !contenu) {
      reply.code(404).send({ erreur: "Aucune image de promotion" });
      return;
    }
    reply.code(200).header("Content-Type", resoudreTypeMimeLogo(nom)).send(contenu);
  });

  // coordonnées de la boutique de l'appelant (adresse, téléphones, e-mail, site web) : imprimées sous son nom, numéros repris dans les SMS de
  // relance. Même encadrement que le reste du paramétrage (8.8). Chaîne vide = effacer ; champ absent = inchangé.
  app.patch<{ Body: { adresse?: string; telephone?: string; telephoneWhatsapp?: string; email?: string; siteWeb?: string } }>(
    "/api/v1/site/coordonnees",
    { preHandler: [guards.authRequis, guards.gestionParametres] },
    async (request, reply) => {
      try {
        const { adresse, telephone, telephoneWhatsapp, email, siteWeb } = request.body ?? {};
        const site = modifierSite(db, request.user.siteId, { adresse, telephone, telephoneWhatsapp, email, siteWeb });
        if (!site) {
          reply.code(404).send({ erreur: "Site introuvable" });
          return;
        }
        reply.code(200).send(site);
      } catch (erreur) {
        envoyerErreur(reply, erreur);
      }
    }
  );

  // 11.4, 6.7 : "Compatibilité imprimante thermique 80mm (protocole
  // ESC/POS)" — configuration de l'imprimante réseau du site de l'appelant,
  // même encadrement que le reste du paramétrage (8.8)
  app.patch<{ Body: { imprimanteHote?: string; imprimantePort?: number } }>(
    "/api/v1/site/imprimante",
    { preHandler: [guards.authRequis, guards.gestionParametres] },
    async (request, reply) => {
      try {
        // seuls les deux réglages de l'imprimante : le reste de la fiche de la boutique (nom, ouverture) n'appartient pas à ce formulaire
        const { imprimanteHote, imprimantePort } = request.body ?? {};
        const site = modifierSite(db, request.user.siteId, { imprimanteHote, imprimantePort });
        if (!site) {
          reply.code(404).send({ erreur: "Site introuvable" });
          return;
        }
        reply.code(200).send(site);
      } catch (erreur) {
        envoyerErreur(reply, erreur);
      }
    }
  );
}
