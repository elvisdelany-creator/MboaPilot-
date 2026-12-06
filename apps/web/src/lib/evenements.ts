// événements internes de l'interface (communication entre composants éloignés, sans état partagé)

// le profil a pu changer (boutique ouverte ou renommée) : la session doit le relire sans attendre
export const EVENEMENT_PROFIL_A_RELIRE = "mboapilot:profil-a-relire";

// la licence a changé (prolongation) : le bandeau d'avertissement doit se relire
export const EVENEMENT_LICENCE_MISE_A_JOUR = "mboapilot:licence-mise-a-jour";
