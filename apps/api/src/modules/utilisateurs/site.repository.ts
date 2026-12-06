import { eq } from "drizzle-orm";
import type { Db } from "../../db/types.js";
import * as schema from "../../db/schema.js";
import { erreurEmail, erreurSiteWeb, normaliserLibelle } from "@mboapilot/shared";
import { telephoneFacultatif, texteFacultatif, texteObligatoire } from "../../lib/champs-texte.js";
import { verifierEntier } from "../../lib/validation.js";

export interface CreerSiteInput {
  idEntreprise: number;
  nom: string;
  adresse?: string;
}

// 8.7, 2.5.2 : gestion des sites rattachés à l'entreprise. Le mode retenu en
// V1 est le multi-site centralisé décrit en 2.5.2 (un seul fichier SQLite,
// chaque enregistrement porte un site_id) ; la bascule de supervision entre
// sites pour un rôle multi-boutiques est différée en V2 (12.1).
// deux sites de même nom (même désactivés) : en-tête, reçus et sélecteurs ne distinguent plus les boutiques
function exigerNomSiteLibre(db: Db, idEntreprise: number, nom: string, idSiteIgnore?: number) {
  const homonyme = listerSites(db, idEntreprise).find((s) => s.idSite !== idSiteIgnore && normaliserLibelle(s.nom) === normaliserLibelle(nom));
  if (homonyme) throw new Error("Un site porte déjà ce nom");
}

export function creerSite(db: Db, input: CreerSiteInput) {
  const nom = texteObligatoire(input.nom, "Le nom du site", 100).replace(/\s+/g, " ");
  const adresse = texteFacultatif(input.adresse, "L'adresse du site", 300) ?? undefined;
  exigerNomSiteLibre(db, input.idEntreprise, nom);

  return db.insert(schema.site).values({ idEntreprise: input.idEntreprise, nom, adresse }).returning().get();
}

export function trouverSite(db: Db, idSite: number) {
  return db.select().from(schema.site).where(eq(schema.site.idSite, idSite)).get();
}

export function listerSites(db: Db, idEntreprise: number) {
  return db.select().from(schema.site).where(eq(schema.site.idEntreprise, idEntreprise)).all();
}

// le nom de boutique à rappeler à l'écran : seulement quand l'entreprise en a plusieurs, sinon il n'apprend rien
export function nomBoutiqueAffiche(db: Db, idSite: number): string | null {
  const site = trouverSite(db, idSite);
  return site && listerSites(db, site.idEntreprise).length > 1 ? site.nom : null;
}

export interface ModifierSiteInput {
  nom?: string;
  adresse?: string;
  // coordonnées de la boutique (imprimées sur les documents, numéros repris dans les SMS de relance) : chaîne vide = effacer
  telephone?: string;
  telephoneWhatsapp?: string;
  email?: string;
  siteWeb?: string;
  actif?: boolean;
  // 11.4, 6.7 : "Compatibilité imprimante thermique 80mm (protocole
  // ESC/POS)" — chaîne vide pour imprimanteHote efface la configuration
  // (retour au repli sur l'impression navigateur, impression.service.ts)
  imprimanteHote?: string;
  imprimantePort?: number;
}

export function modifierSite(db: Db, idSite: number, input: ModifierSiteInput) {
  // 8.7 : même garde-fou qu'à la création (creerSite) — le nom du site est
  // affiché partout (en-tête, reçus, sélecteurs de site).
  const nom = input.nom === undefined ? undefined : texteObligatoire(input.nom, "Le nom du site", 100).replace(/\s+/g, " ");
  if (nom !== undefined) {
    const existant = trouverSite(db, idSite);
    if (existant) exigerNomSiteLibre(db, existant.idEntreprise, nom, idSite);
  }
  const adresse = texteFacultatif(input.adresse, "L'adresse du site", 300);
  const telephone = telephoneFacultatif(input.telephone, "Le téléphone de la boutique");
  const telephoneWhatsapp = telephoneFacultatif(input.telephoneWhatsapp, "Le téléphone WhatsApp de la boutique");
  const email = texteFacultatif(input.email, "L'e-mail de la boutique", 254);
  if (typeof email === "string") {
    const erreur = erreurEmail(email);
    if (erreur) throw new Error(erreur);
  }
  const siteWeb = texteFacultatif(input.siteWeb, "Le site web de la boutique", 200);
  if (typeof siteWeb === "string") {
    const erreur = erreurSiteWeb(siteWeb);
    if (erreur) throw new Error(erreur);
  }
  if (input.actif !== undefined && typeof input.actif !== "boolean") throw new Error("Le champ actif doit être vrai ou faux");
  if (input.imprimanteHote !== undefined && typeof input.imprimanteHote !== "string") throw new Error("L'hôte de l'imprimante doit être un texte");
  verifierEntier(input.imprimantePort, "Le port de l'imprimante", { min: 1, max: 65535, nullable: false });

  const efface = input.imprimanteHote === "";
  return db
    .update(schema.site)
    .set({
      ...(nom !== undefined && { nom }),
      ...(adresse !== undefined && { adresse }),
      ...(telephone !== undefined && { telephone }),
      ...(telephoneWhatsapp !== undefined && { telephoneWhatsapp }),
      ...(email !== undefined && { email }),
      ...(siteWeb !== undefined && { siteWeb }),
      ...(input.actif !== undefined && { actif: input.actif ? 1 : 0 }),
      ...(efface && { imprimanteHote: null, imprimantePort: null }),
      ...(!efface && input.imprimanteHote !== undefined && { imprimanteHote: input.imprimanteHote }),
      ...(!efface && input.imprimantePort !== undefined && { imprimantePort: input.imprimantePort }),
    })
    .where(eq(schema.site.idSite, idSite))
    .returning()
    .get();
}
