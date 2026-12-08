import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { delaiEcheance, lienWhatsApp, messageAbonnementExpire, messageRelanceEcheance, peutAccederVue, peutSuivreEcheances, type RoleUtilisateur, jourDouala, lireDateServeur } from "@mboapilot/shared";
import { AlertTriangle, History, PackageX, RotateCw, TrendingDown, Users } from "lucide-react";
import {
  chargerAbonnementsExpires,
  chargerAlertesEcheance,
  chargerAlertesStock,
  chargerCommissionsCanalplusEnCours,
  chargerEncaissementsJour,
  chargerEvolutionCA,
  chargerFamilles,
  chargerIndicateursJour,
  chargerInfosEntreprise,
  chargerMargeParArticle,
  chargerProduitsRotationLente,
  chargerResumesApporteurs,
  chargerValorisationStock,
  chargerVentesEnAttente,
  chargerVentilationCA,
  chargerVirementsARapprocher,
  enregistrerRelanceWhatsAppRequete,
  ErreurAuthentification,
  type MargeArticle,
  type ProduitRotationLente,
  type ResumeApporteur,
  type VenteEnAttente,
  type VentilationCAFamille,
  type VirementARapprocher,
} from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { AppHeader, type Vue } from "@/components/layout/AppHeader";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { EvolutionCaChart } from "./EvolutionCaChart";
import { AnnulerVenteEnAttenteDialog, LIBELLE_ANNULATION } from "./AnnulerVenteEnAttenteDialog";
import { ConfirmerRapprochementDialog } from "@/components/clients/ConfirmerRapprochementDialog";
import { ExportComptableCard } from "./ExportComptableCard";
import { CorrectionsVentes } from "./CorrectionsVentes";
import { BoutonRelanceWhatsApp } from "@/components/relance/BoutonRelanceWhatsApp";
import type {
  AbonnementExpire,
  AlerteEcheance,
  CommissionCanalplusEnCours,
  Famille,
  Formule,
  IndicateursJour,
  ModePaiement,
  PointEvolutionCA,
  Produit,
  VentilationPaiement,
} from "@/lib/types";
import { cn } from "@/lib/utils";

interface Props {
  onNaviguer: (vue: Vue) => void;
  onReabonnerDepuisAlerte: (alerte: AlerteEcheance) => void;
  onReabonnerDepuisExpire: (abonnement: AbonnementExpire) => void;
  // 9.3 : "Liste des alertes de stock, avec accès direct à la commande
  // fournisseur ou au transfert inter-site"
  onGererStockDepuisAlerte: (produit: Produit, action: "achat" | "transfert") => void;
}

// 4.4, 8.8 : le rang (1 = le plus urgent) pilote la couleur, indépendamment
// des jours effectivement configurés pour chaque jalon (paramétrable en
// Administration > Paramètres)
const STYLE_JALON: Record<1 | 2 | 3, string> = {
  1: "bg-alert-j1-bg text-alert-j1-fg",
  2: "bg-alert-j3-bg text-alert-j3-fg",
  3: "bg-alert-j7-bg text-alert-j7-fg",
};

// le palier (J-7, J-3, J-1) classe l'urgence ; le délai affiché est le délai réel, celui que le gérant répète au client au téléphone
function libelleEcheance(joursRestants: number): string {
  return `Échéance ${delaiEcheance(joursRestants)}`;
}

const LIBELLE_MODE_PAIEMENT: Record<ModePaiement, string> = {
  CASH: "Comptant",
  CHEQUE: "Chèque",
  VIREMENT: "Virement",
  MOBILE_MONEY: "Mobile Money",
};

const formateurFcfa = new Intl.NumberFormat("fr-FR");
const formateurDateCourte = new Intl.DateTimeFormat("fr-FR", { dateStyle: "short" });
const formateurDateHeure = new Intl.DateTimeFormat("fr-FR", { dateStyle: "short", timeStyle: "short" });

// « 2026-09-23 » devient « 23/09/2026 » : le message est lu par le client
const dateFrancaise = (dateIso: string) => dateIso.split("-").reverse().join("/");

// 9.3 : tableau de bord — liste priorisée des abonnements à échéance, triée
// par urgence (J-1 en premier), avec accès direct au réabonnement en un clic.
// Section de pilotage (8.6) réservée à Administrateur/Gérant/Comptable :
// KPI du jour, courbe de CA, encaissements, commissions CANAL+ en cours.
export function DashboardPage({ onNaviguer, onReabonnerDepuisAlerte, onReabonnerDepuisExpire, onGererStockDepuisAlerte }: Props) {
  const { session, deconnecter } = useAuth();
  const token = session!.token;
  const siteId = session!.utilisateur.siteId;
  const peutPiloter = ["ADMINISTRATEUR", "GERANT", "COMPTABLE"].includes(session!.utilisateur.role);
  // 5.2 : mouvements correctifs de stock (achat, transfert) réservés à
  // l'encadrement, comme sur la page Catalogue elle-même (gestionStock)
  const peutGererStock = ["ADMINISTRATEUR", "GERANT"].includes(session!.utilisateur.role);
  // 6.4, 9.1 : annuler une vente jamais encaissée est réservé à l'encadrement, comme l'annulation d'un paiement
  const peutAnnulerVentes = peutGererStock;
  // « Réabonner » ouvre la Caisse : proposé seulement aux rôles qui y ont accès (2.5.1)
  const peutVendre = peutAccederVue(session!.utilisateur.role as RoleUtilisateur, "caisse");
  // le Technicien SAV n'a pas la lecture financière : ni demandées ni affichées, elles restaient sur « Chargement… » après un refus
  const peutVoirEcheances = peutSuivreEcheances(session!.utilisateur.role as RoleUtilisateur);

  const [alertes, setAlertes] = useState<AlerteEcheance[] | null>(null);
  // 4.4, 8.8 : liste dédiée « Abonnements expirés », filtrable par famille
  const [abonnementsExpires, setAbonnementsExpires] = useState<AbonnementExpire[]>([]);
  const [familles, setFamilles] = useState<Famille[]>([]);
  // nom de la boutique : en tête des messages de relance
  const [nomBoutique, setNomBoutique] = useState("");
  useEffect(() => {
    chargerInfosEntreprise(token)
      .then((infos) => setNomBoutique(infos.entreprise.nom))
      .catch(() => setNomBoutique(""));
  }, [token]);
  // « CANAL+ EVASION » : l'opérateur et la formule, tels que le client les connaît
  const libelleAbonnement = (formule: Formule) => [familles.find((f) => f.idFamille === formule.idFamille)?.libelle, formule.libelle].filter(Boolean).join(" ");
  // relances ouvertes depuis cet écran : la ligne affiche « Relancé le… » tout de suite, sans attendre le prochain chargement
  const [relancesNotees, setRelancesNotees] = useState<Record<number, string>>({});
  // le clic ouvre WhatsApp (lien normal) ; la trace dans la fiche du client part en parallèle, et un échec de trace ne gêne jamais la relance
  function noterRelance(idAbonne: number, numeroAbonnement: number, evenement: "ALERTE_ECHEANCE" | "ABONNEMENT_EXPIRE", message: string) {
    enregistrerRelanceWhatsAppRequete(token, idAbonne, { evenement, message, numeroAbonnement })
      .then((relance) => setRelancesNotees((courant) => ({ ...courant, [numeroAbonnement]: relance.dateEnvoi })))
      .catch(() => toast.warning("La relance s'ouvre dans WhatsApp, mais elle n'a pas pu être notée dans la fiche du client."));
  }
  function boutonRelanceEcheance(alerte: AlerteEcheance) {
    const message = messageRelanceEcheance({
      entreprise: nomBoutique,
      libelleAbonnement: libelleAbonnement(alerte.formule),
      numeroAbonnement: alerte.numeroAbonnement,
      dateFin: dateFrancaise(alerte.dateFin),
      joursRestants: alerte.joursRestants,
      rang: alerte.rang,
    });
    return (
      <BoutonRelanceWhatsApp
        nomClient={`${alerte.abonne.prenom} ${alerte.abonne.nom}`}
        lien={lienWhatsApp(alerte.abonne.telephone, message)}
        onOuvert={() => noterRelance(alerte.abonne.idAbonne, alerte.numeroAbonnement, "ALERTE_ECHEANCE", message)}
      />
    );
  }
  function boutonRelanceExpire(a: AbonnementExpire) {
    const message = messageAbonnementExpire({
      entreprise: nomBoutique,
      libelleAbonnement: libelleAbonnement(a.formule),
      numeroAbonnement: a.numeroAbonnement,
      dateFin: dateFrancaise(a.dateFin),
    });
    return (
      <BoutonRelanceWhatsApp
        nomClient={`${a.abonne.prenom} ${a.abonne.nom}`}
        lien={lienWhatsApp(a.abonne.telephone, message)}
        onOuvert={() => noterRelance(a.abonne.idAbonne, a.numeroAbonnement, "ABONNEMENT_EXPIRE", message)}
      />
    );
  }
  const derniereRelance = (numeroAbonnement: number, dateServeur: string | null) => {
    const date = relancesNotees[numeroAbonnement] ?? dateServeur;
    return date ? formateurDateHeure.format(lireDateServeur(date)) : null;
  };
  const [idFamilleFiltre, setIdFamilleFiltre] = useState<number | null>(null);
  const [alertesStock, setAlertesStock] = useState<Produit[]>([]);
  // « aucune alerte » ne s'affiche qu'une fois la liste réellement lue
  const [stockLu, setStockLu] = useState(false);
  // 8.6, 9.3 : "État des stocks — produits à rotation lente"
  const [rotationLente, setRotationLente] = useState<ProduitRotationLente[]>([]);
  const [indicateurs, setIndicateurs] = useState<IndicateursJour | null>(null);
  const [evolutionCA, setEvolutionCA] = useState<PointEvolutionCA[]>([]);
  // 8.6 : "Chiffre d'affaires — par famille d'activité"
  const [ventilationCA, setVentilationCA] = useState<VentilationCAFamille[]>([]);
  // 6.1, 8.6 : "Marge / rentabilité — consolidée... par famille et par article"
  const [margeParArticle, setMargeParArticle] = useState<MargeArticle[]>([]);
  const [periodeCA, setPeriodeCA] = useState<7 | 30>(7);
  // 9.3 : courbe d'évolution du CA, "filtrable... par famille d'activité"
  const [familleCAFiltre, setFamilleCAFiltre] = useState<string | null>(null);
  const [encaissements, setEncaissements] = useState<VentilationPaiement[]>([]);
  const [valorisationStock, setValorisationStock] = useState<number | null>(null);
  const [commissionsCanalplus, setCommissionsCanalplus] = useState<CommissionCanalplusEnCours[]>([]);
  // 8.6, 6.3 : "Suivi des apporteurs d'affaires"
  const [resumesApporteurs, setResumesApporteurs] = useState<ResumeApporteur[]>([]);
  // 6.4 : ventes de produits jamais encaissées (paiement Mobile Money abandonné), stock déjà sorti
  const [ventesEnAttente, setVentesEnAttente] = useState<VenteEnAttente[]>([]);
  const [venteAAnnuler, setVenteAAnnuler] = useState<VenteEnAttente | null>(null);
  // 6.5 : virements encaissés, à retrouver sur le relevé bancaire (rapprochement différé)
  const [virementsARapprocher, setVirementsARapprocher] = useState<{ total: number; virements: VirementARapprocher[] }>({ total: 0, virements: [] });
  const [virementARapprocher, setVirementARapprocher] = useState<VirementARapprocher | null>(null);

  function gererErreur(erreur: unknown, messageParDefaut: string) {
    if (erreur instanceof ErreurAuthentification) {
      toast.error("Session expirée — veuillez vous reconnecter.");
      deconnecter();
      return;
    }
    toast.error(erreur instanceof Error ? erreur.message : messageParDefaut);
  }

  function charger() {
    const aujourdHui = jourDouala();

    if (peutVoirEcheances) {
      // 8.6 : filtrable par famille, comme la liste des abonnements expirés ci-dessous
      chargerAlertesEcheance(token, siteId, idFamilleFiltre ?? undefined)
        .then(setAlertes)
        .catch((e) => gererErreur(e, "Impossible de charger les alertes."));
      // 4.4, 8.8 : liste dédiée « Abonnements expirés », filtrable par famille
      chargerAbonnementsExpires(token, siteId, idFamilleFiltre ?? undefined)
        .then(setAbonnementsExpires)
        .catch(() => setAbonnementsExpires([]));
    }
    // 8.6, 9.3 : état des stocks — alertes de rupture
    chargerAlertesStock(token, siteId)
      .then((produits) => {
        setAlertesStock(produits);
        setStockLu(true);
      })
      .catch((e) => {
        setAlertesStock([]);
        setStockLu(false);
        // sans les échéances, c'est le contenu principal de l'écran : son échec est dit, et une session expirée ramène à la connexion
        if (!peutVoirEcheances) gererErreur(e, "Impossible de charger les alertes de stock.");
      });
    // 8.6, 9.3 : état des stocks — produits à rotation lente
    chargerProduitsRotationLente(token, siteId)
      .then(setRotationLente)
      .catch(() => setRotationLente([]));

    if (!peutPiloter) return;

    chargerIndicateursJour(token, siteId, aujourdHui)
      .then(setIndicateurs)
      .catch(() => setIndicateurs(null));
    chargerEvolutionCA(token, siteId, aujourdHui, periodeCA, familleCAFiltre ?? undefined)
      .then(setEvolutionCA)
      .catch(() => setEvolutionCA([]));
    // 8.6 : "Chiffre d'affaires — par famille d'activité"
    chargerVentilationCA(token, siteId, aujourdHui)
      .then(setVentilationCA)
      .catch(() => setVentilationCA([]));
    // 6.1, 8.6 : "Marge / rentabilité — consolidée... par famille et par article"
    chargerMargeParArticle(token, siteId, aujourdHui)
      .then(setMargeParArticle)
      .catch(() => setMargeParArticle([]));
    chargerValorisationStock(token, siteId)
      .then(setValorisationStock)
      .catch(() => setValorisationStock(null));
    chargerEncaissementsJour(token, siteId, aujourdHui)
      .then(setEncaissements)
      .catch(() => setEncaissements([]));
    chargerCommissionsCanalplusEnCours(token, siteId)
      .then(setCommissionsCanalplus)
      .catch(() => setCommissionsCanalplus([]));
    // 6.5 : mêmes rôles que la confirmation du rapprochement (Administrateur, Gérant, Comptable)
    chargerVirementsARapprocher(token)
      .then(setVirementsARapprocher)
      .catch(() => setVirementsARapprocher({ total: 0, virements: [] }));
    // 8.6, 6.3 : "Suivi des apporteurs d'affaires"
    chargerResumesApporteurs(token)
      .then(setResumesApporteurs)
      .catch(() => setResumesApporteurs([]));
    if (!peutAnnulerVentes) return;
    chargerVentesEnAttente(token)
      .then(setVentesEnAttente)
      .catch(() => setVentesEnAttente([]));
  }

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(charger, [token, siteId, periodeCA, idFamilleFiltre, familleCAFiltre]);

  useEffect(() => {
    chargerFamilles(token)
      .then(setFamilles)
      .catch(() => setFamilles([]));
  }, [token]);

  const alertesTriees = useMemo(() => [...(alertes ?? [])].sort((a, b) => a.rang - b.rang), [alertes]);

  const totalEncaisseJour = encaissements.reduce((total, v) => total + v.total, 0);

  return (
    <div className="flex h-dvh flex-col bg-background">
      <AppHeader vueActive="dashboard" onNaviguer={onNaviguer} />

      <main className="flex-1 overflow-y-auto p-6">
        <div className="mx-auto max-w-3xl">
          <div className="mb-4 flex items-center justify-between">
            <h1 className="font-heading text-xl font-semibold text-foreground">Tableau de bord</h1>
            <Button variant="outline" size="sm" className="cursor-pointer gap-2" onClick={charger}>
              <RotateCw className="size-4" />
              Actualiser
            </Button>
          </div>

          {peutPiloter && indicateurs && (
            <div className="mb-8 grid grid-cols-2 gap-3 sm:grid-cols-4">
              <Card className="gap-1 p-4">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">CA du jour</p>
                <p className="text-xl font-semibold tabular-nums text-primary-texte">{formateurFcfa.format(indicateurs.chiffreAffairesJour)}</p>
              </Card>
              <Card className="gap-1 p-4">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Marge estimée</p>
                <p className="text-xl font-semibold tabular-nums text-card-foreground">{formateurFcfa.format(indicateurs.margeEstimeeJour)}</p>
              </Card>
              <Card className="gap-1 p-4">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Échéances à traiter</p>
                <p className="text-xl font-semibold tabular-nums text-card-foreground">{indicateurs.nombreEcheances7j}</p>
              </Card>
              <Card className="gap-1 p-4">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Alertes de stock</p>
                <p className="text-xl font-semibold tabular-nums text-card-foreground">{indicateurs.nombreAlertesStock}</p>
              </Card>
            </div>
          )}

          {peutPiloter && evolutionCA.length > 0 && (
            <div className="mb-8">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-heading text-lg font-semibold text-foreground">Évolution du chiffre d'affaires</h2>
                <div className="flex flex-wrap items-center gap-2">
                  {/* 9.3 : "filtrable... par famille d'activité" */}
                  {ventilationCA.length > 0 && (
                    <Select value={familleCAFiltre ?? "toutes"} onValueChange={(v) => setFamilleCAFiltre(v === "toutes" ? null : v)}>
                      <SelectTrigger className="h-8 w-40 text-xs" aria-label="Filtrer par famille d'activité">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="toutes">Toutes les familles</SelectItem>
                        {ventilationCA.map((v) => (
                          <SelectItem key={v.libelle} value={v.libelle}>
                            {v.libelle}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                  <div className="flex gap-1">
                    <Button variant={periodeCA === 7 ? "default" : "outline"} size="sm" className="cursor-pointer" onClick={() => setPeriodeCA(7)}>
                      7 jours
                    </Button>
                    <Button variant={periodeCA === 30 ? "default" : "outline"} size="sm" className="cursor-pointer" onClick={() => setPeriodeCA(30)}>
                      30 jours
                    </Button>
                  </div>
                </div>
              </div>
              <Card className="p-4">
                <EvolutionCaChart points={evolutionCA} />
              </Card>
            </div>
          )}

          {peutPiloter && ventilationCA.length > 0 && (
            <div className="mb-8">
              <h2 className="mb-3 font-heading text-lg font-semibold text-foreground">Chiffre d'affaires par famille d'activité</h2>
              <Card className="gap-2 p-4">
                {ventilationCA.map((v) => (
                  <div key={v.libelle} className="flex items-center justify-between text-sm">
                    <span className="text-muted-foreground">{v.libelle}</span>
                    <span className="tabular-nums font-medium text-card-foreground">{formateurFcfa.format(v.montant)} FCFA</span>
                  </div>
                ))}
              </Card>
            </div>
          )}

          {/* 6.1, 8.6 : "Marge / rentabilité — consolidée... par famille et par
              article" — seuls les produits portent une marge dans le modèle
              actuel (9.3), les abonnements/kits n'y figurent donc pas */}
          {peutPiloter && margeParArticle.length > 0 && (
            <div className="mb-8">
              <h2 className="mb-3 font-heading text-lg font-semibold text-foreground">Marge par article</h2>
              <Card className="gap-2 p-4">
                {margeParArticle.map((m) => (
                  <div key={m.idProduit} className="flex items-center justify-between text-sm">
                    <span className="text-muted-foreground">
                      {m.libelle} <span className="tabular-nums">× {m.quantiteVendue}</span>
                    </span>
                    <span className="tabular-nums font-medium text-card-foreground">{formateurFcfa.format(m.margeEstimee)} FCFA</span>
                  </div>
                ))}
              </Card>
            </div>
          )}

          {peutPiloter && (
            <div className="mb-8 grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Card className="gap-2 p-4">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Encaissements du jour</p>
                {totalEncaisseJour === 0 && <p className="text-sm text-muted-foreground">Aucun encaissement aujourd'hui.</p>}
                {encaissements
                  .filter((v) => v.total > 0)
                  .map((v) => (
                    <div key={v.mode} className="flex items-center justify-between text-sm">
                      <span className="text-muted-foreground">{LIBELLE_MODE_PAIEMENT[v.mode]}</span>
                      <span className="tabular-nums font-medium text-card-foreground">{formateurFcfa.format(v.total)} FCFA</span>
                    </div>
                  ))}
                {totalEncaisseJour > 0 && (
                  <div className="mt-1 flex items-center justify-between border-t border-border pt-2 text-sm font-semibold">
                    <span>Total</span>
                    <span className="tabular-nums text-primary-texte">{formateurFcfa.format(totalEncaisseJour)} FCFA</span>
                  </div>
                )}
              </Card>

              <Card className="gap-2 p-4">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">État des stocks</p>
                <div className="flex items-center justify-between text-sm">
                  <span className="text-muted-foreground">Valorisation (coût de revient)</span>
                  <span className="tabular-nums font-medium text-card-foreground">
                    {valorisationStock !== null ? `${formateurFcfa.format(valorisationStock)} FCFA` : "—"}
                  </span>
                </div>
                <div className="flex items-center justify-between text-sm">
                  <span className="text-muted-foreground">Produits en rupture</span>
                  <span className="tabular-nums font-medium text-card-foreground">{alertesStock.length}</span>
                </div>
              </Card>
            </div>
          )}

          {peutAnnulerVentes && ventesEnAttente.length > 0 && (
            <div className="mb-8">
              <h2 className="font-heading text-lg font-semibold text-foreground">Ventes sans encaissement</h2>
              <p className="mb-3 text-sm text-muted-foreground">
                Ces opérations n'ont rien d'encaissé (paiement Mobile Money abandonné, ou encaissement annulé) mais ont déjà servi le client : stock sorti, abonnement ouvert, prolongé ou modifié. Encaissez-les depuis la fiche du client, ou annulez-les pour tout remettre en ordre.
              </p>
              <ul className="space-y-2">
                {ventesEnAttente.map((v) => (
                  <li key={v.idFacture}>
                    <Card className="flex-row flex-wrap items-center justify-between gap-3 p-3">
                      <div>
                        <p className="font-medium text-card-foreground">
                          Facture n° {v.idFacture} · {formateurFcfa.format(v.montantTotal)} FCFA · {v.client ?? "sans client"}{v.numeroAbonnement !== null && ` · abonnement n° ${v.numeroAbonnement}`}
                        </p>
                        <p className="text-sm text-muted-foreground">
                          {formateurDateCourte.format(lireDateServeur(v.dateCreation))} · {v.lignes.map((l) => `${l.quantite} × ${l.libelle}`).join(", ")}
                        </p>
                      </div>
                      {v.paiementEnCours ? (
                        <span className="text-sm text-muted-foreground">Paiement en cours…</span>
                      ) : v.blocage ? (
                        <span className="max-w-48 text-right text-xs text-muted-foreground">{v.blocage}</span>
                      ) : (
                        <Button variant="outline" size="sm" className="cursor-pointer" onClick={() => setVenteAAnnuler(v)}>
                          {LIBELLE_ANNULATION[v.type].bouton}
                        </Button>
                      )}
                    </Card>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {peutAnnulerVentes && <CorrectionsVentes onModification={charger} />}

          {peutPiloter && virementsARapprocher.total > 0 && (
            <div className="mb-8">
              <h2 className="font-heading text-lg font-semibold text-foreground">Virements à rapprocher ({virementsARapprocher.total})</h2>
              <p className="mb-3 text-sm text-muted-foreground">
                Encaissés par virement, pas encore retrouvés sur le relevé bancaire. Confirmez chacun une fois le versement vu sur le relevé.
              </p>
              <ul className="space-y-2">
                {virementsARapprocher.virements.map((v) => (
                  <li key={v.idPaiement}>
                    <Card className="flex-row flex-wrap items-center justify-between gap-3 p-3">
                      <div>
                        <p className="font-medium text-card-foreground">
                          {formateurFcfa.format(v.montant)} FCFA · {[v.banque, v.referenceVirement && `réf. ${v.referenceVirement}`].filter(Boolean).join(" · ") || "banque et référence non saisies"}
                        </p>
                        <p className="text-sm text-muted-foreground">
                          {formateurDateCourte.format(lireDateServeur(v.datePaiement))} · facture n° {v.idFacture} · {v.abonneNom !== null ? `${v.abonnePrenom} ${v.abonneNom}` : "sans client"}
                          {v.auteurNom !== null && ` · encaissé par ${v.auteurPrenom} ${v.auteurNom}`}
                        </p>
                      </div>
                      <Button variant="outline" size="sm" className="cursor-pointer" onClick={() => setVirementARapprocher(v)}>
                        Confirmer le rapprochement
                      </Button>
                    </Card>
                  </li>
                ))}
              </ul>
              {virementsARapprocher.total > virementsARapprocher.virements.length && (
                <p className="mt-2 text-sm text-muted-foreground">
                  Les {virementsARapprocher.virements.length} plus anciens sont affichés ; les autres apparaîtront au fur et à mesure des confirmations.
                </p>
              )}
            </div>
          )}

          {peutPiloter && commissionsCanalplus.length > 0 && (
            <div className="mb-8">
              <h2 className="mb-3 font-heading text-lg font-semibold text-foreground">Commissions CANAL+ en cours</h2>
              <ul className="space-y-2">
                {commissionsCanalplus.map((c) => (
                  <li key={c.commission.idSuivi}>
                    <Card className="flex-row flex-wrap items-center justify-between gap-3 p-3">
                      <div>
                        <p className="font-medium text-card-foreground">
                          {c.abonne.prenom} {c.abonne.nom}
                        </p>
                        <p className="text-sm text-muted-foreground">
                          Abonnement n° {c.commission.numeroAbonnement} · fin probatoire {formateurDateCourte.format(lireDateServeur(c.commission.dateFinProbatoire))}
                        </p>
                      </div>
                      <span className="tabular-nums font-medium text-primary-texte">{formateurFcfa.format(c.commission.montantCommission)} FCFA</span>
                    </Card>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {peutPiloter && resumesApporteurs.length > 0 && (
            <div className="mb-8">
              <h2 className="mb-3 font-heading text-lg font-semibold text-foreground">Suivi des apporteurs d'affaires</h2>
              <ul className="space-y-2">
                {resumesApporteurs.map((r) => (
                  <li key={r.idApporteur}>
                    <Card className="flex-row flex-wrap items-center justify-between gap-3 p-3">
                      <div className="flex items-center gap-3">
                        <span className="flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-xs font-semibold text-muted-foreground">
                          <Users className="size-3.5" aria-hidden="true" />
                          {r.nom}
                        </span>
                        {r.soldeCommissionDu > 0 && (
                          <span className="text-sm text-muted-foreground">
                            Solde dû : {formateurFcfa.format(r.soldeCommissionDu)} FCFA
                          </span>
                        )}
                      </div>
                      <span className="tabular-nums font-medium text-primary-texte">{formateurFcfa.format(r.chiffreAffaires)} FCFA CA</span>
                    </Card>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {peutPiloter && <ExportComptableCard />}

          {peutVoirEcheances && (
            <>
              <div className="mb-4 flex items-center justify-between gap-2">
                <h2 className="font-heading text-lg font-semibold text-foreground">Abonnements à échéance</h2>
                {/* 8.6 : filtre par famille, partagé avec la liste « Abonnements expirés » ci-dessous */}
                <Select
                  value={idFamilleFiltre !== null ? String(idFamilleFiltre) : "toutes"}
                  onValueChange={(v) => setIdFamilleFiltre(v === "toutes" ? null : Number(v))}
                >
                  <SelectTrigger className="h-8 w-40 text-xs" aria-label="Filtrer par famille">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="toutes">Toutes les familles</SelectItem>
                    {familles.map((f) => (
                      <SelectItem key={f.idFamille} value={String(f.idFamille)}>
                        {f.libelle}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {alertes === null && <p className="text-sm text-muted-foreground">Chargement…</p>}

              {alertes !== null && alertesTriees.length === 0 && (
                <Card className="items-center gap-2 p-8 text-center">
                  <p className="font-medium text-card-foreground">Aucune échéance à traiter.</p>
                  <p className="text-sm text-muted-foreground">Les abonnements proches de l'échéance apparaîtront ici automatiquement.</p>
                </Card>
              )}

              <ul className="space-y-2">
                {alertesTriees.map((alerte) => (
                  <li key={alerte.numeroAbonnement}>
                    <Card className="flex-col items-stretch gap-3 p-4 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                      <div className="flex min-w-0 flex-wrap items-center gap-3">
                        <span
                          className={cn(
                            "flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold",
                            STYLE_JALON[alerte.rang]
                          )}
                        >
                          <AlertTriangle className="size-3.5" aria-hidden="true" />
                          J-{alerte.jalon}
                        </span>
                        <div>
                          <p className="font-medium text-card-foreground">
                            {alerte.abonne.prenom} {alerte.abonne.nom}
                          </p>
                          <p className="text-sm text-muted-foreground">
                            {libelleEcheance(alerte.joursRestants)} · {alerte.formule.libelle} · {alerte.abonne.telephone}
                          </p>
                          {derniereRelance(alerte.numeroAbonnement, alerte.derniereRelanceWhatsApp) && (
                            <p className="text-xs text-muted-foreground">Relancé sur WhatsApp le {derniereRelance(alerte.numeroAbonnement, alerte.derniereRelanceWhatsApp)}</p>
                          )}
                        </div>
                      </div>
                      <div className="flex shrink-0 flex-wrap items-center gap-2">
                        {boutonRelanceEcheance(alerte)}
                        {peutVendre && (
                          <Button className="shrink-0 cursor-pointer" onClick={() => onReabonnerDepuisAlerte(alerte)}>
                            Réabonner
                          </Button>
                        )}
                      </div>
                    </Card>
                  </li>
                ))}
              </ul>

              <div className="mt-8">
                <h2 className="mb-4 font-heading text-lg font-semibold text-foreground">Abonnements expirés</h2>

                {abonnementsExpires.length === 0 && (
                  <Card className="items-center gap-2 p-8 text-center">
                    <p className="font-medium text-card-foreground">Aucun abonnement expiré à reconquérir.</p>
                  </Card>
                )}

                <ul className="space-y-2">
                  {abonnementsExpires.map((a) => (
                    <li key={a.numeroAbonnement}>
                      <Card className="flex-col items-stretch gap-3 p-4 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                        <div className="flex min-w-0 flex-wrap items-center gap-3">
                          <span className="flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-xs font-semibold text-muted-foreground">
                            <History className="size-3.5" aria-hidden="true" />
                            Expiré depuis {a.joursDepuisExpiration} j
                          </span>
                          <div>
                            <p className="font-medium text-card-foreground">
                              {a.abonne.prenom} {a.abonne.nom}
                            </p>
                            <p className="text-sm text-muted-foreground">
                              {a.formule.libelle} · {a.abonne.telephone}
                            </p>
                            {derniereRelance(a.numeroAbonnement, a.derniereRelanceWhatsApp) && (
                              <p className="text-xs text-muted-foreground">Relancé sur WhatsApp le {derniereRelance(a.numeroAbonnement, a.derniereRelanceWhatsApp)}</p>
                            )}
                          </div>
                        </div>
                        <div className="flex shrink-0 flex-wrap items-center gap-2">
                          {boutonRelanceExpire(a)}
                          {peutVendre && (
                            <Button className="shrink-0 cursor-pointer" onClick={() => onReabonnerDepuisExpire(a)}>
                              Réabonner
                            </Button>
                          )}
                        </div>
                      </Card>
                    </li>
                  ))}
                </ul>
              </div>
            </>
          )}

          {!peutVoirEcheances && stockLu && alertesStock.length === 0 && rotationLente.length === 0 && (
            <Card className="items-center gap-2 p-8 text-center">
              <p className="font-medium text-card-foreground">Aucune alerte de stock pour le moment.</p>
              <p className="text-sm text-muted-foreground">Les dossiers de réparation sont dans l'onglet SAV.</p>
            </Card>
          )}

          {alertesStock.length > 0 && (
            <div className="mt-8">
              <h2 className="mb-4 font-heading text-xl font-semibold text-foreground">Alertes de rupture de stock</h2>
              <ul className="space-y-2">
                {alertesStock.map((p) => (
                  <li key={p.idProduit}>
                    <Card className="flex-col items-start gap-3 p-4 sm:flex-row sm:items-center">
                      <span className="flex items-center gap-1.5 rounded-full bg-alert-j1-bg px-2.5 py-1 text-xs font-semibold text-alert-j1-fg">
                        <PackageX className="size-3.5" aria-hidden="true" />
                        Rupture
                      </span>
                      <div className="flex-1">
                        <p className="font-medium text-card-foreground">{p.libelle}</p>
                        <p className="text-sm text-muted-foreground">
                          {p.quantiteStock} en stock · seuil {p.seuilAlerte}
                        </p>
                      </div>
                      {peutGererStock && (
                        <div className="flex shrink-0 flex-wrap gap-2">
                          <Button variant="outline" size="sm" className="cursor-pointer" onClick={() => onGererStockDepuisAlerte(p, "achat")}>
                            Réceptionner
                          </Button>
                          <Button variant="outline" size="sm" className="cursor-pointer" onClick={() => onGererStockDepuisAlerte(p, "transfert")}>
                            Transférer
                          </Button>
                        </div>
                      )}
                    </Card>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {rotationLente.length > 0 && (
            <div className="mt-8">
              <h2 className="mb-4 font-heading text-xl font-semibold text-foreground">Produits à rotation lente</h2>
              <ul className="space-y-2">
                {rotationLente.map((r) => (
                  <li key={r.produit.idProduit}>
                    <Card className="flex-col items-start gap-3 p-4 sm:flex-row sm:items-center">
                      <span className="flex items-center gap-1.5 rounded-full bg-alert-j7-bg px-2.5 py-1 text-xs font-semibold text-alert-j7-fg">
                        <TrendingDown className="size-3.5" aria-hidden="true" />
                        {r.joursDepuisDerniereVente === null ? "Jamais vendu" : `Invendu depuis ${r.joursDepuisDerniereVente} j`}
                      </span>
                      <div>
                        <p className="font-medium text-card-foreground">{r.produit.libelle}</p>
                        <p className="text-sm text-muted-foreground">{r.produit.quantiteStock} en stock</p>
                      </div>
                    </Card>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </main>

      <ConfirmerRapprochementDialog
        paiement={virementARapprocher}
        onFerme={() => setVirementARapprocher(null)}
        onSucces={() => {
          setVirementARapprocher(null);
          charger();
        }}
      />

      <AnnulerVenteEnAttenteDialog
        vente={venteAAnnuler}
        onFerme={() => setVenteAAnnuler(null)}
        onSucces={() => {
          setVenteAAnnuler(null);
          charger();
        }}
      />
    </div>
  );
}
