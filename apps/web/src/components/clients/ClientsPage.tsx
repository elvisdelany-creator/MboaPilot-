import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  ArrowUpCircle,
  Ban,
  ChevronDown,
  ChevronUp,
  GitMerge,
  History,
  Mail,
  MessageCircle,
  MessageSquare,
  Pencil,
  Printer,
  ReceiptText,
  RefreshCw,
  ShieldAlert,
  Users,
  UserSquare2,
  Wallet,
  Wrench,
} from "lucide-react";
import { numeroDeFacture,
  peutTransitionnerSav,
  validerMigrationFormule,
  type StatutSav,
  lireDateServeur,
  soldeFacture as calculerSoldeFacture,
  soldeTotalDu,
  LIMITE_RESULTATS_RECHERCHE_ABONNES,
  jourDouala,
  lienWhatsApp,
  relanceAbonnement,
} from "@mboapilot/shared";
import { chargerCatalogue, chargerDossierSav, chargerFiche360, chargerInfosEntreprise, chargerRecuFacture, chargerUrlLogoEntreprise, enregistrerRelanceWhatsAppRequete, rechercherAbonnes, ErreurAuthentification } from "@/lib/api";
import { useDefilerVersDetail } from "@/lib/defiler-vers-detail";
import { useAuth } from "@/lib/auth-context";
import { AppHeader, type Vue } from "@/components/layout/AppHeader";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { BoutonRelanceWhatsApp } from "@/components/relance/BoutonRelanceWhatsApp";
import { EchangeMaterielDialog } from "@/components/caisse/EchangeMaterielDialog";
import { ChangerFormuleDialog } from "@/components/caisse/ChangerFormuleDialog";
import { RecuVentePrintable, type RecuVente } from "@/components/caisse/RecuVentePrintable";
import { ChangerStatutDialog } from "@/components/sav/ChangerStatutDialog";
import { AjouterPieceDialog } from "@/components/sav/AjouterPieceDialog";
import { ModifierAbonneDialog } from "./ModifierAbonneDialog";
import { FusionDoublonsDialog } from "./FusionDoublonsDialog";
import { AnonymiserAbonneDialog } from "./AnonymiserAbonneDialog";
import { EmettreAvoirDialog } from "./EmettreAvoirDialog";
import { EncaisserSoldeDialog } from "./EncaisserSoldeDialog";
import { AnnulerPaiementDialog } from "./AnnulerPaiementDialog";
import { ResilierAbonnementDialog } from "./ResilierAbonnementDialog";
import { NumeroDecodeurDialog, type DecodeurCible } from "./NumeroDecodeurDialog";
import { NumeroAbonneCanalDialog, type NumeroAbonneCanalCible } from "./NumeroAbonneCanalDialog";
import { RembourserDialog, type RemboursementCible } from "./RembourserDialog";
import { ReprendreAbonneDialog } from "./ReprendreAbonneDialog";
import { ConfirmerRapprochementDialog } from "./ConfirmerRapprochementDialog";
import type { Abonne, AbonnementAvecFormule, CatalogueFamille, DossierSavDetaille, Facture, Fiche360, InfosEntreprise, Paiement } from "@/lib/types";
import { cn } from "@/lib/utils";

interface Props {
  onNaviguer: (vue: Vue) => void;
  // 7.2 : le réabonnement réutilise le même parcours que le tableau de bord
  // (bascule vers la caisse, abonné et famille pré-sélectionnés)
  onReabonnerDepuisFiche: (abonne: Abonne, idFamille: number, idFormule: number) => void;
}

const formateurFcfa = new Intl.NumberFormat("fr-FR");
const formateurDate = new Intl.DateTimeFormat("fr-FR", { dateStyle: "short" });
const formateurDateHeure = new Intl.DateTimeFormat("fr-FR", { dateStyle: "short", timeStyle: "short" });

const LIBELLE_STATUT_ABONNEMENT: Record<string, string> = { ACTIF: "Actif", EXPIRE: "Expiré", RESILIE: "Résilié" };
const VARIANTE_STATUT_ABONNEMENT: Record<string, "default" | "secondary" | "outline"> = { ACTIF: "default", EXPIRE: "secondary", RESILIE: "outline" };
const LIBELLE_MODE_PAIEMENT: Record<string, string> = { CASH: "Comptant", CHEQUE: "Chèque", VIREMENT: "Virement", MOBILE_MONEY: "Mobile Money" };
const COMMISSION_SUSPENDUE = "Suspendue — recrutement impayé";
const LIBELLE_STATUT_COMMISSION: Record<string, string> = { EN_COURS: "En cours (probatoire)", CONFIRMEE: "Confirmée", ANNULEE: "Annulée" };
const VARIANTE_STATUT_COMMISSION: Record<string, "secondary" | "default" | "destructive"> = { EN_COURS: "secondary", CONFIRMEE: "default", ANNULEE: "destructive" };
const LIBELLE_EVENEMENT_NOTIFICATION: Record<string, string> = { ALERTE_ECHEANCE: "Alerte d'échéance", SAV_PRET: "Appareil prêt (SAV)", ABONNEMENT_EXPIRE: "Relance d'un abonnement expiré" };

const LIBELLE_STATUT_SAV: Record<StatutSav, string> = {
  RECU: "Reçu",
  DIAGNOSTIC: "En diagnostic",
  DEVIS_ATTENTE: "Devis en attente",
  REPARATION: "En réparation",
  PRET: "Prêt",
  LIVRE: "Livré",
  IRREPARABLE: "Irréparable",
  ABANDONNE: "Abandonné",
};
const VARIANTE_STATUT_SAV: Record<StatutSav, "secondary" | "default" | "outline" | "destructive"> = {
  RECU: "secondary",
  DIAGNOSTIC: "secondary",
  DEVIS_ATTENTE: "secondary",
  REPARATION: "default",
  PRET: "default",
  LIVRE: "outline",
  IRREPARABLE: "destructive",
  ABANDONNE: "destructive",
};
const TOUS_LES_STATUTS_SAV: StatutSav[] = ["RECU", "DIAGNOSTIC", "DEVIS_ATTENTE", "REPARATION", "PRET", "LIVRE", "IRREPARABLE", "ABANDONNE"];

// 8.1, 9.4 : gestion des clients/abonnés — recherche, fiche « 360° » à
// onglets (Abonnements avec actions contextuelles, Facturation, SAV, Suivi
// commission), modification et fusion de doublons.
export function ClientsPage({ onNaviguer, onReabonnerDepuisFiche }: Props) {
  const { session, deconnecter } = useAuth();
  const token = session!.token;
  const utilisateur = session!.utilisateur;

  const [terme, setTerme] = useState("");
  const [resultats, setResultats] = useState<Abonne[]>([]);
  // « Aucun résultat » ne doit s'afficher qu'une fois la réponse reçue (et non pendant
  // le délai de saisie ou la requête) ; le numéro de requête écarte une réponse
  // tardive qui écraserait celle d'une saisie plus récente
  const [rechercheEnCours, setRechercheEnCours] = useState(false);
  const derniereRequete = useRef(0);
  const [idSelectionne, setIdSelectionne] = useState<number | null>(null);
  const refDetail = useDefilerVersDetail<HTMLDivElement>(idSelectionne);
  const [fiche, setFiche] = useState<Fiche360 | null>(null);
  const [catalogue, setCatalogue] = useState<CatalogueFamille[]>([]);
  const [modifierOuvert, setModifierOuvert] = useState(false);
  // 8.1 : fiche à fusionner en tant que principale — déclenchée depuis l'en-
  // tête de la fiche 360° ouverte, ou directement depuis un résultat de
  // recherche sans avoir à d'abord ouvrir cette fiche
  const [fusionPrincipal, setFusionPrincipal] = useState<Abonne | null>(null);
  // 11.3 : fiche à anonymiser (droit de suppression) — depuis l'en-tête de la fiche 360°
  const [anonymiserCible, setAnonymiserCible] = useState<Abonne | null>(null);
  const [echangeMaterielCible, setEchangeMaterielCible] = useState<number | null>(null);
  const [decodeurCible, setDecodeurCible] = useState<DecodeurCible | null>(null);
  const [numeroCanalCible, setNumeroCanalCible] = useState<NumeroAbonneCanalCible | null>(null);
  const [changerFormuleCible, setChangerFormuleCible] = useState<AbonnementAvecFormule | null>(null);
  // 4.3 : abonnement ACTIF à résilier (action manuelle, état terminal)
  const [resiliationCible, setResiliationCible] = useState<AbonnementAvecFormule | null>(null);
  const [filtreFacture, setFiltreFacture] = useState<"toutes" | "impayees">("toutes");
  // 6.4 : facture à créditer par avoir — depuis l'onglet Facturation
  const [avoirCible, setAvoirCible] = useState<Facture | null>(null);
  // 6.4 point 5, 9.4 : facture dont le solde restant dû est encaissé — depuis l'onglet Facturation
  const [soldeCible, setSoldeCible] = useState<Facture | null>(null);
  // 6.4 : argent dû au client après un avoir, rendu plus tard
  const [remboursementCible, setRemboursementCible] = useState<RemboursementCible | null>(null);
  // 9.1, 11.5 : paiement mal saisi à annuler — depuis l'onglet Facturation
  const [paiementCible, setPaiementCible] = useState<Paiement | null>(null);
  const [rapprochementCible, setRapprochementCible] = useState<Paiement | null>(null);
  // 9.4 : actions contextuelles SAV — le dossier déplié récupère son détail
  // complet (pièces, historique, facture) via l'API SAV existante, la fiche
  // 360° elle-même n'exposant que la forme « plate » des dossiers
  const [dossierSavDeplieId, setDossierSavDeplieId] = useState<number | null>(null);
  const [detailSav, setDetailSav] = useState<DossierSavDetaille | null>(null);
  const [pieceSavOuvert, setPieceSavOuvert] = useState(false);
  const [statutSavCible, setStatutSavCible] = useState<StatutSav | null>(null);

  function gererErreur(erreur: unknown, messageParDefaut: string) {
    if (erreur instanceof ErreurAuthentification) {
      toast.error("Session expirée — veuillez vous reconnecter.");
      deconnecter();
      return;
    }
    toast.error(erreur instanceof Error ? erreur.message : messageParDefaut);
  }

  useEffect(() => {
    chargerCatalogue(token)
      .then(setCatalogue)
      .catch(() => setCatalogue([]));
  }, [token]);

  function rechargerRecherche() {
    const numero = ++derniereRequete.current;
    if (!terme.trim()) {
      setResultats([]);
      setRechercheEnCours(false);
      return;
    }
    setRechercheEnCours(true);
    rechercherAbonnes(token, utilisateur.siteId, terme)
      .then((liste) => numero === derniereRequete.current && setResultats(liste))
      .catch(() => numero === derniereRequete.current && setResultats([]))
      .finally(() => numero === derniereRequete.current && setRechercheEnCours(false));
  }

  useEffect(() => {
    if (terme.trim()) setRechercheEnCours(true);
    const identifiant = setTimeout(rechargerRecherche, 200);
    return () => clearTimeout(identifiant);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terme, token, utilisateur.siteId]);

  // nom de la boutique : en tête des messages de relance
  const [nomBoutique, setNomBoutique] = useState("");
  useEffect(() => {
    chargerInfosEntreprise(token)
      .then((infos) => setNomBoutique(infos.entreprise.nom))
      .catch(() => setNomBoutique(""));
  }, [token]);

  // dernière relance WhatsApp d'un abonnement : lue dans le journal du client (les notifications), donc la même que celle du tableau de bord
  function derniereRelanceWhatsApp(f: Fiche360, numeroAbonnement: number): string | null {
    const dates = f.notifications.filter((n) => n.canal === "WHATSAPP" && n.numeroAbonnement === numeroAbonnement).map((n) => n.dateEnvoi);
    return dates.length ? dates.reduce((a, b) => (a > b ? a : b)) : null;
  }

  // le clic ouvre WhatsApp (lien normal) ; la trace part en parallèle, puis la fiche se recharge pour afficher « Relancé… » et l'onglet Notifications.
  // Un échec de trace ne gêne jamais la relance.
  function noterRelance(idAbonne: number, numeroAbonnement: number, evenement: "ALERTE_ECHEANCE" | "ABONNEMENT_EXPIRE", message: string) {
    enregistrerRelanceWhatsAppRequete(token, idAbonne, { evenement, message, numeroAbonnement })
      .then(() => rechargerFiche(idAbonne))
      .catch(() => toast.warning("La relance s'ouvre dans WhatsApp, mais elle n'a pas pu être notée dans la fiche du client."));
  }

  function rechargerFiche(idAbonne: number) {
    chargerFiche360(token, idAbonne)
      .then(setFiche)
      .catch((e) => gererErreur(e, "Impossible de charger la fiche client."));
  }

  useEffect(() => {
    if (idSelectionne !== null) rechargerFiche(idSelectionne);
    else setFiche(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idSelectionne]);

  function rechargerDetailSav(idDossierSav: number) {
    chargerDossierSav(token, idDossierSav)
      .then(setDetailSav)
      .catch((e) => gererErreur(e, "Impossible de charger le dossier SAV."));
  }

  useEffect(() => {
    if (dossierSavDeplieId !== null) rechargerDetailSav(dossierSavDeplieId);
    else setDetailSav(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dossierSavDeplieId]);

  function onActionSavReussie() {
    setPieceSavOuvert(false);
    setStatutSavCible(null);
    if (dossierSavDeplieId !== null) rechargerDetailSav(dossierSavDeplieId);
    if (idSelectionne !== null) rechargerFiche(idSelectionne);
  }

  const peutFusionner = utilisateur.role === "ADMINISTRATEUR" || utilisateur.role === "GERANT";
  // reprise d'un abonné qui existait avant l'application : crée un abonnement actif sans rien encaisser, donc l'encadrement
  const peutReprendre = utilisateur.role === "ADMINISTRATEUR" || utilisateur.role === "GERANT";
  const [repriseOuverte, setRepriseOuverte] = useState(false);
  // 11.3 : droit de suppression — sensibilité plus élevée que la fusion, réservé à l'Administrateur seul
  const peutAnonymiser = utilisateur.role === "ADMINISTRATEUR";
  // 6.4 : émission d'un avoir — correction financière, réservée à l'encadrement
  const peutEmettreAvoir = utilisateur.role === "ADMINISTRATEUR" || utilisateur.role === "GERANT";
  // 6.5 : confirmation du rapprochement bancaire — mêmes rôles que le
  // pilotage financier (8.6, 9.3), Comptable inclus contrairement à
  // l'émission d'un avoir ci-dessus
  const peutGererRapprochement = utilisateur.role === "ADMINISTRATEUR" || utilisateur.role === "GERANT" || utilisateur.role === "COMPTABLE";
  // 2.5.1 : "Comptable (lecture financière)" — aucune action de vente/encaissement
  const lectureSeule = utilisateur.role === "COMPTABLE";

  // 6.7 : réimpression (DUPLICATA) du reçu d'une facture encaissée — un client qui a perdu son ticket. Le reçu, l'entreprise et le logo sont
  // chargés à la demande : la fiche d'un client n'en a pas besoin tant que personne ne réimprime.
  const [duplicata, setDuplicata] = useState<{ recu: RecuVente; infosEntreprise: InfosEntreprise | null; logoUrl: string | null; reimprimeLe: string } | null>(null);
  const [reimpressionEnCours, setReimpressionEnCours] = useState<number | null>(null);
  // onglet de la fiche mémorisé ici : le duplicata remplace la page, et « Fermer » doit ramener le caissier là où il était (Facturation)
  const [ongletFiche, setOngletFiche] = useState("abonnements");

  async function reimprimerRecu(idFacture: number) {
    setReimpressionEnCours(idFacture);
    try {
      const [recuServeur, infosEntreprise, logoUrl] = await Promise.all([
        chargerRecuFacture(token, idFacture),
        chargerInfosEntreprise(token).catch(() => null),
        chargerUrlLogoEntreprise(token).catch(() => null),
      ]);
      setDuplicata({
        recu: {
          operation: "Vente",
          numeroAbonnement: recuServeur.numeroAbonnement,
          lignes: recuServeur.lignes,
          total: recuServeur.total,
          montantTaxe: recuServeur.montantTaxe,
          modePaiement: recuServeur.paiements[0]?.mode ?? "CASH",
          montantEncaisse: recuServeur.paiements.reduce((somme, p) => somme + p.montant, 0),
          dateHeure: recuServeur.dateHeure,
          idFacture: recuServeur.idFacture,
          numeroFacture: recuServeur.numeroFacture,
          jetonVerification: recuServeur.jetonVerification,
          statutFacture: "VALIDEE",
          paiements: recuServeur.paiements,
          avoirs: recuServeur.avoirs,
          rembourse: recuServeur.rembourse,
          soldeDu: recuServeur.soldeDu,
          // la facture réimprimée est toujours celle de la fiche affichée
          nomClient: fiche ? `${fiche.abonne.prenom} ${fiche.abonne.nom}` : undefined,
        },
        infosEntreprise,
        logoUrl,
        reimprimeLe: new Date().toISOString(),
      });
    } catch (erreur) {
      gererErreur(erreur, "Impossible de réimprimer ce reçu.");
    } finally {
      setReimpressionEnCours(null);
    }
  }

  function trouverFormule(idFamille: number, idFormule: number) {
    return catalogue.find((f) => f.idFamille === idFamille)?.formules.find((fo) => fo.idFormule === idFormule) ?? null;
  }

  function formulesDeLaFamille(idFamille: number) {
    return catalogue.find((f) => f.idFamille === idFamille)?.formules ?? [];
  }

  function onActionAbonnementReussie() {
    setEchangeMaterielCible(null);
    setDecodeurCible(null);
    setNumeroCanalCible(null);
    setChangerFormuleCible(null);
    setResiliationCible(null);
    if (idSelectionne !== null) rechargerFiche(idSelectionne);
  }

  // 9.4 : solde éventuel — montant restant dû sur une facture, quel que
  // soit son statut (une facture VALIDÉE peut rester partiellement encaissée).
  // 6.4 : un avoir émis sur cette facture (montant négatif) corrige déjà le
  // montant dû — l'ignorer ferait apparaître comme "impayé" un montant que
  // l'avoir a précisément pour but d'annuler.
  function soldeFacture(f: Facture) {
    return calculerSoldeFacture(f, fiche?.factures ?? [], fiche?.paiements ?? []);
  }

  // le reçu remplace la page, comme à la caisse : seul le ticket sort sur l'imprimante
  if (duplicata) {
    return (
      <RecuVentePrintable
        infosEntreprise={duplicata.infosEntreprise}
        logoUrl={duplicata.logoUrl}
        recu={duplicata.recu}
        duplicata={{ reimprimeLe: duplicata.reimprimeLe }}
        onNouvelleVente={() => setDuplicata(null)}
      />
    );
  }

  return (
    <div className="flex h-dvh flex-col bg-background">
      <style>{`@media print { .no-print { display: none !important; } }`}</style>

      <div className="no-print">
        <AppHeader vueActive="clients" onNaviguer={onNaviguer} />
      </div>

      {/* sous 768 px la liste et le détail s'empilent (le détail était écrasé dans moins de 60 px) ; au-delà, deux colonnes */}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto md:flex-row md:overflow-visible">
        <div className="no-print flex w-full shrink-0 flex-col border-b border-border md:w-80 md:border-b-0 md:border-r">
          <div className="border-b border-border p-4">
            <h1 className="mb-2 font-heading text-sm font-semibold uppercase tracking-wide text-muted-foreground">Clients</h1>
            <Input
              value={terme}
              onChange={(e) => setTerme(e.target.value)}
              placeholder="Rechercher (nom, téléphone, n° abonné)…"
              aria-label="Rechercher un client"
              className="h-10"
            />
            {peutReprendre && (
              <Button variant="outline" size="sm" className="mt-2 w-full cursor-pointer gap-2" onClick={() => setRepriseOuverte(true)}>
                <History className="size-4" aria-hidden="true" />
                Reprendre un abonné existant
              </Button>
            )}
          </div>
          <ul className="max-h-60 overflow-y-auto md:max-h-none md:flex-1">
            {terme.trim() && resultats.length === 0 && rechercheEnCours && (
              <li role="status" className="p-4 text-sm text-muted-foreground">
                Recherche…
              </li>
            )}
            {terme.trim() && resultats.length === 0 && !rechercheEnCours && <li className="p-4 text-sm text-muted-foreground">Aucun résultat.</li>}
            {!terme.trim() && <li className="p-4 text-sm text-muted-foreground">Recherchez un client pour voir sa fiche.</li>}
            {resultats.map((a) => (
              <li key={a.idAbonne} className="flex items-stretch border-b border-border">
                <button
                  type="button"
                  className={`flex flex-1 cursor-pointer flex-col items-start gap-0.5 px-4 py-3 text-left hover:bg-muted ${idSelectionne === a.idAbonne ? "bg-muted" : ""}`}
                  onClick={() => setIdSelectionne(a.idAbonne)}
                >
                  <span className="font-medium text-foreground">{a.prenom} {a.nom}</span>
                  <span className="text-sm text-muted-foreground">n° {a.idAbonne} · {a.telephone}</span>
                </button>
                {peutFusionner && (
                  <button
                    type="button"
                    className="flex shrink-0 cursor-pointer items-center px-3 text-muted-foreground hover:bg-muted hover:text-foreground"
                    title="Fusionner cette fiche en tant que principale"
                    aria-label={`Fusionner un doublon dans la fiche de ${a.prenom} ${a.nom}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setFusionPrincipal(a);
                    }}
                  >
                    <GitMerge className="size-4" aria-hidden="true" />
                  </button>
                )}
              </li>
            ))}
            {resultats.length >= LIMITE_RESULTATS_RECHERCHE_ABONNES && (
              <li role="status" className="p-4 text-xs text-muted-foreground">
                {LIMITE_RESULTATS_RECHERCHE_ABONNES} premiers résultats — précisez le nom ou le téléphone pour affiner.
              </li>
            )}
          </ul>
        </div>

        <div ref={refDetail} className="p-4 md:flex-1 md:overflow-y-auto md:p-6">
          {!fiche && (
            <div className="no-print flex h-full items-center justify-center text-muted-foreground">
              <div className="text-center">
                <Users className="mx-auto mb-2 size-8" />
                Recherchez et sélectionnez un client pour voir sa fiche 360°.
              </div>
            </div>
          )}

          {fiche && (
            <div className="mx-auto max-w-3xl space-y-6">
              <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
                <div className="flex min-w-0 items-start gap-3">
                  <UserSquare2 className="mt-1 size-8 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <div>
                    <h2 className="font-heading text-lg font-semibold text-foreground">{fiche.abonne.prenom} {fiche.abonne.nom}</h2>
                    <p className="text-sm text-muted-foreground">
                      Client n° {fiche.abonne.idAbonne} · {fiche.abonne.telephone}
                      {fiche.abonne.email ? ` · ${fiche.abonne.email}` : ""}
                    </p>
                    {fiche.abonne.numeroAbonneCanal && (
                      <p className="text-sm text-foreground">
                        N° abonné CANAL+ : <span className="font-medium tabular-nums">{fiche.abonne.numeroAbonneCanal}</span>
                      </p>
                    )}
                    {fiche.abonne.adresse && <p className="text-sm text-muted-foreground">{fiche.abonne.adresse}</p>}
                    {fiche.abonne.numeroCni && <p className="text-sm text-muted-foreground">CNI : {fiche.abonne.numeroCni}</p>}
                    {fiche.apporteur && <p className="mt-1 text-sm text-muted-foreground">Apporteur d'affaires : {fiche.apporteur.nom}</p>}
                  </div>
                </div>
                <div className="no-print flex flex-wrap gap-2">
                  <Button variant="outline" size="sm" className="cursor-pointer gap-1" onClick={() => window.print()}>
                    <Printer className="size-4" />
                    Exporter (PDF)
                  </Button>
                  {!lectureSeule && (
                    <Button variant="outline" size="sm" className="cursor-pointer gap-1" onClick={() => setModifierOuvert(true)}>
                      <Pencil className="size-4" />
                      Modifier
                    </Button>
                  )}
                  {!lectureSeule && fiche.abonnements.some((a) => a.familleLibelle === "CANAL+") && (!fiche.abonne.numeroAbonneCanal || peutEmettreAvoir) && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="cursor-pointer"
                      onClick={() => setNumeroCanalCible({ idAbonne: fiche.abonne.idAbonne, nomClient: `${fiche.abonne.prenom} ${fiche.abonne.nom}`, numero: fiche.abonne.numeroAbonneCanal ?? "" })}
                    >
                      {fiche.abonne.numeroAbonneCanal ? "Corriger le n° abonné CANAL+" : "Saisir le n° abonné CANAL+"}
                    </Button>
                  )}
                  {peutFusionner && (
                    <Button variant="outline" size="sm" className="cursor-pointer" onClick={() => setFusionPrincipal(fiche.abonne)}>
                      Fusionner un doublon
                    </Button>
                  )}
                  {peutAnonymiser && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="cursor-pointer gap-1"
                      title="Droit de suppression (11.3) — outil technique, à valider juridiquement avant usage réel"
                      onClick={() => setAnonymiserCible(fiche.abonne)}
                    >
                      <ShieldAlert className="size-4" />
                      Anonymiser
                    </Button>
                  )}
                </div>
              </div>

              <Separator />

              <Tabs value={ongletFiche} onValueChange={setOngletFiche}>
                <TabsList className="no-print">
                  <TabsTrigger value="abonnements">Abonnements</TabsTrigger>
                  <TabsTrigger value="facturation">Facturation</TabsTrigger>
                  <TabsTrigger value="sav">SAV</TabsTrigger>
                  {fiche.commissionsCanalplus.length > 0 && <TabsTrigger value="commission">Suivi commission</TabsTrigger>}
                  <TabsTrigger value="notifications">Notifications</TabsTrigger>
                </TabsList>

                <TabsContent value="abonnements" forceMount className="space-y-3 print:mb-6">
                  <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground print:block">
                    Abonnements ({fiche.abonnements.length})
                  </p>
                  {fiche.abonnements.length === 0 && <p className="text-sm text-muted-foreground">Aucun abonnement.</p>}
                  <ul className="space-y-2">
                    {fiche.abonnements.map((a) => {
                      const materielActif = fiche.materiels.find((m) => m.numeroAbonnement === a.numeroAbonnement && m.statut === "ACTIF");
                      const formuleActuelle = trouverFormule(a.idFamille, a.idFormule);
                      // un décodeur ne concerne que les familles qui se vendent avec du matériel (satellite)
                      const aUnDecodeur = (catalogue.find((f) => f.idFamille === a.idFamille)?.kits.length ?? 0) > 0;
                      const numeroDecodeur = fiche.materiels.find((m) => m.numeroAbonnement === a.numeroAbonnement && m.statut === "ACTIF" && m.typeMateriel === "DECODEUR")?.numeroSerie ?? "";
                      const derniereRelance = derniereRelanceWhatsApp(fiche, a.numeroAbonnement);
                      // le texte suit l'état réel de l'abonnement ce jour-là ; null pour un abonnement résilié
                      const relance = relanceAbonnement({
                        statut: a.statut,
                        dateFin: a.dateFin,
                        aujourdHui: jourDouala(),
                        entreprise: nomBoutique,
                        famille: a.familleLibelle,
                        formule: a.formuleLibelle,
                        client: fiche.abonne,
                      });
                      const peutMigrer =
                        a.statut === "ACTIF" &&
                        formuleActuelle !== null &&
                        formulesDeLaFamille(a.idFamille).some((f) => validerMigrationFormule(formuleActuelle, f).autorise);
                      return (
                        <li key={a.numeroAbonnement}>
                          <Card className="gap-2 p-3">
                            <div className="flex items-center justify-between gap-3">
                              <div>
                                <p className="font-medium text-card-foreground">
                                  {a.familleLibelle} — {a.formuleLibelle}
                                </p>
                                <p className="text-sm text-muted-foreground">
                                  n° {a.numeroAbonnement} · {formateurDate.format(lireDateServeur(a.dateDebut))} → {formateurDate.format(lireDateServeur(a.dateFin))}
                                  {materielActif ? ` · ${materielActif.typeMateriel}${materielActif.numeroSerie ? ` (S/N ${materielActif.numeroSerie})` : ""}` : ""}
                                </p>
                                {derniereRelance && (
                                  <p className="text-xs text-muted-foreground">Relancé sur WhatsApp le {formateurDateHeure.format(lireDateServeur(derniereRelance))}</p>
                                )}
                              </div>
                              <Badge variant={VARIANTE_STATUT_ABONNEMENT[a.statut]}>{LIBELLE_STATUT_ABONNEMENT[a.statut]}</Badge>
                            </div>

                            {a.statut !== "RESILIE" && !lectureSeule && (
                              <div className="no-print flex flex-wrap gap-2 border-t border-border pt-2">
                                <Button
                                  variant="outline"
                                  size="sm"
                                  className="cursor-pointer gap-1"
                                  onClick={() => onReabonnerDepuisFiche(fiche.abonne, a.idFamille, a.idFormule)}
                                >
                                  <RefreshCw className="size-3.5" />
                                  Réabonner
                                </Button>
                                {relance && (
                                  <BoutonRelanceWhatsApp
                                    compact
                                    nomClient={`${fiche.abonne.prenom} ${fiche.abonne.nom}`}
                                    lien={lienWhatsApp(fiche.abonne.telephone, relance.message)}
                                    onOuvert={() => noterRelance(fiche.abonne.idAbonne, a.numeroAbonnement, relance.evenement, relance.message)}
                                  />
                                )}
                                {peutMigrer && (
                                  <Button variant="outline" size="sm" className="cursor-pointer gap-1" onClick={() => setChangerFormuleCible(a)}>
                                    <ArrowUpCircle className="size-3.5" />
                                    Changer de formule
                                  </Button>
                                )}
                                {aUnDecodeur && (numeroDecodeur === "" || peutEmettreAvoir) && (
                                  <Button variant="outline" size="sm" className="cursor-pointer gap-1" onClick={() => setDecodeurCible({ numeroAbonnement: a.numeroAbonnement, numeroSerie: numeroDecodeur })}>
                                    <Pencil className="size-3.5" />
                                    {numeroDecodeur === "" ? "Saisir le n° décodeur" : "Corriger le n° décodeur"}
                                  </Button>
                                )}
                                {a.statut === "ACTIF" && (
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    className="cursor-pointer gap-1"
                                    onClick={() => setEchangeMaterielCible(a.numeroAbonnement)}
                                  >
                                    <Wrench className="size-3.5" />
                                    Échanger le matériel
                                  </Button>
                                )}
                                {a.statut === "ACTIF" && peutEmettreAvoir && (
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    className="cursor-pointer gap-1 text-destructive hover:text-destructive"
                                    onClick={() => setResiliationCible(a)}
                                  >
                                    <Ban className="size-3.5" />
                                    Résilier
                                  </Button>
                                )}
                              </div>
                            )}
                          </Card>
                        </li>
                      );
                    })}
                  </ul>
                </TabsContent>

                <TabsContent value="facturation" forceMount className="space-y-3 print:mb-6">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Factures ({fiche.factures.length})</p>
                    <div className="no-print flex gap-1">
                      <Button variant={filtreFacture === "toutes" ? "default" : "outline"} size="sm" className="cursor-pointer" onClick={() => setFiltreFacture("toutes")}>
                        Toutes
                      </Button>
                      <Button
                        variant={filtreFacture === "impayees" ? "default" : "outline"}
                        size="sm"
                        className="cursor-pointer"
                        onClick={() => setFiltreFacture("impayees")}
                      >
                        Impayées ({fiche.factures.filter((f) => soldeFacture(f) > 0).length})
                      </Button>
                    </div>
                  </div>

                  {(() => {
                    const soldeTotal = soldeTotalDu(fiche.factures, fiche.paiements);
                    return (
                      soldeTotal > 0 && (
                        <p className="text-sm font-medium text-alert-j1-fg">Solde total dû : {formateurFcfa.format(soldeTotal)} FCFA</p>
                      )
                    );
                  })()}

                  {(() => {
                    const facturesAffichees = filtreFacture === "impayees" ? fiche.factures.filter((f) => soldeFacture(f) > 0) : fiche.factures;
                    if (fiche.factures.length === 0) return <p className="text-sm text-muted-foreground">Aucune facture.</p>;
                    if (facturesAffichees.length === 0) return <p className="text-sm text-muted-foreground">Aucune facture impayée.</p>;
                    return (
                      <ul className="space-y-2">
                        {facturesAffichees.map((f) => {
                          const paiementsFacture = fiche.paiements.filter((p) => p.idFacture === f.idFacture);
                          const solde = soldeFacture(f);
                          const impayee = f.statut === "BROUILLON" && solde > 0;
                          // encaissements annulés : ils restent visibles, avec leur annulation, sans action possible
                          const annules = new Set(paiementsFacture.map((p) => p.annulationDe));
                          return (
                            <li key={f.idFacture}>
                              <Card className={cn("gap-1.5 p-3", impayee && "border-alert-j1-fg/30 bg-alert-j1-bg/25")}>
                                <div className="flex items-center justify-between text-sm">
                                  <span className="text-muted-foreground">
                                    {f.type === "AVOIR" ? `Avoir n° ${numeroDeFacture(f)} sur facture n° ${f.numeroFactureOrigine ?? f.factureOrigineId}` : `Facture n° ${numeroDeFacture(f)}`} —{" "}
                                    {formateurDate.format(lireDateServeur(f.dateCreation))}
                                  </span>
                                  <span className="flex items-center gap-2">
                                    <span className="tabular-nums font-medium text-card-foreground">{formateurFcfa.format(f.montantTotal)} FCFA</span>
                                    {f.type === "AVOIR" ? (
                                      <Badge variant="outline">Avoir</Badge>
                                    ) : (
                                      <Badge variant={f.statut === "VALIDEE" ? "default" : impayee ? "destructive" : "secondary"}>
                                        {f.annuleeLe ? "Annulée" : f.statut === "VALIDEE" ? "Validée" : impayee ? "Brouillon — en attente" : "Brouillon"}
                                      </Badge>
                                    )}
                                  </span>
                                </div>
                                {paiementsFacture.map((p) => (
                                  <div key={p.idPaiement} className="flex items-center justify-between gap-2 pl-3">
                                    <p className="text-xs text-muted-foreground">
                                      {formateurDateHeure.format(lireDateServeur(p.datePaiement))} — {p.annulationDe !== null && "Annulation — "}
                                      {LIBELLE_MODE_PAIEMENT[p.mode]} — {formateurFcfa.format(p.montant)} FCFA
                                      {annules.has(p.idPaiement) && (
                                        <Badge variant="secondary" className="ml-2 align-middle">
                                          Annulé
                                        </Badge>
                                      )}
                                      {p.statutRapprochement && !annules.has(p.idPaiement) && (
                                        <Badge variant={p.statutRapprochement === "RAPPROCHE" ? "outline" : "secondary"} className="ml-2 align-middle">
                                          {p.statutRapprochement === "RAPPROCHE" ? "Rapproché" : "En attente de rapprochement"}
                                        </Badge>
                                      )}
                                    </p>
                                    <span className="flex items-center gap-2">
                                      {peutGererRapprochement && p.statutRapprochement === "EN_ATTENTE" && !annules.has(p.idPaiement) && (
                                        <button
                                          type="button"
                                          className="no-print inline-flex h-8 cursor-pointer items-center px-2 text-xs text-muted-foreground underline-offset-2 hover:text-card-foreground hover:underline"
                                          onClick={() => setRapprochementCible(p)}
                                        >
                                          Confirmer le rapprochement
                                        </button>
                                      )}
                                      {peutEmettreAvoir && p.annulationDe === null && !annules.has(p.idPaiement) && (
                                        <button
                                          type="button"
                                          className="no-print inline-flex h-8 cursor-pointer items-center px-2 text-xs text-muted-foreground underline-offset-2 hover:text-destructive hover:underline"
                                          onClick={() => setPaiementCible(p)}
                                        >
                                          Annuler
                                        </button>
                                      )}
                                    </span>
                                  </div>
                                ))}
                                {solde > 0 && (
                                  <div className="flex items-center justify-between gap-2 pl-3">
                                    <p className={cn("text-xs font-medium", impayee ? "text-alert-j1-fg" : "text-alert-j3-fg")}>
                                      Solde dû : {formateurFcfa.format(solde)} FCFA
                                    </p>
                                    {f.type === "VENTE" && !lectureSeule && (
                                      <Button
                                        variant="link"
                                        size="sm"
                                        className="no-print h-8 w-fit cursor-pointer gap-1 px-2 text-xs"
                                        onClick={() => setSoldeCible(f)}
                                      >
                                        <Wallet className="size-3" />
                                        Encaisser le solde
                                      </Button>
                                    )}
                                  </div>
                                )}
                                {f.type === "VENTE" && solde < 0 && (
                                  <div className="flex items-center justify-between gap-2 pl-3">
                                    <p className="text-xs font-medium text-alert-j1-fg">À rembourser : {formateurFcfa.format(-solde)} FCFA</p>
                                    {peutEmettreAvoir && (
                                      <Button
                                        variant="link"
                                        size="sm"
                                        className="no-print h-8 w-fit cursor-pointer gap-1 px-2 text-xs"
                                        onClick={() => setRemboursementCible({ idFacture: f.idFacture, montantARembourser: -solde })}
                                      >
                                        <Wallet className="size-3" />
                                        Rembourser
                                      </Button>
                                    )}
                                  </div>
                                )}
                                {f.type === "VENTE" && f.statut === "VALIDEE" && !lectureSeule && (
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    className="no-print mt-1 w-fit cursor-pointer gap-1.5 self-start text-xs"
                                    disabled={reimpressionEnCours === f.idFacture}
                                    onClick={() => reimprimerRecu(f.idFacture)}
                                  >
                                    <Printer className="size-3.5" />
                                    {reimpressionEnCours === f.idFacture ? "Chargement…" : "Réimprimer le reçu"}
                                  </Button>
                                )}
                                {peutEmettreAvoir && f.type === "VENTE" && f.statut === "VALIDEE" && (
                                  <Button
                                    variant="link"
                                    size="sm"
                                    className="no-print h-8 w-fit cursor-pointer gap-1 self-start px-2 text-xs text-muted-foreground"
                                    onClick={() => setAvoirCible(f)}
                                  >
                                    <ReceiptText className="size-3" />
                                    Émettre un avoir
                                  </Button>
                                )}
                              </Card>
                            </li>
                          );
                        })}
                      </ul>
                    );
                  })()}
                </TabsContent>

                <TabsContent value="sav" forceMount className="space-y-2 print:mb-6">
                  <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Dossiers SAV ({fiche.dossiersSav.length})</p>
                  {fiche.dossiersSav.length === 0 && <p className="text-sm text-muted-foreground">Aucun dossier SAV.</p>}
                  <ul className="space-y-2">
                    {fiche.dossiersSav.map((d) => {
                      const deplie = dossierSavDeplieId === d.idDossierSav;
                      const detail = deplie ? detailSav : null;
                      const prochainesTransitions = detail !== null ? TOUS_LES_STATUTS_SAV.filter((s) => peutTransitionnerSav(detail.statut, s)) : [];
                      const estTerminal = detail !== null && prochainesTransitions.length === 0;
                      const peutAjouterPiece = detail !== null && !estTerminal && detail.statut !== "PRET" && detail.statut !== "LIVRE";
                      return (
                        <li key={d.idDossierSav}>
                          <Card className="gap-2 p-3">
                            <button
                              type="button"
                              className="no-print flex w-full cursor-pointer items-center justify-between gap-3 text-left"
                              onClick={() => setDossierSavDeplieId(deplie ? null : d.idDossierSav)}
                            >
                              <div>
                                <p className="font-medium text-card-foreground">Dossier n° {d.idDossierSav} — {d.descriptionPanne}</p>
                                <p className="text-sm text-muted-foreground">Reçu le {formateurDateHeure.format(lireDateServeur(d.dateReception))}</p>
                              </div>
                              <span className="flex shrink-0 items-center gap-2">
                                <Badge variant={VARIANTE_STATUT_SAV[d.statut]}>{LIBELLE_STATUT_SAV[d.statut]}</Badge>
                                {deplie ? <ChevronUp className="size-4 text-muted-foreground" /> : <ChevronDown className="size-4 text-muted-foreground" />}
                              </span>
                            </button>
                            <p className="hidden print:block text-sm text-card-foreground">
                              Dossier n° {d.idDossierSav} — {d.descriptionPanne} ({LIBELLE_STATUT_SAV[d.statut]})
                            </p>

                            {deplie && (
                              <div className="no-print flex flex-wrap items-center gap-2 border-t border-border pt-2">
                                {!detail && <p className="text-sm text-muted-foreground">Chargement…</p>}
                                {peutAjouterPiece && (
                                  <Button variant="outline" size="sm" className="cursor-pointer" onClick={() => setPieceSavOuvert(true)}>
                                    Ajouter une pièce
                                  </Button>
                                )}
                                {prochainesTransitions.map((s) => (
                                  <Button
                                    key={s}
                                    size="sm"
                                    variant={s === "IRREPARABLE" || s === "ABANDONNE" ? "outline" : "default"}
                                    className="cursor-pointer"
                                    onClick={() => setStatutSavCible(s)}
                                  >
                                    {LIBELLE_STATUT_SAV[s]}
                                  </Button>
                                ))}
                                {estTerminal && <p className="text-sm text-muted-foreground">Dossier clôturé — aucune action possible.</p>}
                              </div>
                            )}
                          </Card>
                        </li>
                      );
                    })}
                  </ul>
                </TabsContent>

                {fiche.commissionsCanalplus.length > 0 && (
                  <TabsContent value="commission" forceMount className="space-y-2 print:mb-6">
                    <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Suivi commission CANAL+ (probatoire 4 mois)</p>
                    <ul className="space-y-2">
                      {fiche.commissionsCanalplus.map((c) => (
                        <li key={c.idSuivi}>
                          <Card className="flex-row items-center justify-between gap-3 p-3">
                            <span className="text-sm text-muted-foreground">
                              Abonnement n° {c.numeroAbonnement} · fin probatoire {formateurDate.format(lireDateServeur(c.dateFinProbatoire))}
                            </span>
                            <div className="flex shrink-0 items-center gap-2">
                              <span className="tabular-nums font-medium text-card-foreground">{formateurFcfa.format(c.montantCommission)} FCFA</span>
                              <Badge variant={c.suspendue ? "destructive" : VARIANTE_STATUT_COMMISSION[c.statut]}>
                                {c.suspendue ? COMMISSION_SUSPENDUE : LIBELLE_STATUT_COMMISSION[c.statut]}
                              </Badge>
                            </div>
                          </Card>
                        </li>
                      ))}
                    </ul>
                  </TabsContent>
                )}

                {/* 4.4, 8.3, 8.4 : journal des notifications (SMS/e-mail) — alertes d'échéance et notification SAV « Prêt » */}
                <TabsContent value="notifications" forceMount className="space-y-2 print:mb-6">
                  <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Notifications envoyées ({fiche.notifications.length})</p>
                  {fiche.notifications.length === 0 && <p className="text-sm text-muted-foreground">Aucune notification envoyée.</p>}
                  <ul className="space-y-2">
                    {fiche.notifications.map((n) => (
                      <li key={n.idNotification}>
                        <Card className="flex-row items-start justify-between gap-3 p-3">
                          <div className="flex items-start gap-2">
                            {n.canal === "WHATSAPP" ? (
                              <MessageCircle className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                            ) : n.canal === "SMS" ? (
                              <MessageSquare className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                            ) : (
                              <Mail className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                            )}
                            <div>
                              <p className="text-sm font-medium text-card-foreground">{LIBELLE_EVENEMENT_NOTIFICATION[n.evenement]}</p>
                              <p className="text-xs text-muted-foreground">
                                {n.destinataire} · {formateurDateHeure.format(lireDateServeur(n.dateEnvoi))}
                                {n.auteur ? ` · par ${n.auteur}` : ""}
                              </p>
                              <p className="mt-1 text-xs italic text-muted-foreground">« {n.message} »</p>
                            </div>
                          </div>
                          <Badge variant={n.statutEnvoi === "ENVOYEE" ? "secondary" : n.statutEnvoi === "SIMULEE" || n.statutEnvoi === "OUVERTE" ? "outline" : "destructive"} className="shrink-0">
                            {n.statutEnvoi === "ENVOYEE" ? "Envoyée" : n.statutEnvoi === "SIMULEE" ? "Simulée : non envoyée" : n.statutEnvoi === "OUVERTE" ? "WhatsApp ouvert : envoi à la main" : "Échouée"}
                          </Badge>
                        </Card>
                      </li>
                    ))}
                  </ul>
                </TabsContent>
              </Tabs>
            </div>
          )}
        </div>
      </div>

      <ModifierAbonneDialog
        abonne={modifierOuvert ? fiche?.abonne ?? null : null}
        onFerme={() => setModifierOuvert(false)}
        onSucces={() => {
          setModifierOuvert(false);
          if (idSelectionne !== null) rechargerFiche(idSelectionne);
        }}
      />

      <FusionDoublonsDialog
        abonnePrincipal={fusionPrincipal}
        onFerme={() => setFusionPrincipal(null)}
        onSucces={(idAbonnePrincipal, idAbonneDoublon) => {
          setFusionPrincipal(null);
          // la fiche doublon a disparu, et son libellé dans la liste de
          // recherche affichée serait alors périmé (fusion 8.1)
          rechargerRecherche();
          if (idSelectionne === idAbonneDoublon) setIdSelectionne(idAbonnePrincipal);
          else if (idSelectionne === idAbonnePrincipal) rechargerFiche(idAbonnePrincipal);
        }}
      />

      <AnonymiserAbonneDialog
        abonne={anonymiserCible}
        onFerme={() => setAnonymiserCible(null)}
        onSucces={() => {
          setAnonymiserCible(null);
          rechargerRecherche();
          if (idSelectionne !== null) rechargerFiche(idSelectionne);
        }}
      />

      <EmettreAvoirDialog
        facture={avoirCible}
        onFerme={() => setAvoirCible(null)}
        onSucces={() => {
          setAvoirCible(null);
          if (idSelectionne !== null) rechargerFiche(idSelectionne);
        }}
      />

      <RembourserDialog
        cible={remboursementCible}
        onFerme={() => setRemboursementCible(null)}
        onSucces={() => {
          setRemboursementCible(null);
          if (idSelectionne !== null) rechargerFiche(idSelectionne);
        }}
      />
      <EncaisserSoldeDialog
        facture={soldeCible}
        solde={soldeCible ? soldeFacture(soldeCible) : 0}
        onFerme={() => setSoldeCible(null)}
        onSucces={() => {
          setSoldeCible(null);
          if (idSelectionne !== null) rechargerFiche(idSelectionne);
        }}
      />

      <AnnulerPaiementDialog
        paiement={paiementCible}
        onFerme={() => setPaiementCible(null)}
        onSucces={() => {
          setPaiementCible(null);
          if (idSelectionne !== null) rechargerFiche(idSelectionne);
        }}
      />

      <ConfirmerRapprochementDialog
        paiement={rapprochementCible}
        onFerme={() => setRapprochementCible(null)}
        onSucces={() => {
          setRapprochementCible(null);
          if (idSelectionne !== null) rechargerFiche(idSelectionne);
        }}
      />

      <NumeroAbonneCanalDialog cible={numeroCanalCible} onFerme={() => setNumeroCanalCible(null)} onSucces={onActionAbonnementReussie} />
      <NumeroDecodeurDialog cible={decodeurCible} onFerme={() => setDecodeurCible(null)} onSucces={onActionAbonnementReussie} />

      <EchangeMaterielDialog
        numeroAbonnement={echangeMaterielCible}
        onFerme={() => setEchangeMaterielCible(null)}
        onSucces={onActionAbonnementReussie}
      />

      <ReprendreAbonneDialog
        ouvert={repriseOuverte}
        catalogue={catalogue}
        onFerme={() => setRepriseOuverte(false)}
        onSucces={(idAbonne) => {
          setRepriseOuverte(false);
          // le n° d'abonné est une clé de recherche : le client repris apparaît dans la liste et sa fiche s'ouvre
          setTerme(String(idAbonne));
          setIdSelectionne(idAbonne);
          rechargerFiche(idAbonne);
        }}
      />

      <ResilierAbonnementDialog
        numeroAbonnement={resiliationCible?.numeroAbonnement ?? null}
        libelle={resiliationCible ? `${resiliationCible.familleLibelle} — ${resiliationCible.formuleLibelle}` : ""}
        commissionEnCours={!!resiliationCible && !!fiche && fiche.commissionsCanalplus.some((c) => c.numeroAbonnement === resiliationCible.numeroAbonnement && c.statut === "EN_COURS")}
        onFerme={() => setResiliationCible(null)}
        onSucces={onActionAbonnementReussie}
      />

      <ChangerFormuleDialog
        numeroAbonnement={changerFormuleCible?.numeroAbonnement ?? null}
        formuleActuelle={changerFormuleCible ? trouverFormule(changerFormuleCible.idFamille, changerFormuleCible.idFormule) : null}
        dateFin={changerFormuleCible?.dateFin ?? null}
        formulesFamille={changerFormuleCible ? formulesDeLaFamille(changerFormuleCible.idFamille) : []}
        onFerme={() => setChangerFormuleCible(null)}
        onSucces={onActionAbonnementReussie}
      />

      {detailSav && (
        <>
          <AjouterPieceDialog
            ouvert={pieceSavOuvert}
            idDossierSav={detailSav.idDossierSav}
            onFerme={() => setPieceSavOuvert(false)}
            onSucces={onActionSavReussie}
          />
          <ChangerStatutDialog
            dossier={detailSav}
            statutCible={statutSavCible}
            onFerme={() => setStatutSavCible(null)}
            onSucces={onActionSavReussie}
          />
        </>
      )}
    </div>
  );
}
