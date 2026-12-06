import { useEffect, useState } from "react";
import { toast } from "sonner";
import { erreurEmail, erreurSiteWeb, MESSAGE_FORME_TELEPHONE, telephoneValide } from "@mboapilot/shared";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { ErreurAuthentification, modifierSiteRequete } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import type { Site } from "@/lib/types";

interface Props {
  // boutique en cours de correction ; null = fenêtre fermée
  site: Site | null;
  onFerme: () => void;
  onSucces: () => void;
}

const VIDE = { nom: "", adresse: "", telephone: "", telephoneWhatsapp: "", email: "", siteWeb: "" };

// 8.7, 2.5.2 : l'administrateur corrige la fiche de n'importe quelle boutique, y compris celle où il ne travaille pas (nom et coordonnées
// imprimées sur ses tickets, numéros repris dans ses SMS de relance)
export function ModifierSiteDialog({ site, onFerme, onSucces }: Props) {
  const { session, deconnecter } = useAuth();
  const token = session!.token;
  const [saisie, setSaisie] = useState(VIDE);
  const [enCours, setEnCours] = useState(false);

  useEffect(() => {
    if (!site) return;
    setSaisie({
      nom: site.nom,
      adresse: site.adresse ?? "",
      telephone: site.telephone ?? "",
      telephoneWhatsapp: site.telephoneWhatsapp ?? "",
      email: site.email ?? "",
      siteWeb: site.siteWeb ?? "",
    });
  }, [site]);

  const rempli = (v: string) => v.trim() !== "";
  const erreurs = {
    telephone: rempli(saisie.telephone) && !telephoneValide(saisie.telephone) ? `Le téléphone ${MESSAGE_FORME_TELEPHONE}` : null,
    telephoneWhatsapp: rempli(saisie.telephoneWhatsapp) && !telephoneValide(saisie.telephoneWhatsapp) ? `Le numéro WhatsApp ${MESSAGE_FORME_TELEPHONE}` : null,
    email: rempli(saisie.email) ? erreurEmail(saisie.email) : null,
    siteWeb: rempli(saisie.siteWeb) ? erreurSiteWeb(saisie.siteWeb) : null,
  };
  const invalide = !rempli(saisie.nom) || Object.values(erreurs).some((e) => e !== null);

  async function valider() {
    if (!site || invalide) return;
    setEnCours(true);
    try {
      // un champ vidé efface la coordonnée, comme dans les paramètres de la boutique
      await modifierSiteRequete(token, site.idSite, {
        nom: saisie.nom.trim(),
        adresse: saisie.adresse.trim(),
        telephone: saisie.telephone.trim(),
        telephoneWhatsapp: saisie.telephoneWhatsapp.trim(),
        email: saisie.email.trim(),
        siteWeb: saisie.siteWeb.trim(),
      });
      toast.success(`Boutique « ${saisie.nom.trim()} » enregistrée.`);
      onSucces();
    } catch (erreur) {
      if (erreur instanceof ErreurAuthentification) {
        toast.error("Session expirée — veuillez vous reconnecter.");
        deconnecter();
        return;
      }
      toast.error(erreur instanceof Error ? erreur.message : "Échec de l'enregistrement de la boutique.");
    } finally {
      setEnCours(false);
    }
  }

  function champ(cle: keyof typeof VIDE, libelle: string, options: { type?: string; maxLength: number; erreur?: string | null }) {
    const id = `modifier-site-${cle}`;
    return (
      <div>
        <Label htmlFor={id}>{libelle}</Label>
        <Input
          id={id}
          type={options.type ?? "text"}
          maxLength={options.maxLength}
          value={saisie[cle]}
          onChange={(e) => setSaisie((s) => ({ ...s, [cle]: e.target.value }))}
          aria-invalid={options.erreur ? true : undefined}
          aria-describedby={options.erreur ? `${id}-erreur` : undefined}
          className="mt-1"
        />
        {options.erreur && (
          <p id={`${id}-erreur`} className="mt-1 text-xs text-destructive">
            {options.erreur}
          </p>
        )}
      </div>
    );
  }

  return (
    <Dialog open={site !== null} onOpenChange={(v) => !v && onFerme()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Modifier la boutique</DialogTitle>
          <DialogDescription>Ces coordonnées sont imprimées sur ses tickets et factures. Hormis le nom, les champs sont facultatifs.</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {champ("nom", "Nom", { maxLength: 100 })}
          {champ("adresse", "Adresse", { maxLength: 300 })}
          <div className="grid gap-4 sm:grid-cols-2">
            {champ("telephone", "Téléphone", { type: "tel", maxLength: 30, erreur: erreurs.telephone })}
            {champ("telephoneWhatsapp", "Téléphone WhatsApp", { type: "tel", maxLength: 30, erreur: erreurs.telephoneWhatsapp })}
          </div>
          {champ("email", "E-mail", { type: "email", maxLength: 254, erreur: erreurs.email })}
          {champ("siteWeb", "Site web", { maxLength: 200, erreur: erreurs.siteWeb })}
        </div>

        <DialogFooter>
          <Button variant="outline" className="cursor-pointer" onClick={onFerme}>
            Annuler
          </Button>
          <Button className="cursor-pointer" disabled={invalide || enCours} onClick={valider}>
            {enCours ? "Enregistrement…" : "Enregistrer"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
