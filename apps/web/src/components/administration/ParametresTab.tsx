import { jourDouala, MESSAGE_PROMO_MAX } from "@mboapilot/shared";
import { useEffect, useRef, useState } from "react";
import { erreurAdressePublique, erreurEmail, erreurSiteWeb, lireDateServeur, lireEntierSaisi, MESSAGE_FORME_TELEPHONE, telephoneValide, peutAdministrerInstallation, type RoleUtilisateur } from "@mboapilot/shared";
import { toast } from "sonner";
import { Download, ImagePlus } from "lucide-react";
import {
  chargerInfosEntreprise,
  chargerSauvegardes,
  chargerUrlLogoEntreprise,
  configurerImprimanteRequete,
  exporterDonneesRequete,
  ErreurAuthentification,
  modifierCoordonneesSiteRequete,
  modifierEntrepriseRequete,
  televerserLogoEntreprise,
  chargerUrlImagePromo,
  televerserImagePromo,
  retirerImagePromoRequete,
  type Sauvegarde,
} from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { InfosEntreprise } from "@/lib/types";
import { LicenceCard } from "./LicenceCard";

const formateurDateHeure = new Intl.DateTimeFormat("fr-FR", { dateStyle: "short", timeStyle: "short" });
const formateurTaille = (octets: number) => `${(octets / 1024).toFixed(0)} Ko`;

// 6.1, 6.2, 4.4, 8.8 : paramétrage des taxes applicables (le cas échéant),
// des mentions légales figurant sur les documents commerciaux (6.7), du
// taux de commission vendeur par défaut (6.2) et des jalons d'alerte
// d'échéance (4.4, par défaut 1/3/7 jours).
export function ParametresTab() {
  const { session, deconnecter } = useAuth();
  const token = session!.token;
  const peutSauvegarder = peutAdministrerInstallation(session!.utilisateur.role as RoleUtilisateur);

  const [entreprise, setEntreprise] = useState<InfosEntreprise["entreprise"] | null>(null);
  const [imprimanteHote, setImprimanteHote] = useState("");
  const [imprimantePort, setImprimantePort] = useState("9100");
  const [enCoursImprimante, setEnCoursImprimante] = useState(false);
  // coordonnées de la boutique (site de l'utilisateur)
  const [adresseSite, setAdresseSite] = useState("");
  const [telephoneSite, setTelephoneSite] = useState("");
  const [whatsappSite, setWhatsappSite] = useState("");
  const [emailSite, setEmailSite] = useState("");
  const [siteWebSite, setSiteWebSite] = useState("");
  const [enCoursCoordonnees, setEnCoursCoordonnees] = useState(false);
  const [tauxTva, setTauxTva] = useState("");
  const [mentionsLegales, setMentionsLegales] = useState("");
  const [messagePromo, setMessagePromo] = useState("");
  const [promoJusquau, setPromoJusquau] = useState("");
  // l'image s'envoie et se retire aussitôt, sans recharger la fiche : le texte en cours de saisie n'est pas perdu
  const [imagePromoUrl, setImagePromoUrl] = useState<string | null>(null);
  const [imagePromoEnCours, setImagePromoEnCours] = useState(false);
  const imagePromoRef = useRef<HTMLInputElement>(null);
  const [tauxCommission, setTauxCommission] = useState("");
  const [jalonUrgent, setJalonUrgent] = useState("1");
  const [jalonModere, setJalonModere] = useState("3");
  const [jalonAnticipe, setJalonAnticipe] = useState("7");
  const [dureeRetentionExpires, setDureeRetentionExpires] = useState("90");
  const [mdpLongueurMin, setMdpLongueurMin] = useState("8");
  const [mdpExigerMajuscule, setMdpExigerMajuscule] = useState(false);
  const [mdpExigerChiffre, setMdpExigerChiffre] = useState(false);
  const [mdpExigerCaractereSpecial, setMdpExigerCaractereSpecial] = useState(false);
  const [dureeConservationDonnees, setDureeConservationDonnees] = useState("1095");
  const [delaiGrace, setDelaiGrace] = useState("0");
  const [tauxGarantie, setTauxGarantie] = useState("0");
  const [plafondRemise, setPlafondRemise] = useState("20");
  const [adressePublique, setAdressePublique] = useState("");
  const [enCours, setEnCours] = useState(false);
  const [enCoursJalons, setEnCoursJalons] = useState(false);
  const [enCoursMdp, setEnCoursMdp] = useState(false);
  const [enCoursConservation, setEnCoursConservation] = useState(false);
  const [enCoursDelaiGrace, setEnCoursDelaiGrace] = useState(false);
  const [enCoursTauxGarantie, setEnCoursTauxGarantie] = useState(false);
  const [enCoursPlafondRemise, setEnCoursPlafondRemise] = useState(false);
  const [enCoursAdressePublique, setEnCoursAdressePublique] = useState(false);
  const [sauvegardes, setSauvegardes] = useState<Sauvegarde[]>([]);
  const [exportEnCours, setExportEnCours] = useState(false);
  // 3.2.1, 13.2 : "personnalisation par entreprise (logo...)" sur les documents commerciaux
  const [logoUrl, setLogoUrl] = useState<string | null>(null);
  const [logoEnCours, setLogoEnCours] = useState(false);
  const logoInputRef = useRef<HTMLInputElement>(null);

  function gererErreur(erreur: unknown, messageParDefaut: string) {
    if (erreur instanceof ErreurAuthentification) {
      toast.error("Session expirée — veuillez vous reconnecter.");
      deconnecter();
      return;
    }
    toast.error(erreur instanceof Error ? erreur.message : messageParDefaut);
  }

  function rechargerEntreprise() {
    chargerInfosEntreprise(token)
      .then((infos) => {
        setEntreprise(infos.entreprise);
        setTauxTva(infos.entreprise.tauxTva !== null ? String(infos.entreprise.tauxTva / 100) : "");
        setMentionsLegales(infos.entreprise.mentionsLegales ?? "");
        setMessagePromo(infos.entreprise.messagePromo ?? "");
        setPromoJusquau(infos.entreprise.promoJusquau ?? "");
        if (infos.entreprise.imagePromo) chargerUrlImagePromo(token).then(setImagePromoUrl);
        setTauxCommission(infos.entreprise.tauxCommissionVendeurDefaut !== null ? String(infos.entreprise.tauxCommissionVendeurDefaut) : "");
        setJalonUrgent(String(infos.entreprise.jalonAlerteUrgent));
        setJalonModere(String(infos.entreprise.jalonAlerteModere));
        setJalonAnticipe(String(infos.entreprise.jalonAlerteAnticipe));
        setDureeRetentionExpires(String(infos.entreprise.dureeRetentionExpiresJours));
        setMdpLongueurMin(String(infos.entreprise.politiqueMdpLongueurMin));
        setMdpExigerMajuscule(infos.entreprise.politiqueMdpExigerMajuscule);
        setMdpExigerChiffre(infos.entreprise.politiqueMdpExigerChiffre);
        setMdpExigerCaractereSpecial(infos.entreprise.politiqueMdpExigerCaractereSpecial);
        setDureeConservationDonnees(String(infos.entreprise.dureeConservationDonneesJours));
        setDelaiGrace(String(infos.entreprise.delaiGraceReabonnementJours));
        setTauxGarantie(String(infos.entreprise.tauxGarantiePourcent));
        setPlafondRemise(String(infos.entreprise.plafondRemiseCaissierPourcent));
        setAdressePublique(infos.entreprise.adressePubliqueVerification ?? "");
        setAdresseSite(infos.site.adresse ?? "");
        setTelephoneSite(infos.site.telephone ?? "");
        setWhatsappSite(infos.site.telephoneWhatsapp ?? "");
        setEmailSite(infos.site.email ?? "");
        setSiteWebSite(infos.site.siteWeb ?? "");
        setImprimanteHote(infos.site.imprimanteHote ?? "");
        setImprimantePort(String(infos.site.imprimantePort ?? 9100));
      })
      .catch((e) => gererErreur(e, "Impossible de charger les paramètres de l'entreprise."));
  }

  useEffect(rechargerEntreprise, [token]);

  function rechargerLogo() {
    chargerUrlLogoEntreprise(token).then(setLogoUrl);
  }

  useEffect(rechargerLogo, [token, entreprise?.logoUrl]);

  async function changerImagePromo(action: () => Promise<void>, reussite: string) {
    setImagePromoEnCours(true);
    try {
      await action();
      setImagePromoUrl(await chargerUrlImagePromo(token));
      toast.success(reussite);
    } catch (erreur) {
      gererErreur(erreur, "Échec de la mise à jour de l'image.");
    } finally {
      setImagePromoEnCours(false);
    }
  }

  async function televerserLogo(e: React.ChangeEvent<HTMLInputElement>) {
    const fichier = e.target.files?.[0];
    e.target.value = "";
    if (!fichier) return;
    setLogoEnCours(true);
    try {
      await televerserLogoEntreprise(token, fichier);
      toast.success("Logo enregistré.");
      rechargerEntreprise();
    } catch (erreur) {
      gererErreur(erreur, "Échec de l'envoi du logo.");
    } finally {
      setLogoEnCours(false);
    }
  }

  function rechargerSauvegardes() {
    chargerSauvegardes(token)
      .then(setSauvegardes)
      .catch(() => setSauvegardes([]));
  }

  useEffect(() => {
    if (peutSauvegarder) rechargerSauvegardes();
  }, [token, peutSauvegarder]);

  // 2.6 : « Exporter mes données » — sauvegarde à la demande, téléchargée immédiatement
  async function exporterDonnees() {
    setExportEnCours(true);
    try {
      const { blob, nomFichier } = await exporterDonneesRequete(token);
      const url = URL.createObjectURL(blob);
      const lien = document.createElement("a");
      lien.href = url;
      lien.download = nomFichier;
      lien.click();
      URL.revokeObjectURL(url);
      toast.success("Export généré et téléchargé.");
      rechargerSauvegardes();
    } catch (erreur) {
      gererErreur(erreur, "Échec de l'export des données.");
    } finally {
      setExportEnCours(false);
    }
  }

  async function enregistrer() {
    setEnCours(true);
    try {
      // saisie en % courant (ex. 19,25), stocké en centièmes de % (1925)
      const tauxCentiemes = tauxTva.trim() === "" ? null : Math.round(Number(tauxTva.replace(",", ".")) * 100);
      const tauxCommissionPourMille = tauxCommission.trim() === "" ? null : lireEntierSaisi(tauxCommission, "Le taux de commission vendeur par défaut");
      await modifierEntrepriseRequete(token, {
        tauxTva: tauxCentiemes,
        mentionsLegales: mentionsLegales.trim() || null,
        messagePromo: messagePromo.trim() || null,
        promoJusquau: promoJusquau || null,
        tauxCommissionVendeurDefaut: tauxCommissionPourMille,
      });
      toast.success("Paramètres enregistrés.");
      rechargerEntreprise();
    } catch (erreur) {
      gererErreur(erreur, "Échec de l'enregistrement des paramètres.");
    } finally {
      setEnCours(false);
    }
  }

  async function enregistrerJalons() {
    setEnCoursJalons(true);
    try {
      await modifierEntrepriseRequete(token, {
        jalonAlerteUrgent: lireEntierSaisi(jalonUrgent, "Le jalon d'alerte urgent"),
        jalonAlerteModere: lireEntierSaisi(jalonModere, "Le jalon d'alerte modéré"),
        jalonAlerteAnticipe: lireEntierSaisi(jalonAnticipe, "Le jalon d'alerte anticipé"),
        dureeRetentionExpiresJours: lireEntierSaisi(dureeRetentionExpires, "La durée de rétention des abonnements expirés"),
      });
      toast.success("Jalons d'alerte enregistrés.");
      rechargerEntreprise();
    } catch (erreur) {
      gererErreur(erreur, "Échec de l'enregistrement des jalons.");
    } finally {
      setEnCoursJalons(false);
    }
  }

  // 11.2, 8.8 : "politique de complexité minimale configurable" du mot de passe
  async function enregistrerPolitiqueMdp() {
    setEnCoursMdp(true);
    try {
      await modifierEntrepriseRequete(token, {
        politiqueMdpLongueurMin: lireEntierSaisi(mdpLongueurMin, "La longueur minimale du mot de passe"),
        politiqueMdpExigerMajuscule: mdpExigerMajuscule,
        politiqueMdpExigerChiffre: mdpExigerChiffre,
        politiqueMdpExigerCaractereSpecial: mdpExigerCaractereSpecial,
      });
      toast.success("Politique de mot de passe enregistrée.");
      rechargerEntreprise();
    } catch (erreur) {
      gererErreur(erreur, "Échec de l'enregistrement de la politique de mot de passe.");
    } finally {
      setEnCoursMdp(false);
    }
  }

  // 11.3, 8.8 : "durée de conservation définie et paramétrable, avec
  // archivage ou anonymisation au-delà" — appliquée par le job quotidien
  async function enregistrerDureeConservation() {
    setEnCoursConservation(true);
    try {
      await modifierEntrepriseRequete(token, { dureeConservationDonneesJours: lireEntierSaisi(dureeConservationDonnees, "La durée de conservation des données") });
      toast.success("Durée de conservation enregistrée.");
      rechargerEntreprise();
    } catch (erreur) {
      gererErreur(erreur, "Échec de l'enregistrement de la durée de conservation.");
    } finally {
      setEnCoursConservation(false);
    }
  }

  // 4.3, 8.8 : "délai de grâce" — un réabonnement tardif dans ce délai après
  // la date_fin théorique redémarre à cette date_fin plutôt que la date
  // réelle de paiement, pour ne pas pénaliser un client en léger retard.
  async function enregistrerDelaiGrace() {
    setEnCoursDelaiGrace(true);
    try {
      await modifierEntrepriseRequete(token, { delaiGraceReabonnementJours: lireEntierSaisi(delaiGrace, "Le délai de grâce") });
      toast.success("Délai de grâce enregistré.");
      rechargerEntreprise();
    } catch (erreur) {
      gererErreur(erreur, "Échec de l'enregistrement du délai de grâce.");
    } finally {
      setEnCoursDelaiGrace(false);
    }
  }

  // 5.10, 7.3, 8.8 : "sous garantie (gratuit ou tarif réduit selon la
  // politique)" — taux appliqué au tarif plein d'une réparation SAV ou d'un
  // échange de matériel sous garantie
  async function enregistrerTauxGarantie() {
    setEnCoursTauxGarantie(true);
    try {
      await modifierEntrepriseRequete(token, { tauxGarantiePourcent: lireEntierSaisi(tauxGarantie, "Le taux de garantie") });
      toast.success("Taux de garantie enregistré.");
      rechargerEntreprise();
    } catch (erreur) {
      gererErreur(erreur, "Échec de l'enregistrement du taux de garantie.");
    } finally {
      setEnCoursTauxGarantie(false);
    }
  }

  // 6.4, 2.5.1 : plafond de remise d'un caissier (gérant et administrateur : aucune limite)
  async function enregistrerPlafondRemise() {
    setEnCoursPlafondRemise(true);
    try {
      await modifierEntrepriseRequete(token, { plafondRemiseCaissierPourcent: lireEntierSaisi(plafondRemise, "Le plafond de remise") });
      toast.success("Plafond de remise enregistré.");
      rechargerEntreprise();
    } catch (erreur) {
      gererErreur(erreur, "Échec de l'enregistrement du plafond de remise.");
    } finally {
      setEnCoursPlafondRemise(false);
    }
  }

  // 13.1 : adresse publique vers laquelle mène le QR code des tickets (vide : aucun QR imprimé)
  const erreurAdresse = erreurAdressePublique(adressePublique);
  async function enregistrerAdressePublique() {
    setEnCoursAdressePublique(true);
    try {
      await modifierEntrepriseRequete(token, { adressePubliqueVerification: adressePublique.trim() === "" ? null : adressePublique });
      toast.success(adressePublique.trim() === "" ? "Adresse effacée : les tickets n'impriment plus de QR code." : "Adresse de vérification enregistrée.");
      rechargerEntreprise();
    } catch (erreur) {
      gererErreur(erreur, "Échec de l'enregistrement de l'adresse de vérification.");
    } finally {
      setEnCoursAdressePublique(false);
    }
  }

  // coordonnées de la boutique : un champ vide est autorisé (effacé), un champ rempli doit être valide
  const erreurTelephoneSite = telephoneSite.trim() !== "" && !telephoneValide(telephoneSite) ? `Le téléphone ${MESSAGE_FORME_TELEPHONE}` : null;
  const erreurWhatsappSite = whatsappSite.trim() !== "" && !telephoneValide(whatsappSite) ? `Le numéro WhatsApp ${MESSAGE_FORME_TELEPHONE}` : null;
  const erreurEmailSite = emailSite.trim() !== "" ? erreurEmail(emailSite) : null;
  const erreurSiteWebSite = siteWebSite.trim() !== "" ? erreurSiteWeb(siteWebSite) : null;
  const coordonneesInvalides = Boolean(erreurTelephoneSite || erreurWhatsappSite || erreurEmailSite || erreurSiteWebSite);
  async function enregistrerCoordonnees() {
    setEnCoursCoordonnees(true);
    try {
      await modifierCoordonneesSiteRequete(token, {
        adresse: adresseSite.trim(),
        telephone: telephoneSite.trim(),
        telephoneWhatsapp: whatsappSite.trim(),
        email: emailSite.trim(),
        siteWeb: siteWebSite.trim(),
      });
      toast.success("Coordonnées de la boutique enregistrées.");
      rechargerEntreprise();
    } catch (erreur) {
      gererErreur(erreur, "Échec de l'enregistrement des coordonnées.");
    } finally {
      setEnCoursCoordonnees(false);
    }
  }

  // 11.4, 6.7 : "Compatibilité imprimante thermique 80mm (protocole
  // ESC/POS)" — une chaîne vide efface la configuration (repli sur
  // l'impression navigateur existante).
  async function enregistrerImprimante() {
    setEnCoursImprimante(true);
    try {
      await configurerImprimanteRequete(token, {
        imprimanteHote: imprimanteHote.trim(),
        ...(imprimanteHote.trim() !== "" && { imprimantePort: lireEntierSaisi(imprimantePort, "Le port de l'imprimante") }),
      });
      toast.success(imprimanteHote.trim() ? "Imprimante enregistrée." : "Configuration d'imprimante effacée.");
      rechargerEntreprise();
    } catch (erreur) {
      gererErreur(erreur, "Échec de l'enregistrement de l'imprimante.");
    } finally {
      setEnCoursImprimante(false);
    }
  }

  if (!entreprise) return <p className="text-sm text-muted-foreground">Chargement…</p>;

  return (
    <div className="space-y-4">
      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Coordonnées de la boutique</p>
      <Card className="max-w-xl gap-4 p-4">
        <p className="text-sm text-muted-foreground">
          Imprimées sous le nom de la boutique sur les tickets, les factures et les pro-formas. Les numéros de téléphone et WhatsApp sont aussi ajoutés à la
          fin des SMS de relance, pour que le client puisse vous répondre. Tous les champs sont facultatifs.
        </p>
        <div>
          <Label htmlFor="coordonnees-adresse">Adresse</Label>
          <Input id="coordonnees-adresse" value={adresseSite} onChange={(e) => setAdresseSite(e.target.value)} maxLength={300} placeholder="Ex. Boulevard de la Liberté, Akwa, Douala" className="mt-1" />
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <Label htmlFor="coordonnees-telephone">Téléphone</Label>
            <Input id="coordonnees-telephone" type="tel" maxLength={30} value={telephoneSite} onChange={(e) => setTelephoneSite(e.target.value)} placeholder="Ex. 677 00 00 00" aria-invalid={erreurTelephoneSite !== null} className="mt-1" />
            {erreurTelephoneSite && <p className="mt-1 text-xs text-destructive">{erreurTelephoneSite}</p>}
          </div>
          <div>
            <Label htmlFor="coordonnees-whatsapp">Téléphone WhatsApp</Label>
            <Input id="coordonnees-whatsapp" type="tel" maxLength={30} value={whatsappSite} onChange={(e) => setWhatsappSite(e.target.value)} placeholder="Ex. 699 11 22 33" aria-invalid={erreurWhatsappSite !== null} className="mt-1" />
            {erreurWhatsappSite && <p className="mt-1 text-xs text-destructive">{erreurWhatsappSite}</p>}
          </div>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <Label htmlFor="coordonnees-email">E-mail</Label>
            <Input id="coordonnees-email" type="email" maxLength={254} value={emailSite} onChange={(e) => setEmailSite(e.target.value)} placeholder="Ex. contact@maboutique.cm" aria-invalid={erreurEmailSite !== null} className="mt-1" />
            {erreurEmailSite && <p className="mt-1 text-xs text-destructive">{erreurEmailSite}</p>}
          </div>
          <div>
            <Label htmlFor="coordonnees-site-web">Site web</Label>
            <Input id="coordonnees-site-web" maxLength={200} value={siteWebSite} onChange={(e) => setSiteWebSite(e.target.value)} placeholder="Ex. www.maboutique.cm" aria-invalid={erreurSiteWebSite !== null} className="mt-1" />
            {erreurSiteWebSite && <p className="mt-1 text-xs text-destructive">{erreurSiteWebSite}</p>}
          </div>
        </div>
        <Button className="w-fit cursor-pointer" disabled={enCoursCoordonnees || coordonneesInvalides} onClick={enregistrerCoordonnees}>
          {enCoursCoordonnees ? "Enregistrement…" : "Enregistrer"}
        </Button>
      </Card>

      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Logo de l'entreprise</p>
      <Card className="max-w-xl gap-3 p-4">
        <div className="flex items-center gap-4">
          {logoUrl ? (
            <img src={logoUrl} alt="Logo de l'entreprise" className="size-16 rounded-md border border-border object-contain" />
          ) : (
            <div className="flex size-16 items-center justify-center rounded-md border border-dashed border-border text-xs text-muted-foreground">
              Aucun
            </div>
          )}
          <div>
            <Button variant="outline" size="sm" className="cursor-pointer gap-1" disabled={logoEnCours} onClick={() => logoInputRef.current?.click()}>
              <ImagePlus className="size-4" />
              {logoEnCours ? "Envoi…" : "Changer le logo"}
            </Button>
            <input ref={logoInputRef} type="file" accept="image/*" hidden onChange={televerserLogo} />
            <p className="mt-1 text-xs text-muted-foreground">Affiché en en-tête du ticket de caisse et de la facture pro-forma.</p>
          </div>
        </div>
      </Card>

      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Taxes, mentions légales et commissions</p>
      <Card className="max-w-xl gap-4 p-4">
        <div>
          <Label htmlFor="parametres-taux-tva">Taux de TVA applicable (%, optionnel)</Label>
          <Input
            id="parametres-taux-tva"
            type="number"
            min={0}
            step={0.01}
            value={tauxTva}
            onChange={(e) => setTauxTva(e.target.value)}
            placeholder="Aucune taxe si laissé vide"
            className="mt-1"
          />
          <p className="mt-1 text-xs text-muted-foreground">
            Ajouté au total du ticket de caisse et de la facture pro-forma. Laisser vide si aucune taxe n'est applicable.
          </p>
        </div>
        <div>
          <Label htmlFor="parametres-mentions">Mentions légales (ticket de caisse, pro-forma)</Label>
          <textarea
            id="parametres-mentions"
            value={mentionsLegales}
            onChange={(e) => setMentionsLegales(e.target.value)}
            placeholder="Ex. RC/DLA/2024/B/1234 — NIU M012345678901"
            rows={3}
            className="mt-1 w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
          />
        </div>
        <div>
          <Label htmlFor="parametres-promo">Publicité ou promotion sur les tickets et factures (facultatif)</Label>
          <textarea
            id="parametres-promo"
            value={messagePromo}
            onChange={(e) => setMessagePromo(e.target.value)}
            maxLength={MESSAGE_PROMO_MAX}
            placeholder="Ex. Fêtes de fin d'année : décodeur offert pour 6 mois payés"
            rows={3}
            aria-describedby="parametres-promo-aide"
            className="mt-1 w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
          />
          <p id="parametres-promo-aide" className="mt-1 text-xs text-muted-foreground">
            {messagePromo.length} / {MESSAGE_PROMO_MAX} caractères. Les retours à la ligne sont conservés. Laisser vide pour ne rien imprimer.
          </p>
          <p className="mt-2 text-sm font-medium">Image publicitaire (facultative)</p>
          {imagePromoUrl && <img src={imagePromoUrl} alt="Image publicitaire enregistrée" className="mt-1 max-h-40 max-w-full rounded-md border border-border object-contain" />}
          <input
            ref={imagePromoRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            className="hidden"
            onChange={(e) => {
              const fichier = e.target.files?.[0];
              e.target.value = "";
              if (fichier) void changerImagePromo(() => televerserImagePromo(token, fichier), "Image enregistrée.");
            }}
          />
          <div className="mt-1 flex flex-wrap gap-2">
            <Button type="button" variant="outline" size="sm" className="cursor-pointer" disabled={imagePromoEnCours} onClick={() => imagePromoRef.current?.click()}>
              {imagePromoEnCours ? "Envoi…" : imagePromoUrl ? "Changer l'image" : "Choisir une image"}
            </Button>
            {imagePromoUrl && (
              <Button type="button" variant="link" size="sm" className="cursor-pointer" disabled={imagePromoEnCours} onClick={() => void changerImagePromo(() => retirerImagePromoRequete(token), "Image retirée.")}>
                Retirer l'image
              </Button>
            )}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            PNG ou JPEG, 2 Mo au plus. Une image large et peu haute, bien contrastée, sort le mieux. L'impression directe sur imprimante réseau n'imprime que le texte.
          </p>
          <Label htmlFor="parametres-promo-fin" className="mt-2 block">Dernier jour d'affichage (facultatif)</Label>
          <Input id="parametres-promo-fin" type="date" value={promoJusquau} onChange={(e) => setPromoJusquau(e.target.value)} className="mt-1 w-48" />
          {promoJusquau !== "" && promoJusquau < jourDouala() && <p className="mt-1 text-xs text-destructive">Cette date est passée : la promotion ne s'imprime plus.</p>}
        </div>
        <div>
          <Label htmlFor="parametres-commission">Taux de commission vendeur par défaut (‰, optionnel)</Label>
          <Input
            id="parametres-commission"
            type="number"
            min={0}
            value={tauxCommission}
            onChange={(e) => setTauxCommission(e.target.value)}
            placeholder="Aucune commission par défaut si laissé vide"
            className="mt-1"
          />
          <p className="mt-1 text-xs text-muted-foreground">
            Appliqué lors d'un recrutement CANAL+ (6.2) quand aucun apporteur d'affaires référent n'est renseigné — sinon le taux de
            l'apporteur prévaut.
          </p>
        </div>

        <Button className="w-fit cursor-pointer" disabled={enCours} onClick={enregistrer}>
          {enCours ? "Enregistrement…" : "Enregistrer"}
        </Button>
      </Card>

      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Jalons d'alerte d'échéance</p>
      <Card className="max-w-xl gap-4 p-4">
        <p className="text-sm text-muted-foreground">
          Nombre de jours avant l'échéance d'un abonnement déclenchant une alerte (4.4) — par défaut 1, 3 et 7 jours. Doivent être
          strictement croissants.
        </p>
        <div className="grid grid-cols-3 gap-3">
          <div>
            <Label htmlFor="parametres-jalon-urgent">Urgent (rouge)</Label>
            <Input id="parametres-jalon-urgent" type="number" min={1} value={jalonUrgent} onChange={(e) => setJalonUrgent(e.target.value)} className="mt-1" />
          </div>
          <div>
            <Label htmlFor="parametres-jalon-modere">Modéré (orange)</Label>
            <Input id="parametres-jalon-modere" type="number" min={1} value={jalonModere} onChange={(e) => setJalonModere(e.target.value)} className="mt-1" />
          </div>
          <div>
            <Label htmlFor="parametres-jalon-anticipe">Anticipé (ambre)</Label>
            <Input id="parametres-jalon-anticipe" type="number" min={1} value={jalonAnticipe} onChange={(e) => setJalonAnticipe(e.target.value)} className="mt-1" />
          </div>
        </div>
        <div>
          <Label htmlFor="parametres-duree-retention">Durée de rétention des abonnements expirés (jours)</Label>
          <Input
            id="parametres-duree-retention"
            type="number"
            min={1}
            value={dureeRetentionExpires}
            onChange={(e) => setDureeRetentionExpires(e.target.value)}
            className="mt-1 max-w-32"
          />
          <p className="mt-1 text-xs text-muted-foreground">
            Durée pendant laquelle un abonnement expiré reste visible dans la liste « Abonnements expirés » du tableau de bord, pour les
            campagnes de reconquête — 90 jours par défaut.
          </p>
        </div>
        <Button className="w-fit cursor-pointer" disabled={enCoursJalons} onClick={enregistrerJalons}>
          {enCoursJalons ? "Enregistrement…" : "Enregistrer"}
        </Button>
      </Card>

      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Réabonnement tardif</p>
      <Card className="max-w-xl gap-4 p-4">
        <p className="text-sm text-muted-foreground">
          Délai de grâce (4.3) : un réabonnement effectué dans ce délai après la date de fin théorique d'un abonnement expiré redémarre à
          compter de cette date de fin plutôt que de la date réelle de paiement, pour ne pas pénaliser un client en léger retard — 0 jour
          (désactivé) par défaut.
        </p>
        <div>
          <Label htmlFor="parametres-delai-grace">Délai de grâce (jours)</Label>
          <Input
            id="parametres-delai-grace"
            type="number"
            min={0}
            value={delaiGrace}
            onChange={(e) => setDelaiGrace(e.target.value)}
            className="mt-1 max-w-32"
          />
        </div>
        <Button className="w-fit cursor-pointer" disabled={enCoursDelaiGrace} onClick={enregistrerDelaiGrace}>
          {enCoursDelaiGrace ? "Enregistrement…" : "Enregistrer"}
        </Button>
      </Card>

      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Garantie (SAV et échange de matériel)</p>
      <Card className="max-w-xl gap-4 p-4">
        <p className="text-sm text-muted-foreground">
          Taux appliqué au tarif plein d'une réparation SAV ou d'un échange de matériel sous garantie (5.10, 7.3) — 0 % (gratuit) par
          défaut, ou un tarif réduit selon la politique de l'entreprise.
        </p>
        <div>
          <Label htmlFor="parametres-taux-garantie">Taux de garantie (%)</Label>
          <Input
            id="parametres-taux-garantie"
            type="number"
            min={0}
            max={100}
            value={tauxGarantie}
            onChange={(e) => setTauxGarantie(e.target.value)}
            className="mt-1 max-w-32"
          />
        </div>
        <Button className="w-fit cursor-pointer" disabled={enCoursTauxGarantie} onClick={enregistrerTauxGarantie}>
          {enCoursTauxGarantie ? "Enregistrement…" : "Enregistrer"}
        </Button>
      </Card>

      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Licence</p>
      <LicenceCard />

      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Remises à la caisse</p>
      <Card className="max-w-xl gap-4 p-4">
        <p className="text-sm text-muted-foreground">
          Remise maximale qu'un caissier peut accorder sur une ligne, en pourcentage de son prix (6.4) — 20 % par défaut. Un gérant ou un
          administrateur n'a pas de limite. 0 % interdit toute remise au caissier.
        </p>
        <div>
          <Label htmlFor="parametres-plafond-remise">Plafond de remise du caissier (%)</Label>
          <Input
            id="parametres-plafond-remise"
            type="number"
            min={0}
            max={100}
            value={plafondRemise}
            onChange={(e) => setPlafondRemise(e.target.value)}
            className="mt-1 max-w-32"
          />
        </div>
        <Button className="w-fit cursor-pointer" disabled={enCoursPlafondRemise} onClick={enregistrerPlafondRemise}>
          {enCoursPlafondRemise ? "Enregistrement…" : "Enregistrer"}
        </Button>
      </Card>

      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Vérification des tickets (QR code)</p>
      <Card className="max-w-xl gap-4 p-4">
        <p className="text-sm text-muted-foreground">
          Le QR code du ticket permet à un client de vérifier son document depuis son téléphone (13.1). Il doit mener à une adresse accessible
          depuis Internet : un nom de domaine ou un tunnel qui redirige vers ce poste, sans chemin (exemple : https://verif.maboutique.cm). Tant
          qu'aucune adresse n'est enregistrée, les tickets n'impriment pas de QR code.
        </p>
        <div>
          <Label htmlFor="parametres-adresse-verification">Adresse publique de vérification</Label>
          <Input
            id="parametres-adresse-verification"
            type="url"
            inputMode="url"
            placeholder="https://verif.maboutique.cm"
            value={adressePublique}
            onChange={(e) => setAdressePublique(e.target.value)}
            maxLength={200}
            aria-describedby="parametres-adresse-verification-aide"
            className="mt-1"
          />
          <p id="parametres-adresse-verification-aide" className={erreurAdresse ? "mt-1 text-sm text-destructive" : "mt-1 text-sm text-muted-foreground"}>
            {erreurAdresse ?? "Laisser vide pour ne pas imprimer de QR code."}
          </p>
        </div>
        <Button className="w-fit cursor-pointer" disabled={enCoursAdressePublique || erreurAdresse !== null} onClick={enregistrerAdressePublique}>
          {enCoursAdressePublique ? "Enregistrement…" : "Enregistrer"}
        </Button>
        <p className="text-xs text-muted-foreground">
          Si vous exposez le poste par un tunnel ou un proxy, limitez-le aux chemins /verification/ et /api/v1/verification/ : le reste de
          l'application (connexion, caisse) n'a pas à être accessible depuis Internet.
        </p>
      </Card>

      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Imprimante de tickets (ESC/POS)</p>
      <Card className="max-w-xl gap-4 p-4">
        <p className="text-sm text-muted-foreground">
          Imprimante thermique 80mm réseau (11.4) rattachée à ce site — le ticket de caisse est alors envoyé directement à
          l'imprimante après l'encaissement. Laisser l'hôte vide pour continuer à utiliser l'impression du navigateur.
        </p>
        <div className="grid grid-cols-[1fr_auto] gap-3">
          <div>
            <Label htmlFor="parametres-imprimante-hote">Adresse IP de l'imprimante</Label>
            <Input
              id="parametres-imprimante-hote"
              value={imprimanteHote}
              onChange={(e) => setImprimanteHote(e.target.value)}
              placeholder="Ex. 192.168.1.50"
              className="mt-1"
            />
          </div>
          <div>
            <Label htmlFor="parametres-imprimante-port">Port</Label>
            <Input
              id="parametres-imprimante-port"
              type="number"
              min={1}
              value={imprimantePort}
              onChange={(e) => setImprimantePort(e.target.value)}
              className="mt-1 w-24"
            />
          </div>
        </div>
        <Button className="w-fit cursor-pointer" disabled={enCoursImprimante} onClick={enregistrerImprimante}>
          {enCoursImprimante ? "Enregistrement…" : "Enregistrer"}
        </Button>
      </Card>

      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Politique de mot de passe</p>
      <Card className="max-w-xl gap-4 p-4">
        <p className="text-sm text-muted-foreground">
          Complexité minimale exigée à la création d'un compte utilisateur (11.2) — appliquée par le serveur, pas seulement suggérée à l'écran.
        </p>
        <div>
          <Label htmlFor="parametres-mdp-longueur">Longueur minimale</Label>
          <Input
            id="parametres-mdp-longueur"
            type="number"
            min={1}
            value={mdpLongueurMin}
            onChange={(e) => setMdpLongueurMin(e.target.value)}
            className="mt-1 max-w-32"
          />
        </div>
        <div className="space-y-2">
          <label className="flex items-center gap-2 text-sm text-foreground">
            <Checkbox checked={mdpExigerMajuscule} onCheckedChange={(v) => setMdpExigerMajuscule(v === true)} />
            Exiger au moins une majuscule
          </label>
          <label className="flex items-center gap-2 text-sm text-foreground">
            <Checkbox checked={mdpExigerChiffre} onCheckedChange={(v) => setMdpExigerChiffre(v === true)} />
            Exiger au moins un chiffre
          </label>
          <label className="flex items-center gap-2 text-sm text-foreground">
            <Checkbox checked={mdpExigerCaractereSpecial} onCheckedChange={(v) => setMdpExigerCaractereSpecial(v === true)} />
            Exiger au moins un caractère spécial
          </label>
        </div>
        <Button className="w-fit cursor-pointer" disabled={enCoursMdp} onClick={enregistrerPolitiqueMdp}>
          {enCoursMdp ? "Enregistrement…" : "Enregistrer"}
        </Button>
      </Card>

      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Conservation des données personnelles</p>
      <Card className="max-w-xl gap-4 p-4">
        <p className="text-sm text-muted-foreground">
          Durée de conservation (11.3) au-delà de laquelle un abonné sans abonnement actif est anonymisé automatiquement par la tâche
          quotidienne (identité et coordonnées effacées, historique de facturation conservé) — 3 ans (1095 jours) par défaut.
        </p>
        <div>
          <Label htmlFor="parametres-conservation">Durée de conservation (jours)</Label>
          <Input
            id="parametres-conservation"
            type="number"
            min={1}
            value={dureeConservationDonnees}
            onChange={(e) => setDureeConservationDonnees(e.target.value)}
            className="mt-1 max-w-32"
          />
        </div>
        <Button className="w-fit cursor-pointer" disabled={enCoursConservation} onClick={enregistrerDureeConservation}>
          {enCoursConservation ? "Enregistrement…" : "Enregistrer"}
        </Button>
      </Card>

      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Sauvegarde et export des données</p>
      <Card className="max-w-xl gap-4 p-4">
        {peutSauvegarder ? (
          <>
            <p className="text-sm text-muted-foreground">
              Une sauvegarde automatique du fichier de données est effectuée chaque jour (conservation glissante sur 30 jours). Le bouton
              ci-dessous déclenche une sauvegarde immédiate et la télécharge.
            </p>
            <p className="text-sm text-muted-foreground">
              Le fichier ne contient ni la clé de chiffrement (<code>.encryption-key</code>), ni les photos SAV, ni le logo : copiez aussi le
              dossier de données en entier sur un support externe, sinon les identifiants des comptes streaming seront illisibles après une
              restauration sur un autre poste.
            </p>
            <Button variant="outline" className="w-fit cursor-pointer gap-2" disabled={exportEnCours} onClick={exporterDonnees}>
              <Download className="size-4" />
              {exportEnCours ? "Export en cours…" : "Exporter mes données"}
            </Button>

            {sauvegardes.length > 0 && (
              <div>
                <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Sauvegardes récentes</p>
                <ul className="space-y-1 text-sm text-muted-foreground">
                  {sauvegardes.slice(0, 5).map((s) => (
                    <li key={s.nomFichier} className="flex items-center justify-between gap-3">
                      <span>{formateurDateHeure.format(lireDateServeur(s.dateCreation))}</span>
                      <span className="tabular-nums">{formateurTaille(s.tailleOctets)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        ) : (
          <p className="text-sm text-muted-foreground">
            Une sauvegarde automatique du fichier de données est effectuée chaque jour (conservation glissante sur 30 jours). Seul un
            administrateur peut l'exporter ou consulter la liste des sauvegardes.
          </p>
        )}
      </Card>
    </div>
  );
}
