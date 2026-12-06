import { eq, sql } from "drizzle-orm";
import bcrypt from "bcryptjs";
import { erreurIdentifiantConnexion, normaliserIdentifiant, validerMotDePasse } from "@mboapilot/shared";
import type { Db } from "../../db/types.js";
import * as schema from "../../db/schema.js";
import { trouverPolitiqueMotDePasseParSite } from "../entreprise/entreprise.repository.js";
import { texteObligatoire } from "../../lib/champs-texte.js";

const TOURS_HACHAGE = 12;

export const ROLES = ["ADMINISTRATEUR", "GERANT", "CAISSIER", "TECHNICIEN_SAV", "COMPTABLE", "APPORTEUR"] as const;
export type Role = (typeof ROLES)[number];

// le type Role n'existe qu'à la compilation : une valeur venue de l'API doit
// être vérifiée à l'exécution, sinon un rôle inexistant est enregistré tel quel
function exigerRoleValide(role: unknown) {
  if (typeof role !== "string" || !(ROLES as readonly string[]).includes(role)) throw new Error(`Rôle inconnu${typeof role === "string" ? ` "${role}"` : " ou absent"} — attendu : ${ROLES.join(", ")}`);
}

export interface CreerUtilisateurInput {
  siteId: number;
  nom: string;
  prenom: string;
  identifiant: string;
  motDePasse: string;
  role: Role;
  idApporteur?: number; // requis en pratique pour un compte de rôle APPORTEUR (2.5.1, 6.3)
}

// 2.5.1, 11.2 : mot de passe haché (bcrypt), jamais stocké ni journalisé en
// clair — validé contre la politique de complexité minimale configurée sur
// le site (8.8) avant tout hachage. 11.5 : "création... d'utilisateur" est une
// action sensible à journaliser (auteur nullable — fixtures de test, sans
// acteur humain identifié, sur le même modèle que le job automatique 11.3).
export function creerUtilisateur(db: Db, input: CreerUtilisateurInput, acteurId: number | null = null) {
  const nom = texteObligatoire(input.nom, "Le nom de l'utilisateur", 100);
  const prenom = texteObligatoire(input.prenom, "Le prénom de l'utilisateur", 100);
  const identifiant = normaliserIdentifiant(texteObligatoire(input.identifiant, "L'identifiant de l'utilisateur", 100));
  if (!identifiant) throw new Error("L'identifiant de l'utilisateur est obligatoire");
  const erreurIdentifiant = erreurIdentifiantConnexion(identifiant);
  if (erreurIdentifiant) throw new Error(erreurIdentifiant);
  exigerRoleValide(input.role);
  if (trouverUtilisateurParIdentifiant(db, identifiant)) throw new Error("Cet identifiant est déjà utilisé par un autre compte");

  const politique = trouverPolitiqueMotDePasseParSite(db, input.siteId);
  const erreurs = validerMotDePasse(input.motDePasse, politique);
  if (erreurs.length > 0) throw new Error(erreurs.join(" — "));

  const motDePasseHash = bcrypt.hashSync(input.motDePasse, TOURS_HACHAGE);
  // le compte et sa trace s'écrivent ensemble : une coupure entre les deux laissait un compte que le journal ignorait
  return db.transaction(() => {
    const utilisateur = db
      .insert(schema.utilisateur)
      .values({
        siteId: input.siteId,
        nom,
        prenom,
        identifiant,
        motDePasseHash,
        role: input.role,
        idApporteur: input.idApporteur,
      })
      .returning()
      .get();

    db.insert(schema.journalAudit)
      .values({
        utilisateurId: acteurId,
        action: "CREATION",
        tableCible: "utilisateur",
        idCible: String(utilisateur.idUser),
        valeurApres: JSON.stringify({ siteId: utilisateur.siteId, identifiant: utilisateur.identifiant, role: utilisateur.role }),
      })
      .run();

    return utilisateur;
  });
}

// 8.7, 11.2 : réinitialisation du mot de passe d'un compte existant — même
// politique de complexité qu'à la création, jamais journalisée en clair
// (11.2), mais l'action elle-même l'est (11.5 : geste sensible sur un compte).
export function reinitialiserMotDePasse(db: Db, idUser: number, nouveauMotDePasse: string, acteurId: number | null = null) {
  const utilisateur = db.select().from(schema.utilisateur).where(eq(schema.utilisateur.idUser, idUser)).get();
  if (!utilisateur) return undefined;

  const politique = trouverPolitiqueMotDePasseParSite(db, utilisateur.siteId);
  const erreurs = validerMotDePasse(nouveauMotDePasse, politique);
  if (erreurs.length > 0) throw new Error(erreurs.join(" — "));

  const motDePasseHash = bcrypt.hashSync(nouveauMotDePasse, TOURS_HACHAGE);
  return db.transaction(() => {
    const apres = db
      .update(schema.utilisateur)
      // un administrateur qui réinitialise le mot de passe d'un utilisateur verrouillé après des
      // échecs de connexion le débloque aussi : sinon il resterait bloqué jusqu'à 15 minutes
      .set({ motDePasseHash, tentativesEchouees: 0, verrouilleJusqua: null })
      .where(eq(schema.utilisateur.idUser, idUser))
      .returning(COLONNES_SANS_HASH)
      .get();

    db.insert(schema.journalAudit)
      .values({
        utilisateurId: acteurId,
        action: "MODIFICATION",
        tableCible: "utilisateur",
        idCible: String(idUser),
        valeurApres: JSON.stringify({ action: "reinitialisation_mot_de_passe" }),
      })
      .run();

    return apres;
  });
}

// insensible à la casse et aux espaces : un compte ancien enregistré avec des majuscules
// reste retrouvable, et la création ne peut pas en dupliquer l'identifiant
export function trouverUtilisateurParIdentifiant(db: Db, identifiant: string) {
  return db.select().from(schema.utilisateur).where(sql`lower(${schema.utilisateur.identifiant}) = ${normaliserIdentifiant(identifiant)}`).get();
}

const COLONNES_SANS_HASH = {
  idUser: schema.utilisateur.idUser,
  siteId: schema.utilisateur.siteId,
  nom: schema.utilisateur.nom,
  prenom: schema.utilisateur.prenom,
  identifiant: schema.utilisateur.identifiant,
  role: schema.utilisateur.role,
  idApporteur: schema.utilisateur.idApporteur,
  actif: schema.utilisateur.actif,
  dateCreation: schema.utilisateur.dateCreation,
};

// 8.7, 2.5.2 : comptes de toutes les boutiques de l'entreprise, ceux de la boutique de l'appelant d'abord, actifs et inactifs (une
// désactivation reste consultable — ce n'est pas une suppression), jamais le hash du mot de passe. Un compte qu'on ne voit pas ne se
// désactive pas et son mot de passe ne se change pas.
export function listerUtilisateurs(db: Db, siteId: number) {
  const appelant = db.select().from(schema.site).where(eq(schema.site.idSite, siteId)).get();
  if (!appelant) return [];
  return db
    .select({ ...COLONNES_SANS_HASH, nomSite: schema.site.nom, siteActif: schema.site.actif })
    .from(schema.utilisateur)
    .innerJoin(schema.site, eq(schema.site.idSite, schema.utilisateur.siteId))
    .where(eq(schema.site.idEntreprise, appelant.idEntreprise))
    .orderBy(sql`${schema.utilisateur.siteId} <> ${siteId}`, schema.site.nom, schema.utilisateur.idUser)
    .all();
}

export interface ModifierUtilisateurInput {
  actif?: boolean;
  role?: Role;
}

// 8.7 : désactivation de compte et changement de rôle — jamais de suppression
// (l'historique tracé par userId sur factures/abonnements/SAV doit rester valide).
// 11.5 : "désactivation d'utilisateur" est une action sensible à journaliser,
// avec la valeur avant/après (actif, rôle) et l'auteur du changement.
export function modifierUtilisateur(db: Db, idUser: number, input: ModifierUtilisateurInput, acteurId: number | null = null) {
  if (input.role !== undefined) exigerRoleValide(input.role);
  const avant =db.select(COLONNES_SANS_HASH).from(schema.utilisateur).where(eq(schema.utilisateur.idUser, idUser)).get();
  if (!avant) return undefined;

  return db.transaction(() => {
    const apres = db
      .update(schema.utilisateur)
      .set({
        ...(input.actif !== undefined && { actif: input.actif ? 1 : 0 }),
        ...(input.role !== undefined && { role: input.role }),
      })
      .where(eq(schema.utilisateur.idUser, idUser))
      .returning(COLONNES_SANS_HASH)
      .get();

    db.insert(schema.journalAudit)
      .values({
        utilisateurId: acteurId,
        action: "MODIFICATION",
        tableCible: "utilisateur",
        idCible: String(idUser),
        valeurAvant: JSON.stringify({ actif: avant.actif, role: avant.role }),
        valeurApres: JSON.stringify({ actif: apres?.actif, role: apres?.role }),
      })
      .run();

    return apres;
  });
}
