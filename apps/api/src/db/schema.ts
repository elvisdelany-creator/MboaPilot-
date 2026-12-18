import { sqliteTable, text, integer, primaryKey, index, uniqueIndex, type AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";

const now = sql`(datetime('now'))`;
// 13.1 : "QR code de vérification sur factures et tickets" — jeton opaque
// (128 bits) généré à la création de chaque facture, pour que la fiche de
// vérification publique (verification.routes.ts) exige à la fois le numéro
// de facture ET ce jeton, empêchant qu'une simple suite d'entiers (id_facture)
// suffise à consulter la fiche de vérification d'une autre facture.
const jetonAleatoire = sql`(lower(hex(randomblob(16))))`;

// --- 3.2.1 Référentiel entreprise, sites et utilisateurs ---

export const entreprise = sqliteTable("entreprise", {
  idEntreprise: integer("id_entreprise").primaryKey({ autoIncrement: true }),
  nom: text("nom").notNull(),
  devise: text("devise").notNull().default("XAF"),
  logoUrl: text("logo_url"),
  // 6.1, 8.8 : taxe applicable "le cas échéant" (centièmes de %, ex. 1925 =
  // 19,25 %) et mentions légales des documents commerciaux (6.7) — NULL/vide
  // par défaut, aucune obligation présumée pour l'utilisateur
  tauxTva: integer("taux_tva_centiemes_pourcent"),
  mentionsLegales: text("mentions_legales"),
  // publicité ou promotion imprimée sur les tickets et factures ; promoJusquau (AAAA-MM-JJ) : dernier jour d'affichage, NULL = sans limite
  messagePromo: text("message_promo"),
  promoJusquau: text("promo_jusquau"),
  // nom du fichier de l'image publicitaire (dossier des logos), NULL = pas d'image
  imagePromo: text("image_promo"),
  // 6.2, 8.8 : taux de commission vendeur par défaut (pour-mille, comme
  // sous_distributeur.taux_commission_defaut) — appliqué lors d'un
  // recrutement CANAL+ sans apporteur d'affaires référent
  tauxCommissionVendeurDefaut: integer("taux_commission_vendeur_defaut_pourmille"),
  // 4.4, 8.8 : jalons d'alerte d'échéance, paramétrables (par défaut J-7/J-3/J-1,
  // en jours avant date_fin) — jalonAlerteAnticipe > jalonAlerteModere >
  // jalonAlerteUrgent, validé à la modification (entreprise.repository.ts)
  jalonAlerteUrgent: integer("jalon_alerte_urgent_jours").notNull().default(1),
  jalonAlerteModere: integer("jalon_alerte_modere_jours").notNull().default(3),
  jalonAlerteAnticipe: integer("jalon_alerte_anticipe_jours").notNull().default(7),
  // 4.4, 8.8 : durée (en jours) pendant laquelle un abonnement EXPIRE reste
  // visible dans la liste dédiée « Abonnements expirés » du tableau de bord,
  // pour les campagnes de reconquête — paramétrable, 90 jours par défaut
  dureeRetentionExpiresJours: integer("duree_retention_expires_jours").notNull().default(90),
  // 11.2 : "politique de complexité minimale configurable" du mot de passe —
  // chaque règle indépendamment activable, désactivée par défaut sauf la
  // longueur minimale (packages/shared/politique-mot-de-passe.ts)
  politiqueMdpLongueurMin: integer("politique_mdp_longueur_min").notNull().default(8),
  politiqueMdpExigerMajuscule: integer("politique_mdp_exiger_majuscule").notNull().default(0),
  politiqueMdpExigerChiffre: integer("politique_mdp_exiger_chiffre").notNull().default(0),
  politiqueMdpExigerCaractereSpecial: integer("politique_mdp_exiger_caractere_special").notNull().default(0),
  // 11.3 : "Une durée de conservation définie et paramétrable, avec archivage
  // ou anonymisation au-delà" — jours écoulés depuis la dernière activité
  // (dernière date_fin d'abonnement, ou création si aucun abonnement) avant
  // anonymisation automatique par le job quotidien. 1095 j = 3 ans par défaut.
  dureeConservationDonneesJours: integer("duree_conservation_donnees_jours").notNull().default(1095),
  // 4.3, 8.8 : "délai de grâce" (jours) — un réabonnement tardif effectué
  // dans ce délai après la date_fin théorique redémarre à compter de cette
  // date_fin plutôt que de la date réelle de paiement, pour ne pas pénaliser
  // un client en léger retard. 0 par défaut (comportement MVP inchangé).
  delaiGraceReabonnementJours: integer("delai_grace_reabonnement_jours").notNull().default(0),
  // 5.10, 7.3, 8.8 : "sous garantie (gratuit ou tarif réduit selon la
  // politique)" — taux appliqué au tarif plein d'une réparation SAV ou d'un
  // échange de matériel sous garantie (0 = gratuit, 100 = tarif plein).
  tauxGarantiePourcent: integer("taux_garantie_pourcent").notNull().default(0),
  // 6.4, 2.5.1 : plafond de remise ponctuelle d'un CAISSIER, en % du prix de la ligne (gérant et administrateur n'ont
  // pas de limite). 20 % par défaut ; 0 interdit toute remise au caissier, 100 revient à ne pas la limiter.
  plafondRemiseCaissierPourcent: integer("plafond_remise_caissier_pourcent").notNull().default(20),
  // 13.1 : adresse publique (domaine ou tunnel, sans chemin) vers laquelle mène le QR code des tickets. Vide : aucun QR
  // n'est imprimé (un lien « localhost » serait mort sur le téléphone d'un client).
  adressePubliqueVerification: text("adresse_publique_verification"),
  dateCreation: text("date_creation").notNull().default(now),
});

// 10.4 : licence logicielle mode local — jeton simulé (en l'absence de
// serveur de licence éditeur réel), persisté en base (et non sur disque)
// pour rester cohérent avec l'export/import complet via le fichier SQLite
// (2.4) et l'isolement de chaque base de test. Singleton (une seule ligne,
// mono-entreprise 2.2) créée à la volée par obtenirOuCreerLicence.
export const licence = sqliteTable("licence", {
  idLicence: integer("id_licence").primaryKey({ autoIncrement: true }),
  palier: text("palier").notNull().default("ESSENTIEL"), // ESSENTIEL | PRO | RESEAU (10.1)
  empreinteInstallation: text("empreinte_installation").notNull(),
  dateExpirationAbonnement: text("date_expiration_abonnement").notNull(),
  // dernière revalidation périodique réussie auprès du serveur de licence
  // (simulée) — sert de point de départ au délai de grâce hors ligne (21 j)
  derniereRevalidationReussie: text("derniere_revalidation_reussie").notNull(),
  // date d'émission de la dernière clé de renouvellement appliquée ; null : échéance d'essai ou saisie à la main
  cleEmiseLe: text("cle_emise_le"),
});

export const site = sqliteTable("site", {
  idSite: integer("id_site").primaryKey({ autoIncrement: true }),
  idEntreprise: integer("id_entreprise").notNull().references(() => entreprise.idEntreprise),
  nom: text("nom").notNull(),
  adresse: text("adresse"),
  // coordonnées de la boutique : imprimées sur les tickets, factures et pro-forma ; les numéros terminent aussi les SMS de relance
  // (NULL = non renseigné)
  telephone: text("telephone"),
  telephoneWhatsapp: text("telephone_whatsapp"),
  email: text("email"),
  siteWeb: text("site_web"),
  // 11.4, 6.7 : "Compatibilité imprimante thermique 80mm (protocole ESC/POS)
  // pour les tickets de caisse" — imprimante réseau (TCP brut, port 9100
  // standard "RAW/JetDirect") rattachée à ce site ; non configurée par
  // défaut (repli sur l'impression navigateur existante, window.print()).
  imprimanteHote: text("imprimante_hote"),
  imprimantePort: integer("imprimante_port"),
  actif: integer("actif").notNull().default(1),
});

// rôles définis en 2.5.1 : ADMINISTRATEUR, GERANT, CAISSIER, TECHNICIEN_SAV, COMPTABLE, APPORTEUR
export const utilisateur = sqliteTable("utilisateur", {
  idUser: integer("id_user").primaryKey({ autoIncrement: true }),
  siteId: integer("site_id").notNull().references(() => site.idSite),
  nom: text("nom").notNull(),
  prenom: text("prenom").notNull(),
  identifiant: text("identifiant").notNull(),
  motDePasseHash: text("mot_de_passe_hash").notNull(),
  role: text("role", {
    enum: ["ADMINISTRATEUR", "GERANT", "CAISSIER", "TECHNICIEN_SAV", "COMPTABLE", "APPORTEUR"],
  }).notNull(),
  // relie un compte de rôle APPORTEUR à sa fiche sous_distributeur, pour que
  // l'accès en lecture restreinte (2.5.1) sache "quels sont ses propres abonnés"
  idApporteur: integer("id_apporteur").references((): AnySQLiteColumn => sousDistributeur.idApporteur),
  actif: integer("actif").notNull().default(1),
  // 11.2 : verrouillage après tentatives infructueuses répétées
  tentativesEchouees: integer("tentatives_echouees").notNull().default(0),
  verrouilleJusqua: text("verrouille_jusqua"),
  dateCreation: text("date_creation").notNull().default(now),
}, (t) => ({
  identifiantUnique: uniqueIndex("idx_utilisateur_identifiant").on(t.identifiant),
}));

// tiers apporteur d'affaires — 6.3
export const sousDistributeur = sqliteTable("sous_distributeur", {
  idApporteur: integer("id_apporteur").primaryKey({ autoIncrement: true }),
  nom: text("nom").notNull(),
  telephone: text("telephone"),
  tauxCommissionDefaut: integer("taux_commission_defaut_pourmille"), // taux en pour-mille pour éviter les flottants
  actif: integer("actif").notNull().default(1),
});

// --- 3.2.2 Abonnés, abonnements et catalogue ---

export const abonne = sqliteTable("abonne", {
  idAbonne: integer("id_abonne").primaryKey({ autoIncrement: true }), // pérenne, ne change jamais (4.5)
  siteId: integer("site_id").notNull().references(() => site.idSite),
  nom: text("nom").notNull(),
  prenom: text("prenom").notNull(),
  email: text("email"),
  numeroCni: text("numero_cni"),
  adresse: text("adresse"),
  telephone: text("telephone").notNull(),
  // non modifiable après création sans droit administrateur (6.3) — appliqué
  // dans abonnes.routes.ts (PATCH /api/v1/abonnes/:idAbonne)
  apporteurId: integer("apporteur_id").references(() => sousDistributeur.idApporteur),
  // n° d'abonné attribué par CANAL+ après le recrutement : unique, jamais modifié (seule une correction de l'encadrement, tracée) ; NULL
  // tant que CANAL+ ne l'a pas communiqué. Distinct de idAbonne, numéro interne de MboaPilot.
  numeroAbonneCanal: text("numero_abonne_canal"),
  // « M. » ou « Mme » dans les messages au client ; NULL tant que la boutique ne l'a pas renseignée (jamais devinée d'après le prénom)
  civilite: text("civilite", { enum: ["M", "MME"] }),
  dateCreation: text("date_creation").notNull().default(now),
}, (t) => ({
  telephoneIdx: index("idx_abonne_telephone").on(t.telephone),
  numeroAbonneCanalIdx: uniqueIndex("uq_abonne_numero_abonne_canal").on(t.numeroAbonneCanal),
}));

export const familleAbonnement = sqliteTable("famille_abonnement", {
  idFamille: integer("id_famille").primaryKey({ autoIncrement: true }),
  libelle: text("libelle").notNull().unique(), // CANAL+, DSTV, STARTIMES, 24H_SPORT, MOREPLEX, STREAMING
});

export const formule = sqliteTable("formule", {
  idFormule: integer("id_formule").primaryKey({ autoIncrement: true }),
  idFamille: integer("id_famille").notNull().references(() => familleAbonnement.idFamille),
  libelle: text("libelle").notNull(),
  prix: integer("prix").notNull(), // FCFA
  rang: integer("rang").notNull(), // ordre croissant = hiérarchie pour la migration (7.4)
  modeDuree: text("mode_duree", { enum: ["STRICT_30J", "MOIS_CIVIL"] }).notNull().default("STRICT_30J"), // 4.1
  dureeCycles: integer("duree_cycles").notNull().default(1), // nb de cycles de 30j (ou mois civils)
  actif: integer("actif").notNull().default(1),
});

export const optionComplement = sqliteTable("option_complement", {
  idOption: integer("id_option").primaryKey({ autoIncrement: true }),
  libelle: text("libelle").notNull(),
  prix: integer("prix").notNull(),
  // l'opérateur de l'option : elle ne se rattache qu'à ses formules. NULL : pas encore fixé (le premier rattachement le fait)
  idFamille: integer("id_famille").references(() => familleAbonnement.idFamille),
});

export const formuleOptionCompat = sqliteTable("formule_option_compat", {
  idFormule: integer("id_formule").notNull().references(() => formule.idFormule),
  idOption: integer("id_option").notNull().references(() => optionComplement.idOption),
  prixSurcharge: integer("prix_surcharge"), // NULL = utilise le prix par défaut de l'option
}, (t) => ({
  pk: primaryKey({ columns: [t.idFormule, t.idOption] }),
}));

// règles de prix dynamique du kit — 5.1.1
export const kit = sqliteTable("kit", {
  idKit: integer("id_kit").primaryKey({ autoIncrement: true }),
  idFamille: integer("id_famille").notNull().references(() => familleAbonnement.idFamille),
  libelle: text("libelle").notNull(),
  reglePrix: text("regle_prix", {
    enum: ["PRIX_FIXE", "PRIX_DECODEUR_VARIABLE_SELON_FORMULE", "PRIX_KIT_FIXE_PAR_DIFFERENTIEL"],
  }).notNull(),
  prixFixe: integer("prix_fixe"), // utilisé si regle_prix = PRIX_FIXE
  prixParaboleAccessoires: integer("prix_parabole_accessoires").notNull().default(0), // partie fixe, PRIX_DECODEUR_VARIABLE_SELON_FORMULE (5.1.1)
  idFormuleReference: integer("id_formule_reference").references(() => formule.idFormule), // pour PRIX_KIT_FIXE_PAR_DIFFERENTIEL
  prixKitReference: integer("prix_kit_reference"), // prix du kit à la formule de référence, pour PRIX_KIT_FIXE_PAR_DIFFERENTIEL
});

export const kitPrixDecodeur = sqliteTable("kit_prix_decodeur", {
  idKit: integer("id_kit").notNull().references(() => kit.idKit),
  idFormule: integer("id_formule").notNull().references(() => formule.idFormule),
  prixDecodeur: integer("prix_decodeur").notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.idKit, t.idFormule] }),
}));

// promotion sur le matériel d'un kit : prix réduit pour une formule, pendant une période (bornes comprises, jours de Douala)
export const kitPromo = sqliteTable("kit_promo", {
  idKit: integer("id_kit").notNull().references(() => kit.idKit),
  idFormule: integer("id_formule").notNull().references(() => formule.idFormule),
  prixMateriel: integer("prix_materiel").notNull(),
  dateDebut: text("date_debut").notNull(),
  dateFin: text("date_fin").notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.idKit, t.idFormule] }),
}));

// 5.9 : compte fournisseur mutualisé (Netflix, Prime Vidéo, IPTV…) — plusieurs
// abonnés MboaPilot occupent chacun un « écran »/profil de ce même compte,
// avec leur propre date d'expiration individuelle (portée par abonnement.dateFin).
// Identifiants chiffrés au repos (AES-256-GCM, voir config/chiffrement.ts) —
// visibilité en clair restreinte aux rôles habilités à la vente au niveau applicatif (11.2).
export const comptePartageStreaming = sqliteTable("compte_partage_streaming", {
  idComptePartage: integer("id_compte_partage").primaryKey({ autoIncrement: true }),
  siteId: integer("site_id").notNull().references(() => site.idSite),
  idFamille: integer("id_famille").notNull().references(() => familleAbonnement.idFamille),
  libelle: text("libelle").notNull(), // ex. "Compte Netflix Premium #1"
  identifiant: text("identifiant"), // email / identifiant de connexion du compte partagé
  motDePasse: text("mot_de_passe"), // ou code d'accès IPTV
  nombreEcransMax: integer("nombre_ecrans_max").notNull(),
  actif: integer("actif").notNull().default(1),
});

export const abonnement = sqliteTable("abonnement", {
  numeroAbonnement: integer("numero_abonnement").primaryKey({ autoIncrement: true }), // peut changer (échange matériel, 7.3)
  idAbonne: integer("id_abonne").notNull().references(() => abonne.idAbonne),
  idFormule: integer("id_formule").notNull().references(() => formule.idFormule),
  siteId: integer("site_id").notNull().references(() => site.idSite),
  dateDebut: text("date_debut").notNull(), // ISO 'YYYY-MM-DD'
  dateFin: text("date_fin").notNull(), // calculée selon 4.1, jamais saisie directement
  statut: text("statut", { enum: ["ACTIF", "EXPIRE", "RESILIE"] }).notNull().default("ACTIF"), // 4.3
  apporteurId: integer("apporteur_id").references(() => sousDistributeur.idApporteur),
  creePar: integer("cree_par").notNull().references(() => utilisateur.idUser),
  dateCreation: text("date_creation").notNull().default(now),
  // 5.9 : écran/profil occupé sur un compte partagé streaming — NULL pour les
  // familles satellite/kit, qui n'ont pas ce concept.
  idComptePartage: integer("id_compte_partage").references(() => comptePartageStreaming.idComptePartage),
}, (t) => ({
  // pièce technique centrale du tableau de bord d'alertes J-7/J-3/J-1 (4.4)
  echeanceIdx: index("idx_abonnement_echeance").on(t.dateFin, t.statut),
  abonneIdx: index("idx_abonnement_abonne").on(t.idAbonne),
  comptePartageIdx: index("idx_abonnement_compte_partage").on(t.idComptePartage),
  // 11.1 : listes d'alertes et d'expirés du tableau de bord, cloisonnées par site
  siteStatutFinIdx: index("idx_abonnement_site_statut_fin").on(t.siteId, t.statut, t.dateFin),
}));

export const materielAbonne = sqliteTable("materiel_abonne", {
  idMateriel: integer("id_materiel").primaryKey({ autoIncrement: true }),
  numeroAbonnement: integer("numero_abonnement").notNull().references(() => abonnement.numeroAbonnement),
  typeMateriel: text("type_materiel").notNull(), // ex. DECODEUR, PARABOLE, CARTE_ACCES
  numeroSerie: text("numero_serie"),
  statut: text("statut", { enum: ["ACTIF", "REMPLACE"] }).notNull().default("ACTIF"),
  dateInstallation: text("date_installation").notNull().default(now),
}, (t) => ({
  abonnementIdx: index("idx_materiel_abonne_abonnement").on(t.numeroAbonnement),
}));

// trace chaque changement de formule/option/matériel sur un abonnement (3.2.2)
export const historiqueAbonnement = sqliteTable("historique_abonnement", {
  idHisto: integer("id_histo").primaryKey({ autoIncrement: true }),
  numeroAbonnement: integer("numero_abonnement").notNull().references(() => abonnement.numeroAbonnement),
  typeChangement: text("type_changement", {
    enum: ["FORMULE", "OPTION", "MATERIEL", "STATUT"],
  }).notNull(),
  valeurAvant: text("valeur_avant"),
  valeurApres: text("valeur_apres"),
  motif: text("motif"),
  utilisateurId: integer("utilisateur_id").references(() => utilisateur.idUser), // NULL = job automatique (4.3)
  dateChangement: text("date_changement").notNull().default(now),
}, (t) => ({
  abonnementIdx: index("idx_historique_abonnement_abonnement").on(t.numeroAbonnement),
  dateIdx: index("idx_historique_abonnement_date").on(t.dateChangement, t.idHisto),
}));

// suivi de la période probatoire de 4 mois (119 jours) sur un recrutement CANAL+ — 6.2
export const suiviCommissionCanalplus = sqliteTable("suivi_commission_canalplus", {
  idSuivi: integer("id_suivi").primaryKey({ autoIncrement: true }),
  numeroAbonnement: integer("numero_abonnement").notNull().references(() => abonnement.numeroAbonnement),
  vendeurId: integer("vendeur_id").references(() => utilisateur.idUser),
  apporteurId: integer("apporteur_id").references(() => sousDistributeur.idApporteur),
  montantCommission: integer("montant_commission").notNull(),
  dateFinProbatoire: text("date_fin_probatoire").notNull(),
  statut: text("statut", { enum: ["EN_COURS", "CONFIRMEE", "ANNULEE"] }).notNull().default("EN_COURS"),
  // 1 tant que le recrutement n'est plus payé (encaissement annulé) : la période probatoire continue d'être suivie, mais la commission
  // n'est ni affichée comme due, ni réglable
  suspendue: integer("suspendue").notNull().default(0),
}, (t) => ({
  abonnementIdx: index("idx_suivi_commission_abonnement").on(t.numeroAbonnement),
}));

// 6.2, 6.6 : "À la validation d'un recrutement CANAL+... le système crée
// automatiquement un enregistrement de suivi de commission" — pour un
// paiement différé (Mobile Money), la facture n'est pas encore VALIDEE au
// moment du recrutement (montant_encaisse=0 à cet instant) ; ces éléments
// calculés à cet instant patientent ici jusqu'à la confirmation du paiement
// (paiement-mobile.service.ts), qui crée alors le vrai suivi_commission_canalplus
// et supprime cette ligne. Jamais suivi si le paiement échoue/expire.
export const commissionCanalplusEnAttente = sqliteTable("commission_canalplus_en_attente", {
  idFacture: integer("id_facture").primaryKey().references(() => facture.idFacture),
  numeroAbonnement: integer("numero_abonnement").notNull().references(() => abonnement.numeroAbonnement),
  vendeurId: integer("vendeur_id").notNull().references(() => utilisateur.idUser),
  apporteurId: integer("apporteur_id").references(() => sousDistributeur.idApporteur),
  montantCommission: integer("montant_commission").notNull(),
  dateFinProbatoire: text("date_fin_probatoire").notNull(),
});

// 6.3 : "historique de règlement de ses commissions" — trace les paiements
// effectivement versés à l'apporteur, distincts du suivi CONFIRMEE/ANNULEE
// (6.2) qui ne fait que constater qu'une commission est due. Le solde restant
// dû se déduit par différence (confirmé − réglé), jamais stocké directement.
export const reglementCommission = sqliteTable("reglement_commission", {
  idReglement: integer("id_reglement").primaryKey({ autoIncrement: true }),
  apporteurId: integer("apporteur_id").notNull().references(() => sousDistributeur.idApporteur),
  montant: integer("montant").notNull(),
  modePaiement: text("mode_paiement", { enum: ["CASH", "CHEQUE", "VIREMENT", "MOBILE_MONEY"] }).notNull(),
  reference: text("reference"), // n° de chèque/virement/transaction, le cas échéant
  utilisateurId: integer("utilisateur_id").notNull().references(() => utilisateur.idUser),
  dateReglement: text("date_reglement").notNull().default(now),
});

// journal des alertes d'échéance envoyées par le job quotidien (4.4, 8.3).
export const alerteEcheance = sqliteTable("alerte_echeance", {
  idAlerte: integer("id_alerte").primaryKey({ autoIncrement: true }),
  numeroAbonnement: integer("numero_abonnement").notNull().references(() => abonnement.numeroAbonnement),
  // 4.4, 8.8 : nombre de jours du jalon atteint — un entier plutôt qu'un
  // libellé fixe, pour rester valide quels que soient les jalons configurés
  jalonJours: integer("jalon").notNull(),
  dateDeclenchement: text("date_declenchement").notNull(),
  dateCreation: text("date_creation").notNull().default(now),
}, (t) => ({
  // idempotence : le job peut tourner plusieurs fois le même jour sans dupliquer l'alerte
  uniqueParJalon: uniqueIndex("idx_alerte_unique").on(t.numeroAbonnement, t.jalonJours, t.dateDeclenchement),
}));

// 4.4, 8.3, 8.4 : journal des notifications client (SMS/e-mail) — alertes
// d'échéance (rattachées à alerte_echeance) et notification SAV « Prêt »
// (rattachée à sav_dossier), avec statut d'envoi par canal.
export const notification = sqliteTable("notification", {
  idNotification: integer("id_notification").primaryKey({ autoIncrement: true }),
  // 8.4 : nullable — une notification SAV_PRET peut cibler un client ponctuel
  // non-abonné (sav_dossier.client_telephone), sans aucun abonné rattaché.
  idAbonne: integer("id_abonne").references(() => abonne.idAbonne),
  // WHATSAPP : relance ouverte depuis le tableau de bord (lien wa.me) ; la boutique envoie elle-même depuis son WhatsApp
  canal: text("canal", { enum: ["SMS", "EMAIL", "WHATSAPP"] }).notNull(),
  evenement: text("evenement", { enum: ["ALERTE_ECHEANCE", "SAV_PRET", "ABONNEMENT_EXPIRE"] }).notNull(),
  destinataire: text("destinataire").notNull(), // numéro ou e-mail au moment de l'envoi
  message: text("message").notNull(),
  // OUVERTE : WhatsApp a été ouvert avec le message prêt ; l'envoi est manuel et ne peut pas être confirmé par l'application
  statutEnvoi: text("statut_envoi", { enum: ["ENVOYEE", "SIMULEE", "ECHOUEE", "OUVERTE"] }).notNull(),
  // relance WhatsApp : l'abonnement concerné et la personne de la boutique qui a cliqué (NULL pour les SMS et e-mails automatiques)
  numeroAbonnement: integer("numero_abonnement").references(() => abonnement.numeroAbonnement),
  utilisateurId: integer("utilisateur_id").references(() => utilisateur.idUser),
  idAlerte: integer("id_alerte").references(() => alerteEcheance.idAlerte),
  idDossierSav: integer("id_dossier_sav").references((): AnySQLiteColumn => savDossier.idDossierSav),
  dateEnvoi: text("date_envoi").notNull().default(now),
}, (t) => ({
  abonneIdx: index("idx_notification_abonne").on(t.idAbonne),
}));

// --- 3.2.3 Catalogue commercial, ventes et finance ---

export const produit = sqliteTable("produit", {
  idProduit: integer("id_produit").primaryKey({ autoIncrement: true }),
  siteId: integer("site_id").notNull().references(() => site.idSite),
  type: text("type", { enum: ["BIEN", "SERVICE", "SAV", "KIT"] }).notNull(),
  libelle: text("libelle").notNull(),
  categorie: text("categorie"), // 5.2, 8.2 : catégorie ouverte, non limitative (texte libre)
  codeBarres: text("code_barres"), // 5.2 : "code interne/code-barres optionnel"
  prixVente: integer("prix_vente").notNull(),
  coutRevient: integer("cout_revient").notNull().default(0),
  margeType: text("marge_type", { enum: ["VALEUR", "POURCENTAGE"] }).notNull().default("VALEUR"), // 6.1
  margeValeur: integer("marge_valeur"),
  margePourcentage: integer("marge_pourcentage"), // en pour-mille, ex. 1500 = 15.00%
  suiviStock: integer("suivi_stock").notNull().default(0), // 0/1 — false pour SERVICE/SAV
  quantiteStock: integer("quantite_stock").notNull().default(0), // cache maintenu par stock_mouvement
  seuilAlerte: integer("seuil_alerte"),
});

// 5.1, 5.2 : composants physiques d'un kit ("produit composé") — décrémentés
// automatiquement du stock, chacun pour la quantité indiquée, à la vente du
// kit (recrutement). Distinct de kit_prix_decodeur (5.1.1, moteur de prix) :
// cette table ne concerne que l'inventaire, jamais la tarification.
export const kitComposant = sqliteTable("kit_composant", {
  idKit: integer("id_kit").notNull().references(() => kit.idKit),
  idProduit: integer("id_produit").notNull().references(() => produit.idProduit),
  quantite: integer("quantite").notNull().default(1),
}, (t) => ({
  pk: primaryKey({ columns: [t.idKit, t.idProduit] }),
}));

// 8.2 : historique des variations de prix de vente / coût de revient par article
export const historiquePrixProduit = sqliteTable("historique_prix_produit", {
  idHistoPrix: integer("id_histo_prix").primaryKey({ autoIncrement: true }),
  idProduit: integer("id_produit").notNull().references(() => produit.idProduit),
  prixVenteAvant: integer("prix_vente_avant").notNull(),
  prixVenteApres: integer("prix_vente_apres").notNull(),
  coutRevientAvant: integer("cout_revient_avant").notNull(),
  coutRevientApres: integer("cout_revient_apres").notNull(),
  utilisateurId: integer("utilisateur_id").notNull().references(() => utilisateur.idUser),
  dateChangement: text("date_changement").notNull().default(now),
}, (t) => ({
  dateIdx: index("idx_historique_prix_date").on(t.dateChangement, t.idHistoPrix),
}));

export const stockMouvement = sqliteTable("stock_mouvement", {
  idMouvement: integer("id_mouvement").primaryKey({ autoIncrement: true }),
  idProduit: integer("id_produit").notNull().references(() => produit.idProduit),
  siteId: integer("site_id").notNull().references(() => site.idSite),
  typeMouvement: text("type_mouvement", {
    enum: ["ACHAT", "VENTE", "CASSE", "TRANSFERT_ENTREE", "TRANSFERT_SORTIE", "INVENTAIRE", "RETOUR_CLIENT"],
  }).notNull(),
  quantite: integer("quantite").notNull(),
  motif: text("motif"), // obligatoire côté API pour CASSE/INVENTAIRE (5.2)
  dateMouvement: text("date_mouvement").notNull().default(now),
  utilisateurId: integer("utilisateur_id").notNull().references(() => utilisateur.idUser),
}, (t) => ({
  // dernière vente et dernière réception d'un article (rotation lente), mouvements d'un article : un parcours d'index, pas de la table
  produitTypeDateIdx: index("idx_stock_mouvement_produit_type_date").on(t.idProduit, t.typeMouvement, t.dateMouvement),
  dateIdx: index("idx_stock_mouvement_date").on(t.dateMouvement, t.idMouvement),
}));

export const facture = sqliteTable("facture", {
  idFacture: integer("id_facture").primaryKey({ autoIncrement: true }),
  siteId: integer("site_id").notNull().references(() => site.idSite),
  idAbonne: integer("id_abonne").references(() => abonne.idAbonne),
  statut: text("statut", { enum: ["BROUILLON", "VALIDEE"] }).notNull().default("BROUILLON"), // jamais imprimable en BROUILLON (6.4)
  // 6.4, 💡 Conseil d'architecte : une facture VALIDEE ne se modifie jamais
  // directement — sa correction passe par un AVOIR tracé (facture_origine_id),
  // aux lignes et au montant négatifs, jamais par une réécriture sur place.
  type: text("type", { enum: ["VENTE", "AVOIR"] }).notNull().default("VENTE"),
  factureOrigineId: integer("facture_origine_id").references((): AnySQLiteColumn => facture.idFacture),
  montantTotal: integer("montant_total").notNull().default(0),
  // 3.2.3, 6.1, 8.8 : "porte le total, la TVA/taxes le cas échéant" — figé au
  // taux en vigueur à la création (jamais recalculé après coup si le taux est
  // modifié ultérieurement en paramétrage) ; 0 quand aucune taxe n'est configurée.
  montantTaxe: integer("montant_taxe").notNull().default(0),
  creePar: integer("cree_par").notNull().references(() => utilisateur.idUser),
  dateCreation: text("date_creation").notNull().default(now),
  // vente validée un jour puis annulée : la facture et ses écritures restent (le passé ne change pas), mais elle n'est plus due, ni
  // encaissable. Une vente jamais validée s'efface, elle, entièrement.
  annuleeLe: text("annulee_le"),
  jetonVerification: text("jeton_verification").notNull().default(jetonAleatoire),
  // numéro présenté au client, « MMAA-rang » (1226-1) : attribué par un déclencheur de la base à la création (voir la migration), pour
  // qu'aucun chemin de vente ne puisse l'oublier. NULL pour les factures antérieures, qui gardent leur numéro d'origine (id_facture).
  numero: text("numero"),
}, (t) => ({
  numeroIdx: uniqueIndex("uq_facture_numero").on(t.numero),
  // 11.1 : indicateurs du jour et courbe de CA = factures d'un site, d'un statut, sur une plage de dates
  siteStatutDateIdx: index("idx_facture_site_statut_date").on(t.siteId, t.statut, t.dateCreation),
  abonneIdx: index("idx_facture_abonne").on(t.idAbonne),
  dateIdx: index("idx_facture_date").on(t.dateCreation, t.idFacture),
  origineIdx: index("idx_facture_origine").on(t.factureOrigineId),
}));

// dernier rang attribué dans chaque mois (période « MMAA ») : un numéro n'est jamais réutilisé, même après suppression d'une facture
export const factureCompteur = sqliteTable("facture_compteur", {
  periode: text("periode").primaryKey(),
  dernier: integer("dernier").notNull(),
});

// Ce qui fait le chiffre d'affaires : une ligne +1 le jour où une facture devient VALIDEE, une ligne −1 le jour où elle cesse de l'être. Les
// rapports comptent ces écritures à leur date, jamais la date de création ni le statut du moment : un jour terminé ne change plus. Écrite par des
// déclencheurs de la base (migration 0040) sur la table facture, quel que soit le chemin qui la modifie.
export const ecritureVente = sqliteTable("ecriture_vente", {
  idEcriture: integer("id_ecriture").primaryKey({ autoIncrement: true }),
  idFacture: integer("id_facture").notNull().references(() => facture.idFacture),
  sens: integer("sens").notNull(),
  dateEcriture: text("date_ecriture").notNull().default(now),
}, (t) => ({
  dateIdx: index("idx_ecriture_vente_date").on(t.dateEcriture, t.idFacture, t.sens),
  factureIdx: index("idx_ecriture_vente_facture").on(t.idFacture, t.dateEcriture),
}));

export const ligneVente = sqliteTable("ligne_vente", {
  idLigne: integer("id_ligne").primaryKey({ autoIncrement: true }),
  idFacture: integer("id_facture").notNull().references(() => facture.idFacture),
  idProduit: integer("id_produit").references(() => produit.idProduit),
  idKit: integer("id_kit").references(() => kit.idKit), // kit vendu (5.1.1) — distinct du produit stocké
  // 3.2.2, 5.4.2 : option complémentaire vendue avec un abonnement (ex.
  // Option English Plus) — rattachée au même numero_abonnement que la ligne
  // de formule, pour que la ventilation par famille (8.6) l'attribue
  // correctement sans logique spécifique.
  idOption: integer("id_option").references(() => optionComplement.idOption),
  numeroAbonnement: integer("numero_abonnement").references(() => abonnement.numeroAbonnement),
  // formule de l'abonnement AU MOMENT de la vente : un reçu ou un journal ancien ne prend pas la formule d'aujourd'hui. Remplie par un
  // déclencheur de la base (migration 0040) pour toute ligne rattachée à un abonnement ; un avoir reprend celle de la ligne qu'il corrige.
  idFormule: integer("id_formule").references(() => formule.idFormule),
  quantite: integer("quantite").notNull().default(1),
  prixApplique: integer("prix_applique").notNull(),
  // 6.4, 7.1 : "le tarif appliqué sur chaque ligne tient compte d'une
  // éventuelle promotion active (remise ponctuelle, tarif préférentiel
  // apporteur, etc.)" — montant en FCFA déduit du prix catalogue,
  // conservé pour la transparence du ticket ; prix_applique reste le
  // montant net facturé (catalogue − remise).
  remise: integer("remise").notNull().default(0),
  // 6.4 : sur une ligne d'AVOIR, pointe vers la ligne de la facture d'origine
  // corrigée — permet d'empêcher de créditer plus que ce qui a été facturé
  ligneOrigineId: integer("ligne_origine_id").references((): AnySQLiteColumn => ligneVente.idLigne),
}, (t) => ({
  factureIdx: index("idx_ligne_vente_facture").on(t.idFacture),
  abonnementIdx: index("idx_ligne_vente_abonnement").on(t.numeroAbonnement),
}));

export const paiement = sqliteTable("paiement", {
  idPaiement: integer("id_paiement").primaryKey({ autoIncrement: true }),
  idFacture: integer("id_facture").notNull().references(() => facture.idFacture),
  mode: text("mode", { enum: ["CASH", "CHEQUE", "VIREMENT", "MOBILE_MONEY"] }).notNull(),
  montant: integer("montant").notNull(),
  // 11.5 : "toute action sensible doit être journalisée... encaissement" —
  // un paiement complémentaire ultérieur (6.4) peut être enregistré par un
  // caissier différent de celui qui a créé la facture (facture.cree_par) ;
  // toujours un acteur humain (jamais de job automatique), contrairement à
  // journal_audit/historique_abonnement.
  utilisateurId: integer("utilisateur_id").notNull().references(() => utilisateur.idUser),
  referenceTransaction: text("reference_transaction"), // clé d'idempotence MOBILE_MONEY (13.2)
  // 6.5 : champs à saisir propres au chèque ("Banque, numéro de chèque,
  // titulaire, date") — renseignés uniquement lorsque mode = CHEQUE
  banque: text("banque"),
  numeroCheque: text("numero_cheque"),
  titulaireCheque: text("titulaire_cheque"),
  dateCheque: text("date_cheque"),
  // 6.5 : "Banque émettrice, référence de virement" — renseignés uniquement
  // lorsque mode = VIREMENT ; distinct de reference_transaction (MOBILE_MONEY,
  // contrainte d'unicité pour l'idempotence des callbacks) et de banque
  // ci-dessus (réutilisée comme "banque émettrice" pour un virement)
  referenceVirement: text("reference_virement"),
  // 6.5 : "Virement bancaire — Différée (rapprochement)", contrairement au
  // comptant et au chèque qui sont "Immédiate" — seul un virement démarre
  // en attente ; les autres modes n'ont pas de notion de rapprochement (null).
  statutRapprochement: text("statut_rapprochement", { enum: ["EN_ATTENTE", "RAPPROCHE"] }),
  // annuler un encaissement ne l'efface pas : une ligne de montant opposé, datée du jour de l'annulation, désigne celui qu'elle annule
  annulationDe: integer("annulation_de").references((): AnySQLiteColumn => paiement.idPaiement),
  datePaiement: text("date_paiement").notNull().default(now),
}, (t) => ({
  // idempotence des callbacks Orange Money : un même événement ne doit jamais créer deux paiements
  referenceUnique: uniqueIndex("idx_paiement_reference").on(t.referenceTransaction),
  // un encaissement ne s'annule qu'une fois
  annulationUnique: uniqueIndex("idx_paiement_annulation").on(t.annulationDe),
  factureIdx: index("idx_paiement_facture").on(t.idFacture),
  dateIdx: index("idx_paiement_date").on(t.datePaiement),
}));

// 6.6 : suivi d'une transaction de paiement mobile (Orange Money et
// extensible) — distincte de "paiement", qui n'est créé qu'une fois la
// transaction REUSSIE (cf. module fournisseur-paiement-mobile).
export const transactionMobileMoney = sqliteTable("transaction_mobile_money", {
  idTransaction: integer("id_transaction").primaryKey({ autoIncrement: true }),
  idFacture: integer("id_facture").notNull().references(() => facture.idFacture),
  parcours: text("parcours", { enum: ["USSD_CLIENT", "PUSH_MARCHAND"] }).notNull(),
  numeroTelephone: text("numero_telephone").notNull(),
  montant: integer("montant").notNull(),
  statut: text("statut", { enum: ["INITIEE", "EN_ATTENTE", "REUSSIE", "ECHOUEE", "EXPIREE"] }).notNull().default("INITIEE"),
  referenceTransaction: text("reference_transaction"), // fournie par l'opérateur à la soumission
  dateCreation: text("date_creation").notNull().default(now),
  dateExpiration: text("date_expiration").notNull(), // délai de validation de l'OTP dépassé (6.6)
}, (t) => ({
  factureIdx: index("idx_transaction_mobile_money_facture").on(t.idFacture),
}));

// 7.2, 7.3, 7.4 : réabonnement, changement de formule et échange de matériel modifient un abonnement existant dès la création de
// leur facture, même quand le paiement (Mobile Money) n'est pas encore là. Cette ligne garde de quoi défaire l'opération s'il n'aboutit
// jamais, ou si son encaissement est annulé : l'état de l'abonnement avant et après, les lignes d'historique créées et, pour un échange,
// le matériel concerné (JSON). Elle ne sert que tant que la facture est BROUILLON.
export const operationAbonnementEnAttente = sqliteTable("operation_abonnement_en_attente", {
  idFacture: integer("id_facture").primaryKey().references(() => facture.idFacture),
  numeroAbonnement: integer("numero_abonnement").notNull().references(() => abonnement.numeroAbonnement),
  type: text("type", { enum: ["REABONNEMENT", "CHANGEMENT_FORMULE", "ECHANGE_MATERIEL"] }).notNull(),
  details: text("details").notNull(),
});

export const savDossier = sqliteTable("sav_dossier", {
  idDossierSav: integer("id_dossier_sav").primaryKey({ autoIncrement: true }),
  siteId: integer("site_id").notNull().references(() => site.idSite),
  idAbonne: integer("id_abonne").references(() => abonne.idAbonne), // nullable : client non-abonné
  // 5.10 : "rattachement... à un client ponctuel non-abonné" — identité
  // saisie librement quand idAbonne est absent, pour la restitution et la
  // notification (8.4) de ce client.
  clientNom: text("client_nom"),
  clientTelephone: text("client_telephone"),
  descriptionPanne: text("description_panne").notNull(),
  etatReception: text("etat_reception"),
  diagnostic: text("diagnostic"),
  statut: text("statut", {
    enum: ["RECU", "DIAGNOSTIC", "DEVIS_ATTENTE", "REPARATION", "PRET", "LIVRE", "IRREPARABLE", "ABANDONNE"],
  }).notNull().default("RECU"),
  sousGarantie: integer("sous_garantie").notNull().default(0),
  montantMainOeuvre: integer("montant_main_oeuvre").notNull().default(0),
  idFacture: integer("id_facture").references(() => facture.idFacture), // générée au passage en PRET (5.10, 8.4)
  dateReception: text("date_reception").notNull().default(now),
}, (t) => ({
  factureIdx: index("idx_sav_dossier_facture").on(t.idFacture),
  abonneIdx: index("idx_sav_dossier_abonne").on(t.idAbonne),
}));

// pièces de rechange affectées à un dossier SAV (5.10) — décrémente le stock du produit
export const savPieceUtilisee = sqliteTable("sav_piece_utilisee", {
  idPieceUtilisee: integer("id_piece_utilisee").primaryKey({ autoIncrement: true }),
  idDossierSav: integer("id_dossier_sav").notNull().references(() => savDossier.idDossierSav),
  idProduit: integer("id_produit").notNull().references(() => produit.idProduit),
  quantite: integer("quantite").notNull().default(1),
});

// 5.10 : "photos optionnelles" du dossier SAV — fichiers stockés sur disque
// (mode local, 2.2), même approche que les sauvegardes exportées
// (sauvegarde.service.ts) : la base ne porte que les métadonnées.
export const savPhoto = sqliteTable("sav_photo", {
  idPhoto: integer("id_photo").primaryKey({ autoIncrement: true }),
  idDossierSav: integer("id_dossier_sav").notNull().references(() => savDossier.idDossierSav),
  nomFichier: text("nom_fichier").notNull(), // nom sur disque, unique et non devinable
  nomFichierOriginal: text("nom_fichier_original").notNull(),
  typeMime: text("type_mime").notNull(),
  dateAjout: text("date_ajout").notNull().default(now),
});

// historique des changements de statut du dossier SAV (5.10, 8.4) — utilisateur_id
// nullable pour rester cohérent avec historique_abonnement (actions automatisées)
export const savHistorique = sqliteTable("sav_historique", {
  idHistoSav: integer("id_histo_sav").primaryKey({ autoIncrement: true }),
  idDossierSav: integer("id_dossier_sav").notNull().references(() => savDossier.idDossierSav),
  statutAvant: text("statut_avant"),
  statutApres: text("statut_apres").notNull(),
  motif: text("motif"),
  utilisateurId: integer("utilisateur_id").references(() => utilisateur.idUser),
  dateChangement: text("date_changement").notNull().default(now),
}, (t) => ({
  dateIdx: index("idx_sav_historique_date").on(t.dateChangement, t.idHistoSav),
}));

// journal d'audit immuable — 11.5 : jamais de UPDATE/DELETE applicatif sur cette table
export const journalAudit = sqliteTable("journal_audit", {
  idAudit: integer("id_audit").primaryKey({ autoIncrement: true }),
  utilisateurId: integer("utilisateur_id").references(() => utilisateur.idUser), // NULL = job automatique (11.3, comme historique_abonnement)
  action: text("action", { enum: ["CREATION", "MODIFICATION", "SUPPRESSION"] }).notNull(),
  tableCible: text("table_cible").notNull(),
  idCible: text("id_cible").notNull(),
  valeurAvant: text("valeur_avant"), // JSON sérialisé
  valeurApres: text("valeur_apres"), // JSON sérialisé
  dateAction: text("date_action").notNull().default(now),
}, (t) => ({
  cibleIdx: index("idx_audit_cible").on(t.tableCible, t.idCible),
  // le journal se lit du plus récent au plus ancien, 200 entrées à la fois : un parcours d'index, pas un tri de toute la table
  dateIdx: index("idx_audit_date").on(t.dateAction, t.idAudit),
  tableDateIdx: index("idx_audit_table_date").on(t.tableCible, t.dateAction, t.idAudit),
}));

// 13.1 : clôture de caisse quotidienne — non demandée explicitement mais
// "indispensable en pratique... l'un des premiers contrôles qu'un gérant
// réclamera à l'usage" : fond d'ouverture, comptage de fermeture et écart
// théorique/réel par mode de paiement, avec validation par un rôle habilité.
export const clotureCaisse = sqliteTable("cloture_caisse", {
  idCloture: integer("id_cloture").primaryKey({ autoIncrement: true }),
  siteId: integer("site_id").notNull().references(() => site.idSite),
  fondOuverture: integer("fond_ouverture").notNull(),
  ouvertPar: integer("ouvert_par").notNull().references(() => utilisateur.idUser),
  dateOuverture: text("date_ouverture").notNull().default(now),
  statut: text("statut", { enum: ["OUVERTE", "FERMEE"] }).notNull().default("OUVERTE"),
  // validation par un rôle habilité (13.1) : encadrement uniquement (cf. exigerRole en app.ts)
  fermePar: integer("ferme_par").references(() => utilisateur.idUser),
  dateFermeture: text("date_fermeture"),
  ecartTotal: integer("ecart_total"),
  // frontière exacte avec la session suivante : le dernier paiement et le dernier règlement d'apporteur existant à la fermeture. La
  // session suivante compte strictement après, sans dépendre de la seconde de fermeture. Vides pour une clôture antérieure à cette
  // règle : la frontière retombe alors sur sa date de fermeture.
  dernierPaiementCompte: integer("dernier_paiement_compte"),
  dernierReglementCompte: integer("dernier_reglement_compte"),
});

// écart théorique (calculé depuis les paiements encaissés) / réel (comptage
// physique déclaré) par mode de paiement, figé à la fermeture de la session
export const clotureCaisseComptage = sqliteTable("cloture_caisse_comptage", {
  idComptage: integer("id_comptage").primaryKey({ autoIncrement: true }),
  idCloture: integer("id_cloture").notNull().references(() => clotureCaisse.idCloture),
  mode: text("mode", { enum: ["CASH", "CHEQUE", "VIREMENT", "MOBILE_MONEY"] }).notNull(),
  montantTheorique: integer("montant_theorique").notNull(),
  montantCompte: integer("montant_compte").notNull(),
  ecart: integer("ecart").notNull(),
});
