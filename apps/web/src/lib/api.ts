import type { ReperesFacture } from "@mboapilot/shared";
import type { EtatImprimable } from "@mboapilot/shared";
import type {
  AbonnementExpire,
  AlerteEcheance,
  Abonne,
  Abonnement,
  Apporteur,
  CatalogueFamille,
  ChangerFormuleResultat,
  ChangerStatutSavResultat,
  CommissionCanalplusEnCours,
  ComptePartage,
  CompteUtilisateur,
  DossierSav,
  DossierSavDetaille,
  SavPhoto,
  EchangeMaterielResultat,
  EntreeJournalAudit,
  Famille,
  FicheComptePartage,
  Fiche360,
  FicheApporteur,
  Formule,
  HistoriquePrixProduit,
  IndicateursJour,
  InfosEntreprise,
  KitBrut,
  MargeType,
  NouvelAbonne,
  OptionCatalogue,
  Paiement,
  ParcoursPaiementMobile,
  PointEvolutionCA,
  Produit,
  RecrutementResultat,
  ReglementCommission,
  Role,
  Site,
  StatutSav,
  StockMouvement,
  TransactionMobileMoney,
  TypeProduit,
  Utilisateur,
  VentilationPaiement,
  VerificationFacture,
} from "./types";

const BASE = "/api/v1";

// distingue une session expirée/invalide (-> forcer la reconnexion) d'une
// erreur métier ordinaire (-> simple message à l'utilisateur)
export class ErreurAuthentification extends Error {}

// serveur arrêté ou réseau coupé : le navigateur lève alors une TypeError au message anglais et technique (« Failed to fetch »), qui
// s'affichait tel quel au caissier. Distinguée des erreurs métier pour que l'interface puisse réessayer au lieu d'abandonner.
export class ErreurReseau extends Error {}

async function appelerServeur(...parametres: Parameters<typeof fetch>): Promise<Response> {
  try {
    return await fetch(...parametres);
  } catch (erreur) {
    if (erreur instanceof TypeError) throw new ErreurReseau("Impossible de joindre le serveur MboaPilot : vérifiez qu'il est démarré, puis réessayez.");
    throw erreur;
  }
}

async function lireJson<T>(reponse: Response): Promise<T> {
  // corps vide ou non JSON (réponse d'un proxy, d'un serveur arrêté) : pas d'exception technique
  const corps = await reponse.json().catch(() => null);
  if (!reponse.ok) {
    const message = corps?.erreur ?? corps?.message ?? "Erreur inattendue";
    if (reponse.status === 401) throw new ErreurAuthentification(message);
    throw new Error(message);
  }
  return corps as T;
}

function headersAuth(token: string): HeadersInit {
  return { Authorization: `Bearer ${token}` };
}

export async function login(identifiant: string, motDePasse: string): Promise<{ token: string; utilisateur: Utilisateur }> {
  const reponse = await appelerServeur(`${BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ identifiant, motDePasse }),
  });
  return lireJson(reponse);
}

// 10.1 : libère la place occupée par cet utilisateur (formule Essentiel : deux personnes connectées en même temps)
export async function deconnexionRequete(token: string): Promise<void> {
  await appelerServeur(`${BASE}/auth/deconnexion`, { method: "POST", headers: headersAuth(token) });
}

// Première installation : tant qu'aucun compte n'existe, l'application propose l'assistant d'installation (routes publiques)
export async function chargerEtatInstallation(): Promise<{ installee: boolean }> {
  const reponse = await appelerServeur(`${BASE}/installation/etat`);
  return lireJson(reponse);
}

export interface SaisieInstallation {
  nomEntreprise: string;
  nomSite: string;
  adresseSite?: string;
  administrateur: { prenom: string; nom: string; identifiant: string; motDePasse: string };
}

// renvoie directement la session du premier administrateur, comme une connexion
export async function installerRequete(saisie: SaisieInstallation): Promise<{ token: string; utilisateur: Utilisateur }> {
  const reponse = await appelerServeur(`${BASE}/installation`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(saisie),
  });
  return lireJson(reponse);
}

// 2.5.1 : profil COURANT (rôle, site) relu en base — celui reçu à la connexion peut avoir changé depuis
export async function chargerProfilCourant(token: string): Promise<Utilisateur> {
  const reponse = await appelerServeur(`${BASE}/auth/moi`, { headers: headersAuth(token) });
  return lireJson<Utilisateur>(reponse);
}

// 11.2 : session glissante — jeton neuf pour la même session, tant que l'actuel est encore valide
export async function renouvelerSessionRequete(token: string): Promise<{ token: string }> {
  const reponse = await appelerServeur(`${BASE}/auth/renouveler`, { method: "POST", headers: headersAuth(token) });
  return lireJson<{ token: string }>(reponse);
}

export async function rechercherAbonnes(token: string, siteId: number, q: string): Promise<Abonne[]> {
  if (!q.trim()) return [];
  const params = new URLSearchParams({ siteId: String(siteId), q });
  const reponse = await appelerServeur(`${BASE}/abonnes?${params.toString()}`, { headers: headersAuth(token) });
  return lireJson<Abonne[]>(reponse);
}

// 8.1 : fiche client 360°
export async function chargerFiche360(token: string, idAbonne: number): Promise<Fiche360> {
  const reponse = await appelerServeur(`${BASE}/abonnes/${idAbonne}/fiche-360`, { headers: headersAuth(token) });
  return lireJson<Fiche360>(reponse);
}

// 6.7 : reçu d'une facture déjà encaissée, reconstitué par le serveur pour être réimprimé (DUPLICATA)
export interface RecuFactureServeur {
  idFacture: number;
  numeroFacture?: string;
  dateHeure: string;
  numeroAbonnement: number | null;
  lignes: { libelle: string; montant: number }[];
  total: number;
  montantTaxe: number;
  jetonVerification: string;
  paiements: { mode: "CASH" | "CHEQUE" | "VIREMENT" | "MOBILE_MONEY"; montant: number; dateHeure: string }[];
  // ce qui a changé depuis la vente : avoirs (montants négatifs), argent rendu, solde dû aujourd'hui
  avoirs: { idFacture: number; dateHeure: string; montant: number }[];
  rembourse: number;
  soldeDu: number;
}

export async function chargerRecuFacture(token: string, idFacture: number): Promise<RecuFactureServeur> {
  const reponse = await appelerServeur(`${BASE}/factures/${idFacture}/recu`, { headers: headersAuth(token) });
  return lireJson<RecuFactureServeur>(reponse);
}

// 6.7 : n° abonné, décodeur et échéance à imprimer sur la facture
export async function chargerReperesFacture(token: string, idFacture: number): Promise<ReperesFacture> {
  const reponse = await appelerServeur(`${BASE}/factures/${idFacture}/reperes`, { headers: headersAuth(token) });
  return lireJson<ReperesFacture>(reponse);
}

// n° d'abonné attribué par CANAL+ : saisi une fois reçu, corrigé seulement par l'encadrement
export async function definirNumeroAbonneCanalRequete(token: string, idAbonne: number, numero: string): Promise<{ numeroAbonneCanal: string }> {
  const reponse = await appelerServeur(`${BASE}/abonnes/${idAbonne}/numero-canal`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify({ numero }),
  });
  return lireJson<{ numeroAbonneCanal: string }>(reponse);
}

// 3.2.2, 7.1 : saisie ou correction du numéro de décodeur d'un abonnement, sans vente
export async function definirNumeroDecodeurRequete(token: string, numeroAbonnement: number, numeroSerie: string): Promise<{ numeroSerie: string }> {
  const reponse = await appelerServeur(`${BASE}/abonnements/${numeroAbonnement}/decodeur`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify({ numeroSerie }),
  });
  return lireJson<{ numeroSerie: string }>(reponse);
}

// 6.4 : lignes d'une facture, pour choisir quoi créditer lors d'un avoir
export interface LigneFacture {
  idLigne: number;
  idProduit: number | null;
  idKit: number | null;
  numeroAbonnement: number | null;
  quantite: number;
  // 6.4 : quantité encore créditable (facturée moins ce que les avoirs déjà émis en ont repris)
  quantiteDisponible: number;
  // montant (positif) que ces avoirs ont déjà repris sur la ligne
  montantDejaCredite: number;
  // abonnement actif que cette vente a ouvert (le même sur toutes ses lignes), et s'il porte une commission encore annulable
  abonnementRecrute: number | null;
  commissionEnCours: boolean;
  prixApplique: number;
  ligneOrigineId: number | null;
  // nom de ce qui a été vendu : article, kit, option, formule ou main-d'œuvre
  libelle: string;
  libelleProduit: string | null;
  libelleKit: string | null;
}

export async function chargerLignesFacture(token: string, idFacture: number): Promise<LigneFacture[]> {
  const reponse = await appelerServeur(`${BASE}/factures/${idFacture}/lignes`, { headers: headersAuth(token) });
  return lireJson<LigneFacture[]>(reponse);
}

export interface EmettreAvoirPayload {
  lignes: { idLigneOrigine: number; quantite: number }[];
  restituerStock: boolean;
  userId: number;
  // argent rendu au client avec l'avoir : un paiement négatif, déduit du théorique de la clôture de caisse
  remboursement?: { mode: "CASH" | "CHEQUE" | "VIREMENT" | "MOBILE_MONEY"; montant?: number };
  // résilie avec l'avoir l'abonnement que la vente avait ouvert
  resilierAbonnement?: boolean;
}

export interface AvoirResultat {
  idFactureAvoir: number;
  montantTotal: number;
  montantRembourse: number;
  abonnementResilie: number | null;
  commissionAnnulee: boolean;
}

export async function emettreAvoirRequete(token: string, idFacture: number, payload: EmettreAvoirPayload): Promise<AvoirResultat> {
  const reponse = await appelerServeur(`${BASE}/factures/${idFacture}/avoir`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<AvoirResultat>(reponse);
}

// 6.4 : argent encore dû au client après un avoir, et son remboursement plus tard
export type ModeRemboursement = "CASH" | "CHEQUE" | "VIREMENT" | "MOBILE_MONEY";

export interface FactureARembourser {
  idFacture: number;
  numeroFacture?: string;
  dateCreation: string;
  client: string | null;
  montantARembourser: number;
}

export async function chargerARembourser(token: string): Promise<FactureARembourser[]> {
  const reponse = await appelerServeur(`${BASE}/factures/a-rembourser`, { headers: headersAuth(token) });
  return lireJson<FactureARembourser[]>(reponse);
}

export async function rembourserFactureRequete(token: string, idFacture: number, payload: { mode: ModeRemboursement; montant: number }): Promise<{ montantRembourse: number; resteARembourser: number }> {
  const reponse = await appelerServeur(`${BASE}/factures/${idFacture}/remboursements`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<{ montantRembourse: number; resteARembourser: number }>(reponse);
}

// ventes du comptoir sans client : aucune fiche ne les montre
export interface VenteSansClient {
  idFacture: number;
  numeroFacture?: string;
  dateCreation: string;
  montantTotal: number;
  montantAvoirs: number; // négatif, 0 sans avoir
  montantARembourser: number;
  paiements: Paiement[];
  lignes: { libelle: string; quantite: number }[];
}

export async function chargerVentesSansClient(token: string, numero: string): Promise<VenteSansClient[]> {
  const filtre = numero === "" ? "" : `?numero=${encodeURIComponent(numero)}`;
  const reponse = await appelerServeur(`${BASE}/factures/sans-client${filtre}`, { headers: headersAuth(token) });
  return lireJson<VenteSansClient[]>(reponse);
}

// 6.4 point 5, 9.4 : encaissement complémentaire sur le solde restant dû d'une facture
export interface EncaisserSoldePayload {
  userId: number;
  montant: number;
  modePaiement?: ModePaiementEncaissement;
  banque?: string;
  numeroCheque?: string;
  titulaireCheque?: string;
  dateCheque?: string;
  referenceVirement?: string;
}

export interface EncaisserSoldeResultat {
  idFacture: number;
  numeroFacture?: string;
  montantEncaisse: number;
  soldeRestant: number;
  statutFacture: "VALIDEE";
}

export async function encaisserSoldeFactureRequete(token: string, idFacture: number, payload: EncaisserSoldePayload): Promise<EncaisserSoldeResultat> {
  const reponse = await appelerServeur(`${BASE}/factures/${idFacture}/paiements`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<EncaisserSoldeResultat>(reponse);
}

// 6.4, 9.1 : vente de produits ou recrutement jamais encaissé (paiement Mobile Money abandonné) — stock sorti, abonnement ouvert
export type TypeVenteEnAttente = "PRODUITS" | "ABONNEMENT" | "REABONNEMENT" | "CHANGEMENT_FORMULE" | "ECHANGE_MATERIEL";

export interface VenteEnAttente {
  idFacture: number;
  numeroFacture?: string;
  dateCreation: string;
  montantTotal: number;
  client: string | null;
  type: TypeVenteEnAttente;
  // abonnement concerné : celui d'un recrutement qui s'annule avec la facture, ou celui qu'une opération a modifié
  numeroAbonnement: number | null;
  // pourquoi l'annulation est impossible pour l'instant (une opération plus récente repose sur l'abonnement), sinon null
  blocage: string | null;
  // la vente a déjà compté ou reçu un encaissement : annulée, sa facture reste dans les comptes
  resteAuxComptes: boolean;
  lignes: { libelle: string; quantite: number }[];
  paiementEnCours: boolean;
}

export async function chargerVentesEnAttente(token: string): Promise<VenteEnAttente[]> {
  const reponse = await appelerServeur(`${BASE}/factures/en-attente`, { headers: headersAuth(token) });
  return lireJson<VenteEnAttente[]>(reponse);
}

// annulation tracée côté serveur : stock restitué, facture (et abonnement d'un recrutement) supprimés
export async function annulerVenteEnAttenteRequete(token: string, idFacture: number): Promise<{ idFacture: number; montantTotal: number }> {
  const reponse = await appelerServeur(`${BASE}/factures/${idFacture}/en-attente`, { method: "DELETE", headers: headersAuth(token) });
  return lireJson<{ idFacture: number; montantTotal: number }>(reponse);
}

// 9.1, 11.5 : annulation d'un paiement mal saisi (mauvais mode, mauvais
// montant) — opération destructrice, journalisée côté serveur
export interface AnnulerPaiementResultat {
  idFacture: number;
  numeroFacture?: string;
  totalPaye: number;
  statutFacture: "BROUILLON" | "VALIDEE";
}

export async function annulerPaiementRequete(token: string, idPaiement: number, userId: number): Promise<AnnulerPaiementResultat> {
  const reponse = await appelerServeur(`${BASE}/paiements/${idPaiement}?userId=${userId}`, {
    method: "DELETE",
    headers: headersAuth(token),
  });
  return lireJson<AnnulerPaiementResultat>(reponse);
}

// export comptable (offre Pro) : journaux des ventes et des encaissements d'une période (jours de Douala, bornes incluses)
export interface ApercuExportComptable {
  ventes: { nombre: number; totalTtc: number; totalTva: number };
  encaissements: { nombre: number; total: number };
}

export type JournalComptable = "ventes" | "encaissements";

async function lireErreurExport(reponse: Response): Promise<never> {
  const corps = await reponse.json().catch(() => null);
  const message = corps?.erreur ?? "Erreur inattendue";
  if (reponse.status === 401) throw new ErreurAuthentification(message);
  throw new Error(message);
}

export async function chargerApercuExportComptable(token: string, du: string, au: string): Promise<ApercuExportComptable> {
  const reponse = await appelerServeur(`${BASE}/export-comptable/apercu?du=${du}&au=${au}`, { headers: headersAuth(token) });
  if (!reponse.ok) return lireErreurExport(reponse);
  return lireJson<ApercuExportComptable>(reponse);
}

export async function exporterJournalComptableRequete(token: string, journal: JournalComptable, du: string, au: string): Promise<{ csv: string; nomFichier: string }> {
  const reponse = await appelerServeur(`${BASE}/export-comptable/${journal}?du=${du}&au=${au}`, { headers: headersAuth(token) });
  if (!reponse.ok) return lireErreurExport(reponse);
  const nomFichier = /filename=([^;]+)/.exec(reponse.headers.get("content-disposition") ?? "")?.[1]?.trim() ?? `journal-${journal}-${du}-${au}.csv`;
  return { csv: await reponse.text(), nomFichier };
}

// États de gestion (état des ventes) : l'état complet pour l'écran, ou un fichier à télécharger. Les erreurs de période (400) sont montrées telles quelles.
export async function chargerEtatVentes(token: string, du: string, au: string): Promise<EtatImprimable> {
  const reponse = await appelerServeur(`${BASE}/etats/ventes?du=${du}&au=${au}`, { headers: headersAuth(token) });
  if (!reponse.ok) return lireErreurExport(reponse);
  return lireJson<EtatImprimable>(reponse);
}

export async function telechargerEtatVentes(token: string, format: "pdf" | "csv", du: string, au: string): Promise<{ blob: Blob; nomFichier: string }> {
  const reponse = await appelerServeur(`${BASE}/etats/ventes/${format}?du=${du}&au=${au}`, { headers: headersAuth(token) });
  // une erreur serveur imprévue (500) ne montre pas son message technique : l'utilisateur sait seulement que le fichier n'a pas pu être fabriqué
  if (reponse.status >= 500) throw new Error(`Impossible de générer le ${format === "pdf" ? "PDF" : "CSV"}. Réessayez dans un instant.`);
  if (!reponse.ok) return lireErreurExport(reponse);
  const nomFichier = /filename=([^;]+)/.exec(reponse.headers.get("content-disposition") ?? "")?.[1]?.trim() ?? `etat-des-ventes-${du}-au-${au}.${format}`;
  if (format === "pdf") return { blob: await reponse.blob(), nomFichier };
  // le BOM UTF-8 en tête : sans lui, Excel lit les accents comme du Windows-1252 (« CÃ¢ble »)
  return { blob: new Blob(["\uFEFF", await reponse.text()], { type: "text/csv;charset=utf-8" }), nomFichier };
}

// 6.5 : virements encaissés, pas encore retrouvés sur le relevé bancaire (le plus ancien d'abord) — `total` peut dépasser la liste
export interface VirementARapprocher {
  idPaiement: number;
  idFacture: number;
  numeroFacture?: string;
  montant: number;
  banque: string | null;
  referenceVirement: string | null;
  datePaiement: string;
  // null : vente sans client enregistré
  abonnePrenom: string | null;
  abonneNom: string | null;
  auteurPrenom: string | null;
  auteurNom: string | null;
}

export async function chargerVirementsARapprocher(token: string): Promise<{ total: number; virements: VirementARapprocher[] }> {
  const reponse = await appelerServeur(`${BASE}/paiements/a-rapprocher`, { headers: headersAuth(token) });
  return lireJson<{ total: number; virements: VirementARapprocher[] }>(reponse);
}

// 6.5 : confirmation manuelle du rapprochement bancaire d'un virement
export async function confirmerRapprochementRequete(token: string, idPaiement: number): Promise<Paiement> {
  const reponse = await appelerServeur(`${BASE}/paiements/${idPaiement}/rapprochement`, {
    method: "PATCH",
    headers: headersAuth(token),
  });
  return lireJson<Paiement>(reponse);
}

export interface ModifierAbonnePayload {
  civilite?: "M" | "MME" | null;
  nom?: string;
  prenom?: string;
  telephone?: string;
  // facultatifs : absent = inchangé ; null = effacé
  email?: string | null;
  numeroCni?: string | null;
  adresse?: string | null;
  // 6.3, 14.2 : "non modifiable après création sans droit administrateur" — rejeté par l'API pour tout autre rôle
  apporteurId?: number | null;
}

export async function modifierAbonneRequete(token: string, idAbonne: number, payload: ModifierAbonnePayload): Promise<Abonne> {
  const reponse = await appelerServeur(`${BASE}/abonnes/${idAbonne}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<Abonne>(reponse);
}

// 8.1 : fusion de doublons — opération destructrice, réservée à l'encadrement
export async function fusionnerAbonnesRequete(
  token: string,
  payload: { idAbonnePrincipal: number; idAbonneDoublon: number; userId: number }
): Promise<{ idAbonnePrincipal: number; idAbonneDoublon: number }> {
  const reponse = await appelerServeur(`${BASE}/abonnes/fusion`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson(reponse);
}

// 11.3 : anonymisation (droit de suppression) — outil technique, réservé à
// l'Administrateur ; voir l'avertissement dans AnonymiserAbonneDialog.tsx
export async function anonymiserAbonneRequete(token: string, idAbonne: number, userId: number): Promise<Abonne> {
  const reponse = await appelerServeur(`${BASE}/abonnes/${idAbonne}/anonymiser`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify({ userId }),
  });
  return lireJson<Abonne>(reponse);
}

export async function chargerCatalogue(token: string): Promise<CatalogueFamille[]> {
  const reponse = await appelerServeur(`${BASE}/catalogue`, { headers: headersAuth(token) });
  return lireJson<CatalogueFamille[]>(reponse);
}

// 9.2 : nécessaire pour détecter si l'abonné a déjà un abonnement dans la
// famille sélectionnée (réabonnement) ou non (recrutement).
export async function chargerAbonnementsAbonne(token: string, idAbonne: number): Promise<Abonnement[]> {
  const reponse = await appelerServeur(`${BASE}/abonnes/${idAbonne}/abonnements`, { headers: headersAuth(token) });
  return lireJson<Abonnement[]>(reponse);
}

// 8.6, 9.3 : abonnements à échéance (J-7/J-3/J-1) pour le tableau de bord,
// filtrable par famille
export async function chargerAlertesEcheance(token: string, siteId: number, idFamille?: number): Promise<AlerteEcheance[]> {
  const params = new URLSearchParams({ siteId: String(siteId) });
  if (idFamille !== undefined) params.set("idFamille", String(idFamille));
  const reponse = await appelerServeur(`${BASE}/alertes-echeance?${params}`, { headers: headersAuth(token) });
  return lireJson<AlerteEcheance[]>(reponse);
}

// 4.4, 8.8 : liste dédiée « Abonnements expirés » du tableau de bord,
// filtrable par famille — bornée par la durée de rétention paramétrable
export async function chargerAbonnementsExpires(token: string, siteId: number, idFamille?: number): Promise<AbonnementExpire[]> {
  const params = new URLSearchParams({ siteId: String(siteId) });
  if (idFamille !== undefined) params.set("idFamille", String(idFamille));
  const reponse = await appelerServeur(`${BASE}/abonnements-expires?${params}`, { headers: headersAuth(token) });
  return lireJson<AbonnementExpire[]>(reponse);
}

// 6.5 : moyen de paiement de l'encaissement — comptant par défaut ; le
// Mobile Money suit son propre parcours dédié (initierPaiementMobile), jamais ici
export type ModePaiementEncaissement = "CASH" | "CHEQUE" | "VIREMENT";

export interface RecruterPayload {
  siteId: number;
  userId: number;
  aujourdHui: string;
  abonne: { idAbonne: number } | NouvelAbonne;
  idFormule: number;
  idKit?: number;
  // 3.2.2, 7.1 : numéro de série du matériel installé (décodeur), lié au kit
  numeroSerie?: string;
  // n° d'abonné CANAL+, s'il est déjà connu au moment de la vente
  numeroAbonneCanal?: string;
  // 3.2.2, 5.4.2 : options complémentaires (ex. Option English Plus)
  idsOptions?: number[];
  montantEncaisse: number;
  // total affiché à la caisse : le serveur refuse l'opération si un prix a changé entre-temps
  totalAttendu?: number;
  apporteurId?: number;
  idComptePartage?: number; // 5.9 : écran affecté sur un compte streaming mutualisé
  remise?: number; // 6.4 : remise ponctuelle sur le prix de la formule
  nombrePeriodes?: number; // périodes de la formule payées en une fois, 1 si absent
  modePaiement?: ModePaiementEncaissement;
  banque?: string;
  numeroCheque?: string;
  titulaireCheque?: string;
  dateCheque?: string;
  referenceVirement?: string;
}

export async function recruter(token: string, payload: RecruterPayload): Promise<RecrutementResultat> {
  const reponse = await appelerServeur(`${BASE}/recrutements`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<RecrutementResultat>(reponse);
}

// 5.2, 7.3, 8.2 : catalogue des produits/pièces détachées, pour l'échange de matériel et sa gestion
export async function chargerProduits(token: string, siteId: number): Promise<Produit[]> {
  const reponse = await appelerServeur(`${BASE}/produits?siteId=${siteId}`, { headers: headersAuth(token) });
  return lireJson<Produit[]>(reponse);
}

export interface CreerVentePayload {
  siteId: number;
  userId: number;
  idAbonne?: number;
  nouvelAbonne?: NouvelAbonne;
  lignes: { idProduit: number; quantite: number; remise?: number }[];
  montantEncaisse: number;
  // total affiché à la caisse : le serveur refuse l'opération si un prix a changé entre-temps
  totalAttendu?: number;
  // Mobile Money : la facture est créée sans encaissement puis réglée aussitôt par le parcours dédié — seule vente non
  // soldée que le serveur accepte sans client
  paiementMobileDiffere?: boolean;
  modePaiement?: ModePaiementEncaissement;
  banque?: string;
  numeroCheque?: string;
  titulaireCheque?: string;
  dateCheque?: string;
  referenceVirement?: string;
}

export interface VenteResultat {
  idFacture: number;
  numeroFacture?: string;
  jetonVerification: string;
  statutFacture: "BROUILLON" | "VALIDEE";
  montantTotal: number;
  montantTaxe: number;
}

// 5.2, 5.3, 8.5 : vente rapide de produits physiques et services hors abonnement
export async function creerVenteRequete(token: string, payload: CreerVentePayload): Promise<VenteResultat> {
  const reponse = await appelerServeur(`${BASE}/ventes`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<VenteResultat>(reponse);
}

export interface CreerProduitPayload {
  siteId: number;
  type: TypeProduit;
  libelle: string;
  categorie?: string;
  codeBarres?: string;
  prixVente: number;
  coutRevient?: number;
  margeType?: MargeType;
  margeValeur?: number;
  margePourcentage?: number;
  suiviStock?: boolean;
  seuilAlerte?: number;
}

export async function creerProduitRequete(token: string, payload: CreerProduitPayload): Promise<Produit> {
  const reponse = await appelerServeur(`${BASE}/produits`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<Produit>(reponse);
}

export interface ModifierProduitPayload {
  libelle?: string;
  categorie?: string;
  codeBarres?: string;
  prixVente?: number;
  coutRevient?: number;
  margeType?: MargeType;
  margeValeur?: number;
  margePourcentage?: number;
  seuilAlerte?: number;
  userId: number;
}

export async function modifierProduitRequete(token: string, idProduit: number, payload: ModifierProduitPayload): Promise<Produit> {
  const reponse = await appelerServeur(`${BASE}/produits/${idProduit}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<Produit>(reponse);
}

// 8.2 : export de catalogue (CSV) — initialisation ou mise à jour tarifaire en masse
export async function exporterCatalogueCsvRequete(token: string, siteId: number): Promise<string> {
  const reponse = await appelerServeur(`${BASE}/produits/export-csv?siteId=${siteId}`, { headers: headersAuth(token) });
  if (!reponse.ok) {
    const corps = await reponse.json().catch(() => null);
    const message = corps?.erreur ?? "Erreur inattendue";
    if (reponse.status === 401) throw new ErreurAuthentification(message);
    throw new Error(message);
  }
  return reponse.text();
}

export interface ImporterCatalogueCsvPayload {
  siteId: number;
  userId: number;
  contenuCsv: string;
}

export interface ResultatImportCsv {
  crees: number;
  misAJour: number;
  erreurs: { ligne: number; message: string }[];
  // colonne facultative « Stock » : quantités de départ enregistrées (articles créés) et ignorées (articles déjà existants)
  stockInitialise: number;
  stockIgnore: number;
}

export async function importerCatalogueCsvRequete(token: string, payload: ImporterCatalogueCsvPayload): Promise<ResultatImportCsv> {
  const reponse = await appelerServeur(`${BASE}/produits/import-csv`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<ResultatImportCsv>(reponse);
}

export async function chargerHistoriquePrixProduit(token: string, idProduit: number): Promise<HistoriquePrixProduit[]> {
  const reponse = await appelerServeur(`${BASE}/produits/${idProduit}/historique-prix`, { headers: headersAuth(token) });
  return lireJson<HistoriquePrixProduit[]>(reponse);
}

export interface EchangerMaterielPayload {
  siteId: number;
  userId: number;
  idProduit: number;
  typeMateriel: string;
  numeroSerie?: string;
  sousGarantie: boolean;
  motif: string;
  montantEncaisse: number;
  modePaiement?: ModePaiementEncaissement;
  banque?: string;
  numeroCheque?: string;
  titulaireCheque?: string;
  dateCheque?: string;
  referenceVirement?: string;
}

export async function echangerMaterielRequete(
  token: string,
  numeroAbonnement: number,
  payload: EchangerMaterielPayload
): Promise<EchangeMaterielResultat> {
  const reponse = await appelerServeur(`${BASE}/abonnements/${numeroAbonnement}/echange-materiel`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<EchangeMaterielResultat>(reponse);
}

export interface ReabonnerPayload {
  siteId: number;
  userId: number;
  aujourdHui: string;
  idFormule?: number;
  // 3.2.2, 5.4.2, 7.2 : "ajuster ses options" au réabonnement
  idsOptions?: number[];
  montantEncaisse: number;
  // total affiché à la caisse : le serveur refuse l'opération si un prix a changé entre-temps
  totalAttendu?: number;
  remise?: number; // 6.4 : remise ponctuelle sur le prix de la formule
  nombrePeriodes?: number; // périodes de la formule payées en une fois, 1 si absent
  modePaiement?: ModePaiementEncaissement;
  banque?: string;
  numeroCheque?: string;
  titulaireCheque?: string;
  dateCheque?: string;
  referenceVirement?: string;
}

export async function reabonnerRequete(
  token: string,
  numeroAbonnement: number,
  payload: ReabonnerPayload
): Promise<RecrutementResultat> {
  const reponse = await appelerServeur(`${BASE}/abonnements/${numeroAbonnement}/reabonnements`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<RecrutementResultat>(reponse);
}

// 7.4 : changement de formule (migration) — abonnement ACTIF uniquement,
// formule de rang strictement supérieur, sans toucher aux dates de période.
export interface ChangerFormulePayload {
  siteId: number;
  userId: number;
  aujourdHui: string;
  idNouvelleFormule: number;
  // 3.2.2, 5.4.2, 7.4 : "ajuster ses options" lors de la migration
  idsOptions?: number[];
  montantEncaisse: number;
  // total affiché : le serveur refuse la migration si un prix a changé entre-temps
  totalAttendu?: number;
  modePaiement?: ModePaiementEncaissement;
  banque?: string;
  numeroCheque?: string;
  titulaireCheque?: string;
  dateCheque?: string;
  referenceVirement?: string;
}

// 4.3 : résiliation manuelle d'un abonnement ACTIF (état terminal) — motif obligatoire, historisé côté serveur
export async function resilierAbonnementRequete(token: string, numeroAbonnement: number, motif: string): Promise<{ numeroAbonnement: number; commissionAnnulee: boolean }> {
  const reponse = await appelerServeur(`${BASE}/abonnements/${numeroAbonnement}/resiliation`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify({ motif }),
  });
  return lireJson<{ numeroAbonnement: number; commissionAnnulee: boolean }>(reponse);
}

// reprise d'un abonné qui existait avant l'application : sa vraie date de fin, sans facture ni paiement ni commission (encadrement)
export interface ReprendreAbonnePayload {
  abonne: { idAbonne: number } | NouvelAbonne;
  idFormule: number;
  dateFin: string; // AAAA-MM-JJ
  numeroSerie?: string;
  idComptePartage?: number;
}

export async function reprendreAbonneRequete(token: string, payload: ReprendreAbonnePayload): Promise<{ numeroAbonnement: number; idAbonne: number; statut: "ACTIF" | "EXPIRE" }> {
  const reponse = await appelerServeur(`${BASE}/abonnements/reprise`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<{ numeroAbonnement: number; idAbonne: number; statut: "ACTIF" | "EXPIRE" }>(reponse);
}

export async function changerFormuleRequete(
  token: string,
  numeroAbonnement: number,
  payload: ChangerFormulePayload
): Promise<ChangerFormuleResultat> {
  const reponse = await appelerServeur(`${BASE}/abonnements/${numeroAbonnement}/changement-formule`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<ChangerFormuleResultat>(reponse);
}

// 5.10, 8.4 : module SAV
export async function chargerDossiersSav(token: string, siteId: number): Promise<DossierSav[]> {
  const reponse = await appelerServeur(`${BASE}/sav/dossiers?siteId=${siteId}`, { headers: headersAuth(token) });
  return lireJson<DossierSav[]>(reponse);
}

export async function chargerDossierSav(token: string, idDossierSav: number): Promise<DossierSavDetaille> {
  const reponse = await appelerServeur(`${BASE}/sav/dossiers/${idDossierSav}`, { headers: headersAuth(token) });
  return lireJson<DossierSavDetaille>(reponse);
}

export interface OuvrirDossierSavPayload {
  siteId: number;
  idAbonne?: number;
  clientNom?: string;
  clientTelephone?: string;
  descriptionPanne: string;
  etatReception?: string;
  sousGarantie: boolean;
  userId: number;
}

export async function ouvrirDossierSav(token: string, payload: OuvrirDossierSavPayload): Promise<DossierSav> {
  const reponse = await appelerServeur(`${BASE}/sav/dossiers`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<DossierSav>(reponse);
}

export async function affecterPieceSavRequete(
  token: string,
  idDossierSav: number,
  payload: { idProduit: number; quantite: number; userId: number }
): Promise<void> {
  const reponse = await appelerServeur(`${BASE}/sav/dossiers/${idDossierSav}/pieces`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  await lireJson(reponse);
}

export interface ChangerStatutSavPayload {
  nouveauStatut: StatutSav;
  userId: number;
  diagnostic?: string;
  motif?: string;
  montantMainOeuvre?: number;
  montantEncaisse?: number;
  modePaiement?: ModePaiementEncaissement;
  banque?: string;
  numeroCheque?: string;
  titulaireCheque?: string;
  dateCheque?: string;
  referenceVirement?: string;
}

export async function changerStatutSavRequete(
  token: string,
  idDossierSav: number,
  payload: ChangerStatutSavPayload
): Promise<ChangerStatutSavResultat> {
  const reponse = await appelerServeur(`${BASE}/sav/dossiers/${idDossierSav}/statut`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<ChangerStatutSavResultat>(reponse);
}

// 5.10 : "photos optionnelles" du dossier SAV
export async function televerserPhotoSav(token: string, idDossierSav: number, fichier: File): Promise<SavPhoto> {
  const corps = new FormData();
  corps.append("file", fichier);
  const reponse = await appelerServeur(`${BASE}/sav/dossiers/${idDossierSav}/photos`, {
    method: "POST",
    headers: headersAuth(token), // pas de Content-Type explicite : le navigateur pose la frontière multipart
    body: corps,
  });
  return lireJson<SavPhoto>(reponse);
}

// l'endpoint de la photo exige une authentification (Bearer) — une balise
// <img src> classique ne peut pas la porter, on récupère donc le fichier en
// blob puis on crée une URL locale temporaire (à révoquer après usage)
export async function chargerUrlPhotoSav(token: string, idPhoto: number): Promise<string> {
  const reponse = await appelerServeur(`${BASE}/sav/photos/${idPhoto}`, { headers: headersAuth(token) });
  if (!reponse.ok) throw new Error("Impossible de charger la photo.");
  return URL.createObjectURL(await reponse.blob());
}

// 6.3 : sous-distributeurs et apporteurs d'affaires
export async function chargerApporteurs(token: string): Promise<Apporteur[]> {
  const reponse = await appelerServeur(`${BASE}/apporteurs`, { headers: headersAuth(token) });
  return lireJson<Apporteur[]>(reponse);
}

export interface CreerApporteurPayload {
  nom: string;
  telephone?: string;
  tauxCommissionDefaut?: number;
}

export async function creerApporteurRequete(token: string, payload: CreerApporteurPayload): Promise<Apporteur> {
  const reponse = await appelerServeur(`${BASE}/apporteurs`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<Apporteur>(reponse);
}

export async function modifierApporteurRequete(
  token: string,
  idApporteur: number,
  payload: { actif?: boolean; tauxCommissionDefaut?: number }
): Promise<Apporteur> {
  const reponse = await appelerServeur(`${BASE}/apporteurs/${idApporteur}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<Apporteur>(reponse);
}

export async function chargerFicheApporteur(token: string, idApporteur: number): Promise<FicheApporteur> {
  const reponse = await appelerServeur(`${BASE}/apporteurs/${idApporteur}/fiche`, { headers: headersAuth(token) });
  return lireJson<FicheApporteur>(reponse);
}

// 6.3 : enregistre un règlement de commission versé à l'apporteur
export interface EnregistrerReglementPayload {
  montant: number;
  modePaiement: ModePaiementEncaissement;
  reference?: string;
  utilisateurId: number;
}

export async function enregistrerReglementRequete(
  token: string,
  idApporteur: number,
  payload: EnregistrerReglementPayload
): Promise<ReglementCommission> {
  const reponse = await appelerServeur(`${BASE}/apporteurs/${idApporteur}/reglements`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<ReglementCommission>(reponse);
}

// 5.2 : suivi de stock — alertes de rupture, historique des mouvements, et
// les trois actions correctives (réception d'achat, casse/perte, inventaire)
export async function chargerAlertesStock(token: string, siteId: number): Promise<Produit[]> {
  const reponse = await appelerServeur(`${BASE}/stock/alertes?siteId=${siteId}`, { headers: headersAuth(token) });
  return lireJson<Produit[]>(reponse);
}

// 8.6, 9.3 : "État des stocks — produits à rotation lente"
export interface ProduitRotationLente {
  produit: Produit;
  derniereVente: string | null;
  joursDepuisDerniereVente: number | null;
}

export async function chargerProduitsRotationLente(token: string, siteId: number): Promise<ProduitRotationLente[]> {
  const reponse = await appelerServeur(`${BASE}/stock/rotation-lente?siteId=${siteId}`, { headers: headersAuth(token) });
  return lireJson<ProduitRotationLente[]>(reponse);
}

export async function chargerMouvementsProduit(token: string, idProduit: number): Promise<StockMouvement[]> {
  const reponse = await appelerServeur(`${BASE}/produits/${idProduit}/mouvements`, { headers: headersAuth(token) });
  return lireJson<StockMouvement[]>(reponse);
}

export interface ReceptionnerAchatPayload {
  idProduit: number;
  siteId: number;
  quantite: number;
  coutUnitaire: number;
  userId: number;
}

export async function receptionnerAchatRequete(token: string, payload: ReceptionnerAchatPayload): Promise<Produit> {
  const reponse = await appelerServeur(`${BASE}/stock/achats`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<Produit>(reponse);
}

export interface EnregistrerCassePayload {
  idProduit: number;
  siteId: number;
  quantite: number;
  motif: string;
  userId: number;
}

export async function enregistrerCasseRequete(token: string, payload: EnregistrerCassePayload): Promise<Produit> {
  const reponse = await appelerServeur(`${BASE}/stock/casses`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<Produit>(reponse);
}

export interface AjusterInventairePayload {
  idProduit: number;
  siteId: number;
  quantiteComptee: number;
  motif: string;
  userId: number;
}

export async function ajusterInventaireRequete(token: string, payload: AjusterInventairePayload): Promise<Produit> {
  const reponse = await appelerServeur(`${BASE}/stock/inventaires`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<Produit>(reponse);
}

export interface TransfererStockPayload {
  idProduitSource: number;
  siteDestinationId: number;
  quantite: number;
  motif?: string;
  userId: number;
}

export interface TransfertResultat {
  produitSource: Produit;
  produitDestination: Produit;
}

// 5.2, 8.2 : transfert inter-site — mouvement double, article de destination créé si besoin
export async function transfererStockRequete(token: string, payload: TransfererStockPayload): Promise<TransfertResultat> {
  const reponse = await appelerServeur(`${BASE}/stock/transferts`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<TransfertResultat>(reponse);
}

// 6.6 : paiement mobile (Orange Money et extensible)
export interface InitierPaiementMobilePayload {
  idFacture: number;
  numeroFacture?: string;
  numeroTelephone: string;
  montant: number;
  parcours: ParcoursPaiementMobile;
}

export async function initierPaiementMobileRequete(token: string, payload: InitierPaiementMobilePayload): Promise<TransactionMobileMoney> {
  const reponse = await appelerServeur(`${BASE}/paiements-mobiles`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<TransactionMobileMoney>(reponse);
}

export async function chargerTransactionMobile(token: string, idTransaction: number): Promise<TransactionMobileMoney> {
  const reponse = await appelerServeur(`${BASE}/paiements-mobiles/${idTransaction}`, { headers: headersAuth(token) });
  return lireJson<TransactionMobileMoney>(reponse);
}

// 6.6 : "polling ou callback/webhook" — sans webhook opérateur réel, la
// caisse interroge périodiquement ce point d'entrée.
export async function actualiserTransactionMobileRequete(token: string, idTransaction: number): Promise<TransactionMobileMoney> {
  const reponse = await appelerServeur(`${BASE}/paiements-mobiles/${idTransaction}/actualiser`, {
    method: "POST",
    headers: headersAuth(token),
  });
  return lireJson<TransactionMobileMoney>(reponse);
}

// 8.6, 9.3 : tableau de bord de pilotage (Administrateur/Gérant/Comptable)
export async function chargerIndicateursJour(token: string, siteId: number, aujourdHui: string): Promise<IndicateursJour> {
  const reponse = await appelerServeur(`${BASE}/tableau-bord/indicateurs?siteId=${siteId}&aujourdHui=${aujourdHui}`, { headers: headersAuth(token) });
  return lireJson<IndicateursJour>(reponse);
}

// 9.3 : courbe d'évolution du CA, "filtrable... par famille d'activité"
export async function chargerEvolutionCA(
  token: string,
  siteId: number,
  aujourdHui: string,
  jours: number,
  libelleFamille?: string
): Promise<PointEvolutionCA[]> {
  const filtre = libelleFamille ? `&libelleFamille=${encodeURIComponent(libelleFamille)}` : "";
  const reponse = await appelerServeur(`${BASE}/tableau-bord/evolution-ca?siteId=${siteId}&aujourdHui=${aujourdHui}&jours=${jours}${filtre}`, {
    headers: headersAuth(token),
  });
  return lireJson<PointEvolutionCA[]>(reponse);
}

// 8.6 : "Chiffre d'affaires — par famille d'activité (produits, abonnements TV, streaming, SAV)"
export interface VentilationCAFamille {
  libelle: string;
  montant: number;
}

export async function chargerVentilationCA(token: string, siteId: number, aujourdHui: string): Promise<VentilationCAFamille[]> {
  const reponse = await appelerServeur(`${BASE}/tableau-bord/ventilation-ca?siteId=${siteId}&aujourdHui=${aujourdHui}`, { headers: headersAuth(token) });
  return lireJson<VentilationCAFamille[]>(reponse);
}

// 6.1, 8.6 : "Marge / rentabilité — consolidée... par famille et par article"
export interface MargeArticle {
  idProduit: number;
  libelle: string;
  quantiteVendue: number;
  margeEstimee: number;
}

export async function chargerMargeParArticle(token: string, siteId: number, aujourdHui: string): Promise<MargeArticle[]> {
  const reponse = await appelerServeur(`${BASE}/tableau-bord/marge-par-article?siteId=${siteId}&aujourdHui=${aujourdHui}`, { headers: headersAuth(token) });
  return lireJson<MargeArticle[]>(reponse);
}

// 10.4 : état de la licence éditeur (mode dégradé après expiration du délai de grâce hors ligne)
export interface StatutLicence {
  palier: string;
  dateExpirationAbonnement: string;
  derniereRevalidationReussie: string;
  etat: "ACTIVE" | "DEGRADE";
  joursRestantsGrace: number;
  // jours avant l'échéance de l'abonnement éditeur : négatif une fois dépassée
  joursRestantsAbonnement: number;
  // identifiant de cette installation : l'éditeur en a besoin pour émettre une clé de renouvellement
  empreinteInstallation: string;
  // vrai quand l'éditeur a inscrit sa clé publique : l'abonnement se prolonge alors avec une clé signée, plus par saisie d'une date
  renouvellementParCle: boolean;
}

export async function chargerEtatLicence(token: string): Promise<StatutLicence> {
  const reponse = await appelerServeur(`${BASE}/licence/etat`, { headers: headersAuth(token) });
  return lireJson<StatutLicence>(reponse);
}

// pilote : l'administrateur prolonge l'abonnement en saisissant la nouvelle échéance (AAAA-MM-JJ)
export async function prolongerLicenceRequete(token: string, dateExpiration: string): Promise<StatutLicence> {
  const reponse = await appelerServeur(`${BASE}/licence/expiration`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify({ dateExpiration }),
  });
  return lireJson<StatutLicence>(reponse);
}

// 10.4 : applique une clé de renouvellement signée par l'éditeur
export async function appliquerCleLicenceRequete(token: string, cle: string): Promise<StatutLicence> {
  const reponse = await appelerServeur(`${BASE}/licence/cle`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify({ cle }),
  });
  return lireJson<StatutLicence>(reponse);
}

export async function revaliderLicence(token: string): Promise<StatutLicence> {
  const reponse = await appelerServeur(`${BASE}/licence/revalider`, { method: "POST", headers: headersAuth(token) });
  return lireJson<StatutLicence>(reponse);
}

export async function chargerValorisationStock(token: string, siteId: number): Promise<number> {
  const reponse = await appelerServeur(`${BASE}/tableau-bord/valorisation-stock?siteId=${siteId}`, { headers: headersAuth(token) });
  const { valorisation } = await lireJson<{ valorisation: number }>(reponse);
  return valorisation;
}

export async function chargerEncaissementsJour(token: string, siteId: number, aujourdHui: string): Promise<VentilationPaiement[]> {
  const reponse = await appelerServeur(`${BASE}/tableau-bord/encaissements-jour?siteId=${siteId}&aujourdHui=${aujourdHui}`, { headers: headersAuth(token) });
  return lireJson<VentilationPaiement[]>(reponse);
}

export async function chargerCommissionsCanalplusEnCours(token: string, siteId: number): Promise<CommissionCanalplusEnCours[]> {
  const reponse = await appelerServeur(`${BASE}/tableau-bord/commissions-canalplus?siteId=${siteId}`, { headers: headersAuth(token) });
  return lireJson<CommissionCanalplusEnCours[]>(reponse);
}

// 8.6, 6.3 : "Suivi des apporteurs d'affaires — Chiffre d'affaires et
// commissions générés par chaque apporteur" — résumé pour le tableau de bord
export interface ResumeApporteur {
  idApporteur: number;
  nom: string;
  chiffreAffaires: number;
  montantCommissionConfirmee: number;
  montantCommissionRegle: number;
  soldeCommissionDu: number;
}

export async function chargerResumesApporteurs(token: string): Promise<ResumeApporteur[]> {
  const reponse = await appelerServeur(`${BASE}/tableau-bord/apporteurs`, { headers: headersAuth(token) });
  return lireJson<ResumeApporteur[]>(reponse);
}

// 8.7 : gestion des comptes utilisateurs, des sites et journal d'audit —
// réservé à l'Administrateur
export async function chargerUtilisateurs(token: string): Promise<CompteUtilisateur[]> {
  const reponse = await appelerServeur(`${BASE}/utilisateurs`, { headers: headersAuth(token) });
  return lireJson<CompteUtilisateur[]>(reponse);
}

export interface CreerCompteUtilisateurPayload {
  nom: string;
  prenom: string;
  identifiant: string;
  motDePasse: string;
  role: Role;
  siteId?: number;
}

export async function creerCompteUtilisateurRequete(token: string, payload: CreerCompteUtilisateurPayload): Promise<CompteUtilisateur> {
  const reponse = await appelerServeur(`${BASE}/utilisateurs`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<CompteUtilisateur>(reponse);
}

export async function modifierCompteUtilisateurRequete(
  token: string,
  idUser: number,
  payload: { actif?: boolean; role?: Role }
): Promise<CompteUtilisateur> {
  const reponse = await appelerServeur(`${BASE}/utilisateurs/${idUser}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<CompteUtilisateur>(reponse);
}

// 8.7, 11.2 : réinitialisation du mot de passe d'un compte existant
export async function reinitialiserMotDePasseRequete(token: string, idUser: number, motDePasse: string): Promise<CompteUtilisateur> {
  const reponse = await appelerServeur(`${BASE}/utilisateurs/${idUser}/mot-de-passe`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify({ motDePasse }),
  });
  return lireJson<CompteUtilisateur>(reponse);
}

// 2.5.1 : chacun change SON mot de passe (l'actuel est revérifié côté serveur). L'ancien jeton cesse alors de valoir (11.2) :
// le serveur en renvoie un neuf, à garder pour poursuivre la session.
export async function changerSonMotDePasseRequete(token: string, motDePasseActuel: string, nouveauMotDePasse: string): Promise<string> {
  const reponse = await appelerServeur(`${BASE}/auth/mot-de-passe`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify({ motDePasseActuel, nouveauMotDePasse }),
  });
  const { token: nouveauToken } = await lireJson<{ ok: boolean; token: string }>(reponse);
  return nouveauToken;
}

export async function chargerSites(token: string): Promise<Site[]> {
  const reponse = await appelerServeur(`${BASE}/sites`, { headers: headersAuth(token) });
  return lireJson<Site[]>(reponse);
}

export async function creerSiteRequete(token: string, payload: { nom: string; adresse?: string }): Promise<Site> {
  const reponse = await appelerServeur(`${BASE}/sites`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<Site>(reponse);
}

export async function modifierSiteRequete(
  token: string,
  idSite: number,
  payload: { nom?: string; adresse?: string; telephone?: string; telephoneWhatsapp?: string; email?: string; siteWeb?: string; actif?: boolean }
): Promise<Site> {
  const reponse = await appelerServeur(`${BASE}/sites/${idSite}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<Site>(reponse);
}

// le journal est paginé côté serveur (200 entrées par défaut) : curseur = celui de la plus ancienne
// entrée déjà affichée, pour remonter dans le temps
export async function chargerJournalAudit(token: string, filtre: { perimetre?: string; tableCible?: string }, curseur?: string): Promise<EntreeJournalAudit[]> {
  const parametres = new URLSearchParams();
  if (filtre.perimetre) parametres.set("perimetre", filtre.perimetre);
  if (filtre.tableCible) parametres.set("tableCible", filtre.tableCible);
  if (curseur !== undefined) parametres.set("curseur", curseur);
  const requete = parametres.toString();
  const reponse = await appelerServeur(`${BASE}/audit${requete ? `?${requete}` : ""}`, { headers: headersAuth(token) });
  return lireJson<EntreeJournalAudit[]>(reponse);
}

// 8.8 : back-office catalogue — familles, formules, options (paramétrage
// sans intervention développeur), réservé à l'encadrement (gestionCatalogue)
export async function chargerFamilles(token: string): Promise<Famille[]> {
  const reponse = await appelerServeur(`${BASE}/catalogue/familles`, { headers: headersAuth(token) });
  return lireJson<Famille[]>(reponse);
}

// annexe 14.1 : tarifs de référence des opérateurs, à charger en un clic plutôt qu'à saisir à la main
export interface OperateurDepart {
  cle: string;
  libelle: string;
  nombreFormules: number;
  nombreKits: number;
  nombreOptions: number;
  notes: string[];
}

export interface ResultatChargementDepart {
  crees: { familles: number; formules: number; kits: number; options: number; liaisons: number };
  dejaPresents: number;
  notes: string[];
}

// Le seul opérateur Mobile Money fourni est un simulateur : le serveur dit si le mode est utilisable (démo, essai explicite, vrai opérateur)
export async function chargerDisponibiliteMobileMoney(token: string): Promise<boolean> {
  const reponse = await appelerServeur(`${BASE}/paiement-mobile/disponibilite`, { headers: headersAuth(token) });
  return (await lireJson<{ disponible: boolean }>(reponse)).disponible === true;
}

export async function chargerOperateursDepart(token: string): Promise<OperateurDepart[]> {
  const reponse = await appelerServeur(`${BASE}/catalogue/depart`, { headers: headersAuth(token) });
  return lireJson<OperateurDepart[]>(reponse);
}

export async function chargerCatalogueDepartRequete(token: string, operateurs: string[]): Promise<ResultatChargementDepart> {
  const reponse = await appelerServeur(`${BASE}/catalogue/depart`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify({ operateurs }),
  });
  return lireJson<ResultatChargementDepart>(reponse);
}

export async function creerFamilleRequete(token: string, payload: { libelle: string }): Promise<Famille> {
  const reponse = await appelerServeur(`${BASE}/catalogue/familles`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<Famille>(reponse);
}

// toutes les formules de la famille, y compris désactivées (contrairement à
// chargerCatalogue, filtré actif = 1 pour la vente)
export async function chargerFormulesFamille(token: string, idFamille: number): Promise<Formule[]> {
  const reponse = await appelerServeur(`${BASE}/catalogue/formules?idFamille=${idFamille}`, { headers: headersAuth(token) });
  return lireJson<Formule[]>(reponse);
}

export interface CreerFormulePayload {
  idFamille: number;
  libelle: string;
  prix: number;
  rang: number;
  modeDuree?: "STRICT_30J" | "MOIS_CIVIL";
  dureeCycles?: number;
}

export async function creerFormuleRequete(token: string, payload: CreerFormulePayload): Promise<Formule> {
  const reponse = await appelerServeur(`${BASE}/catalogue/formules`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<Formule>(reponse);
}

export interface ModifierFormulePayload {
  libelle?: string;
  prix?: number;
  rang?: number;
  modeDuree?: "STRICT_30J" | "MOIS_CIVIL";
  dureeCycles?: number;
  actif?: boolean;
}

export async function modifierFormuleRequete(token: string, idFormule: number, payload: ModifierFormulePayload): Promise<Formule> {
  const reponse = await appelerServeur(`${BASE}/catalogue/formules/${idFormule}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<Formule>(reponse);
}

export async function chargerOptions(token: string): Promise<OptionCatalogue[]> {
  const reponse = await appelerServeur(`${BASE}/catalogue/options`, { headers: headersAuth(token) });
  return lireJson<OptionCatalogue[]>(reponse);
}

export async function creerOptionRequete(token: string, payload: { libelle: string; prix: number; idFamille: number }): Promise<OptionCatalogue> {
  const reponse = await appelerServeur(`${BASE}/catalogue/options`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<OptionCatalogue>(reponse);
}

export async function modifierOptionRequete(token: string, idOption: number, payload: { libelle?: string; prix?: number; idFamille?: number }): Promise<OptionCatalogue> {
  const reponse = await appelerServeur(`${BASE}/catalogue/options/${idOption}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<OptionCatalogue>(reponse);
}

export async function lierOptionFormuleRequete(
  token: string,
  payload: { idFormule: number; idOption: number; prixSurcharge?: number }
): Promise<void> {
  const reponse = await appelerServeur(`${BASE}/catalogue/options/compat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  await lireJson(reponse);
}

export async function delierOptionFormuleRequete(token: string, idOption: number, idFormule: number): Promise<void> {
  const reponse = await appelerServeur(`${BASE}/catalogue/options/${idOption}/compat/${idFormule}`, {
    method: "DELETE",
    headers: headersAuth(token),
  });
  if (!reponse.ok) {
    const corps = await reponse.json().catch(() => ({}));
    throw new Error(corps?.erreur ?? "Erreur inattendue");
  }
}

// 5.1.1, 8.8 : back-office des règles de prix dynamique des kits
export async function chargerKits(token: string, idFamille: number): Promise<KitBrut[]> {
  const reponse = await appelerServeur(`${BASE}/catalogue/kits?idFamille=${idFamille}`, { headers: headersAuth(token) });
  return lireJson<KitBrut[]>(reponse);
}

export interface CreerKitPayload {
  idFamille: number;
  libelle: string;
  reglePrix: "PRIX_FIXE" | "PRIX_DECODEUR_VARIABLE_SELON_FORMULE" | "PRIX_KIT_FIXE_PAR_DIFFERENTIEL";
  prixFixe?: number;
  prixParaboleAccessoires?: number;
  idFormuleReference?: number;
  prixKitReference?: number;
}

export async function creerKitRequete(token: string, payload: CreerKitPayload): Promise<KitBrut> {
  const reponse = await appelerServeur(`${BASE}/catalogue/kits`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<KitBrut>(reponse);
}

export interface ModifierKitPayload {
  libelle?: string;
  reglePrix?: "PRIX_FIXE" | "PRIX_DECODEUR_VARIABLE_SELON_FORMULE" | "PRIX_KIT_FIXE_PAR_DIFFERENTIEL";
  prixFixe?: number;
  prixParaboleAccessoires?: number;
  idFormuleReference?: number;
  prixKitReference?: number;
}

export async function modifierKitRequete(token: string, idKit: number, payload: ModifierKitPayload): Promise<KitBrut> {
  const reponse = await appelerServeur(`${BASE}/catalogue/kits/${idKit}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<KitBrut>(reponse);
}

export async function definirPrixDecodeurKitRequete(
  token: string,
  payload: { idKit: number; idFormule: number; prixDecodeur: number }
): Promise<void> {
  const reponse = await appelerServeur(`${BASE}/catalogue/kits/prix-decodeur`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  await lireJson(reponse);
}

export async function supprimerPrixDecodeurKitRequete(token: string, idKit: number, idFormule: number): Promise<void> {
  const reponse = await appelerServeur(`${BASE}/catalogue/kits/${idKit}/prix-decodeur/${idFormule}`, {
    method: "DELETE",
    headers: headersAuth(token),
  });
  if (!reponse.ok) {
    const corps = await reponse.json().catch(() => ({}));
    throw new Error(corps?.erreur ?? "Erreur inattendue");
  }
}

// 5.1, 5.2 : composition physique d'un kit ("produit composé") — décrémentée
// du stock à la vente
export interface SaisieComposantKit {
  idKit: number;
  idProduit: number;
  quantite: number;
}

export interface ComposantKit extends SaisieComposantKit {
  libelle: string;
  // l'article manque à la boutique de l'appelant : le kit ne peut pas s'y vendre
  manqueIci: boolean;
}

export async function chargerComposantsKit(token: string, idKit: number): Promise<ComposantKit[]> {
  const reponse = await appelerServeur(`${BASE}/catalogue/kits/${idKit}/composants`, { headers: headersAuth(token) });
  return lireJson<ComposantKit[]>(reponse);
}

export async function definirComposantKitRequete(token: string, payload: SaisieComposantKit): Promise<SaisieComposantKit> {
  const reponse = await appelerServeur(`${BASE}/catalogue/kits/composants`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<SaisieComposantKit>(reponse);
}

export async function supprimerComposantKitRequete(token: string, idKit: number, idProduit: number): Promise<void> {
  const reponse = await appelerServeur(`${BASE}/catalogue/kits/${idKit}/composants/${idProduit}`, {
    method: "DELETE",
    headers: headersAuth(token),
  });
  if (!reponse.ok) {
    const corps = await reponse.json().catch(() => ({}));
    throw new Error(corps?.erreur ?? "Erreur inattendue");
  }
}

// 6.7 : en-tête entreprise/site pour le ticket de caisse et la facture pro-forma
export async function chargerInfosEntreprise(token: string): Promise<InfosEntreprise> {
  const reponse = await appelerServeur(`${BASE}/entreprise`, { headers: headersAuth(token) });
  return lireJson<InfosEntreprise>(reponse);
}

// 3.2.1, 13.2 : "personnalisation par entreprise (logo...)" sur les documents commerciaux
export async function televerserLogoEntreprise(token: string, fichier: File): Promise<InfosEntreprise["entreprise"]> {
  const corps = new FormData();
  corps.append("file", fichier);
  const reponse = await appelerServeur(`${BASE}/entreprise/logo`, {
    method: "POST",
    headers: headersAuth(token), // pas de Content-Type explicite : le navigateur pose la frontière multipart
    body: corps,
  });
  return lireJson<InfosEntreprise["entreprise"]>(reponse);
}

// l'endpoint du logo exige une authentification (Bearer) — une balise <img
// src> classique ne peut pas la porter, on récupère donc le fichier en blob
// puis on crée une URL locale temporaire (même approche que les photos SAV)
export async function chargerUrlLogoEntreprise(token: string): Promise<string | null> {
  const reponse = await appelerServeur(`${BASE}/entreprise/logo`, { headers: headersAuth(token) });
  if (!reponse.ok) return null;
  return URL.createObjectURL(await reponse.blob());
}

// image publicitaire des factures
export async function televerserImagePromo(token: string, fichier: File): Promise<void> {
  const corps = new FormData();
  corps.append("file", fichier);
  await lireJson(await appelerServeur(`${BASE}/entreprise/image-promo`, { method: "POST", headers: headersAuth(token), body: corps }));
}

export async function retirerImagePromoRequete(token: string): Promise<void> {
  await lireJson(await appelerServeur(`${BASE}/entreprise/image-promo`, { method: "DELETE", headers: headersAuth(token) }));
}

export async function chargerUrlImagePromo(token: string): Promise<string | null> {
  const reponse = await appelerServeur(`${BASE}/entreprise/image-promo`, { headers: headersAuth(token) });
  if (!reponse.ok) return null;
  return URL.createObjectURL(await reponse.blob());
}

// 6.1, 6.2, 4.4, 8.8 : taux de TVA (le cas échéant), mentions légales des
// documents commerciaux, taux de commission vendeur par défaut et jalons d'alerte
export async function modifierEntrepriseRequete(
  token: string,
  payload: {
    tauxTva?: number | null;
    mentionsLegales?: string | null;
    messagePromo?: string | null;
    promoJusquau?: string | null;
    tauxCommissionVendeurDefaut?: number | null;
    jalonAlerteUrgent?: number;
    jalonAlerteModere?: number;
    jalonAlerteAnticipe?: number;
    dureeRetentionExpiresJours?: number;
    politiqueMdpLongueurMin?: number;
    politiqueMdpExigerMajuscule?: boolean;
    politiqueMdpExigerChiffre?: boolean;
    politiqueMdpExigerCaractereSpecial?: boolean;
    dureeConservationDonneesJours?: number;
    delaiGraceReabonnementJours?: number;
    tauxGarantiePourcent?: number;
    plafondRemiseCaissierPourcent?: number;
    adressePubliqueVerification?: string | null;
  }
): Promise<InfosEntreprise["entreprise"]> {
  const reponse = await appelerServeur(`${BASE}/entreprise`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<InfosEntreprise["entreprise"]>(reponse);
}

// 11.4, 6.7 : configure l'imprimante réseau ESC/POS du site de l'appelant
// — chaîne vide pour imprimanteHote efface la configuration.
export async function configurerImprimanteRequete(token: string, payload: { imprimanteHote?: string; imprimantePort?: number }): Promise<InfosEntreprise["site"]> {
  const reponse = await appelerServeur(`${BASE}/site/imprimante`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<InfosEntreprise["site"]>(reponse);
}

// Relance WhatsApp ouverte depuis le tableau de bord : notée dans le journal des notifications du client (statut « ouverte », jamais « envoyée »)
export async function enregistrerRelanceWhatsAppRequete(
  token: string,
  idAbonne: number,
  payload: { evenement: "ALERTE_ECHEANCE" | "ABONNEMENT_EXPIRE"; message: string; numeroAbonnement: number },
): Promise<{ dateEnvoi: string }> {
  const reponse = await appelerServeur(`${BASE}/abonnes/${idAbonne}/relances-whatsapp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<{ dateEnvoi: string }>(reponse);
}

// coordonnées de la boutique de l'appelant : chaîne vide = effacer, champ absent = inchangé
export interface CoordonneesSitePayload {
  adresse?: string;
  telephone?: string;
  telephoneWhatsapp?: string;
  email?: string;
  siteWeb?: string;
}

export async function modifierCoordonneesSiteRequete(token: string, payload: CoordonneesSitePayload): Promise<InfosEntreprise["site"]> {
  const reponse = await appelerServeur(`${BASE}/site/coordonnees`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<InfosEntreprise["site"]>(reponse);
}

// 11.4, 6.7 : déclenche l'impression ESC/POS du ticket — imprime:false si
// aucune imprimante n'est configurée pour le site (repli sur window.print())
export interface TicketImpressionPayload {
  operation: string;
  numeroAbonnement: number | null;
  lignes: { libelle: string; montant: number }[];
  total: number;
  montantTaxe: number;
  modePaiement: "CASH" | "CHEQUE" | "VIREMENT" | "MOBILE_MONEY";
  montantEncaisse: number;
  dateHeure: string;
  // 6.4 : seul le ticket d'une facture validée (au moins un encaissement) s'imprime
  idFacture: number;
  numeroFacture?: string;
}

export async function imprimerTicketEscPosRequete(token: string, payload: TicketImpressionPayload): Promise<{ imprime: boolean }> {
  const reponse = await appelerServeur(`${BASE}/impression/ticket`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<{ imprime: boolean }>(reponse);
}

// 2.6 : sauvegardes automatiques et export manuel des données
export interface Sauvegarde {
  nomFichier: string;
  dateCreation: string;
  tailleOctets: number;
}

export async function chargerSauvegardes(token: string): Promise<Sauvegarde[]> {
  const reponse = await appelerServeur(`${BASE}/sauvegarde`, { headers: headersAuth(token) });
  return lireJson<Sauvegarde[]>(reponse);
}

// « Exporter mes données » (2.6) : déclenche une sauvegarde à la demande et
// renvoie le fichier à télécharger (nom de fichier lu depuis Content-Disposition).
export async function exporterDonneesRequete(token: string): Promise<{ blob: Blob; nomFichier: string }> {
  const reponse = await appelerServeur(`${BASE}/sauvegarde/export`, { method: "POST", headers: headersAuth(token) });
  if (!reponse.ok) {
    const corps = await reponse.json().catch(() => null);
    const message = corps?.erreur ?? "Erreur inattendue";
    if (reponse.status === 401) throw new ErreurAuthentification(message);
    throw new Error(message);
  }
  const entete = reponse.headers.get("content-disposition") ?? "";
  const nomFichier = /filename=([^;]+)/.exec(entete)?.[1]?.trim() ?? "sauvegarde.db";
  return { blob: await reponse.blob(), nomFichier };
}

// 5.9 : comptes partagés streaming (Netflix, Prime Vidéo, IPTV…)
export async function chargerComptesPartages(token: string, siteId: number): Promise<ComptePartage[]> {
  const reponse = await appelerServeur(`${BASE}/comptes-partages?siteId=${siteId}`, { headers: headersAuth(token) });
  return lireJson<ComptePartage[]>(reponse);
}

export interface CreerComptePartagePayload {
  siteId: number;
  idFamille: number;
  libelle: string;
  identifiant?: string;
  motDePasse?: string;
  nombreEcransMax: number;
}

export async function creerComptePartageRequete(token: string, payload: CreerComptePartagePayload): Promise<ComptePartage> {
  const reponse = await appelerServeur(`${BASE}/comptes-partages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<ComptePartage>(reponse);
}

export interface ModifierComptePartagePayload {
  libelle?: string;
  identifiant?: string;
  motDePasse?: string;
  nombreEcransMax?: number;
  actif?: boolean;
}

export async function modifierComptePartageRequete(token: string, idComptePartage: number, payload: ModifierComptePartagePayload): Promise<ComptePartage> {
  const reponse = await appelerServeur(`${BASE}/comptes-partages/${idComptePartage}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<ComptePartage>(reponse);
}

export async function chargerFicheComptePartage(token: string, idComptePartage: number): Promise<FicheComptePartage> {
  const reponse = await appelerServeur(`${BASE}/comptes-partages/${idComptePartage}/fiche`, { headers: headersAuth(token) });
  return lireJson<FicheComptePartage>(reponse);
}

// 13.1 : clôture de caisse quotidienne — fond d'ouverture, comptage de
// fermeture, écart théorique/réel par mode de paiement
export type ModePaiementCloture = "CASH" | "CHEQUE" | "VIREMENT" | "MOBILE_MONEY";

export interface ClotureCaisse {
  idCloture: number;
  siteId: number;
  fondOuverture: number;
  ouvertPar: number;
  dateOuverture: string;
  statut: "OUVERTE" | "FERMEE";
  fermePar: number | null;
  dateFermeture: string | null;
  ecartTotal: number | null;
  // renseignés par l'historique des sessions (qui a ouvert, qui a fermé)
  ouvertParNom?: string | null;
  fermeParNom?: string | null;
}

export interface ComptageCloture {
  idComptage: number;
  idCloture: number;
  mode: ModePaiementCloture;
  montantTheorique: number;
  montantCompte: number;
  ecart: number;
}

export async function chargerClotureOuverte(token: string, siteId: number): Promise<ClotureCaisse | null> {
  const reponse = await appelerServeur(`${BASE}/cloture-caisse/ouverte?siteId=${siteId}`, { headers: headersAuth(token) });
  return lireJson<ClotureCaisse | null>(reponse);
}

export async function chargerClotures(token: string, siteId: number): Promise<ClotureCaisse[]> {
  const reponse = await appelerServeur(`${BASE}/cloture-caisse?siteId=${siteId}`, { headers: headersAuth(token) });
  return lireJson<ClotureCaisse[]>(reponse);
}

export async function chargerComptagesCloture(token: string, idCloture: number): Promise<ComptageCloture[]> {
  const reponse = await appelerServeur(`${BASE}/cloture-caisse/${idCloture}/comptages`, { headers: headersAuth(token) });
  return lireJson<ComptageCloture[]>(reponse);
}

export async function ouvrirCaisseRequete(token: string, payload: { siteId: number; userId: number; fondOuverture: number }): Promise<ClotureCaisse> {
  const reponse = await appelerServeur(`${BASE}/cloture-caisse/ouvrir`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<ClotureCaisse>(reponse);
}

export interface FermerCaisseResultat {
  cloture: ClotureCaisse;
  comptages: { mode: ModePaiementCloture; montantTheorique: number; montantCompte: number; ecart: number }[];
}

export async function fermerCaisseRequete(
  token: string,
  idCloture: number,
  payload: { userId: number; comptages: { mode: ModePaiementCloture; montantCompte: number }[] }
): Promise<FermerCaisseResultat> {
  const reponse = await appelerServeur(`${BASE}/cloture-caisse/${idCloture}/fermer`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<FermerCaisseResultat>(reponse);
}

// démo publique : l'écran de connexion demande, avant toute session, si la boutique est une démo et quels comptes partagés proposer
export interface CompteDemo {
  role: string;
  libelle: string;
  identifiant: string;
  motDePasse: string;
}

export interface EtatDemo {
  actif: boolean;
  comptes?: CompteDemo[];
}

export async function chargerEtatDemo(): Promise<EtatDemo> {
  const reponse = await appelerServeur(`${BASE}/demo`);
  return lireJson<EtatDemo>(reponse);
}

// 13.1 : fiche de vérification publique d'une facture (QR code) — aucune
// authentification, appelée depuis VerificationFacturePage
export async function chargerVerificationFacture(idFacture: number, jeton: string): Promise<VerificationFacture> {
  const reponse = await appelerServeur(`${BASE}/verification/factures/${idFacture}/${jeton}`);
  return lireJson<VerificationFacture>(reponse);
}

// promotion sur le matériel d'un kit : un prix réduit pour une formule, entre deux jours compris
export interface PromoKit {
  idKit: number;
  idFormule: number;
  prixMateriel: number;
  dateDebut: string;
  dateFin: string;
}

export async function chargerPromosKit(token: string, idKit: number): Promise<PromoKit[]> {
  const reponse = await appelerServeur(`${BASE}/catalogue/kits/${idKit}/promos`, { headers: headersAuth(token) });
  return lireJson<PromoKit[]>(reponse);
}

export async function definirPromoKitRequete(token: string, payload: PromoKit): Promise<PromoKit> {
  const reponse = await appelerServeur(`${BASE}/catalogue/kits/promos`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headersAuth(token) },
    body: JSON.stringify(payload),
  });
  return lireJson<PromoKit>(reponse);
}

export async function supprimerPromoKitRequete(token: string, idKit: number, idFormule: number): Promise<void> {
  const reponse = await appelerServeur(`${BASE}/catalogue/kits/${idKit}/promos/${idFormule}`, { method: "DELETE", headers: headersAuth(token) });
  if (!reponse.ok) await lireJson<never>(reponse);
}
