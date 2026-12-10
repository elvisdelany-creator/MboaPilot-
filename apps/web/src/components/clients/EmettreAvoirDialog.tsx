import { useEffect, useState } from "react";
import { toast } from "sonner";
import { ReceiptText } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { chargerLignesFacture, emettreAvoirRequete, ErreurAuthentification, type LigneFacture } from "@/lib/api";
import { numeroDeFacture, montantAvoirLigne } from "@mboapilot/shared";
import { useAuth } from "@/lib/auth-context";
import type { Facture } from "@/lib/types";

interface Props {
  facture: Pick<Facture, "idFacture"> | null;
  onFerme: () => void;
  onSucces: () => void;
}

const formateurFcfa = new Intl.NumberFormat("fr-FR");

type ModeRemboursement = "AUCUN" | "CASH" | "CHEQUE" | "VIREMENT" | "MOBILE_MONEY";
const LIBELLES_REMBOURSEMENT: Record<ModeRemboursement, string> = {
  AUCUN: "Pas de remboursement maintenant",
  CASH: "Rembourser en espèces",
  MOBILE_MONEY: "Rembourser par Mobile Money",
  CHEQUE: "Rembourser par chèque",
  VIREMENT: "Rembourser par virement",
};

// 6.4, 💡 Conseil d'architecte : une facture VALIDEE ne se corrige jamais
// directement — l'avoir crédite tout ou partie de ses lignes (facture de
// montant négatif, tracée). La restitution au stock est optionnelle : une
// simple correction tarifaire ne doit pas réintégrer un article détérioré ou
// déjà revendu.
export function EmettreAvoirDialog({ facture, onFerme, onSucces }: Props) {
  const { session, deconnecter } = useAuth();
  const token = session!.token;
  const utilisateur = session!.utilisateur;

  const [lignes, setLignes] = useState<LigneFacture[]>([]);
  const [selection, setSelection] = useState<Record<number, number>>({}); // idLigne -> quantité à créditer
  const [restituerStock, setRestituerStock] = useState(false);
  const [remboursement, setRemboursement] = useState<ModeRemboursement>("AUCUN");
  const [enCours, setEnCours] = useState(false);

  const [resilier, setResilier] = useState(false);

  useEffect(() => {
    if (!facture) {
      setLignes([]);
      setSelection({});
      setRestituerStock(false);
      setRemboursement("AUCUN");
      setResilier(false);
      return;
    }
    chargerLignesFacture(token, facture.idFacture)
      .then(setLignes)
      .catch((e) => {
        toast.error(e instanceof Error ? e.message : "Impossible de charger les lignes de la facture.");
        setLignes([]);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [facture, token]);

  function basculerLigne(ligne: LigneFacture, coche: boolean) {
    setSelection((s) => {
      const copie = { ...s };
      if (coche) copie[ligne.idLigne] = ligne.quantiteDisponible;
      else delete copie[ligne.idLigne];
      return copie;
    });
  }

  const lignesSelectionnees = Object.entries(selection).filter(([, q]) => q > 0);
  const total = lignesSelectionnees.reduce((somme, [idLigne, quantite]) => {
    const ligne = lignes.find((l) => l.idLigne === Number(idLigne));
    if (!ligne) return somme;
    // le même calcul que le serveur : ce qui est annoncé est exactement ce qui sera repris
    const quantiteDejaCreditee = ligne.quantite - ligne.quantiteDisponible;
    return somme + montantAvoirLigne({ ...ligne, quantiteDejaCreditee }, quantite);
  }, 0);

  // l'avoir reprend tout ce qui reste d'une vente qui a ouvert un abonnement : celui-ci reste actif tant qu'on ne le résilie pas. Une
  // correction partielle (prix, article rendu seul) ne pose pas la question
  const abonnementRecrute = lignes[0]?.abonnementRecrute ?? null;
  const proposeResiliation = abonnementRecrute !== null && lignesSelectionnees.length > 0 && lignes.every((l) => (selection[l.idLigne] ?? 0) === l.quantiteDisponible);

  async function confirmer() {
    if (!facture || lignesSelectionnees.length === 0) return;
    setEnCours(true);
    try {
      const resultat = await emettreAvoirRequete(token, facture.idFacture, {
        lignes: lignesSelectionnees.map(([idLigneOrigine, quantite]) => ({ idLigneOrigine: Number(idLigneOrigine), quantite })),
        restituerStock,
        userId: utilisateur.idUser,
        ...(remboursement !== "AUCUN" && { remboursement: { mode: remboursement } }),
        ...(proposeResiliation && resilier && { resilierAbonnement: true }),
      });
      const rembourse = resultat.montantRembourse > 0 ? `, dont ${formateurFcfa.format(resultat.montantRembourse)} FCFA remboursés` : "";
      const resilie = resultat.abonnementResilie !== null ? ` Abonnement n° ${resultat.abonnementResilie} résilié${resultat.commissionAnnulee ? ", commission CANAL+ annulée" : ""}.` : "";
      toast.success(`Avoir émis : ${formateurFcfa.format(resultat.montantTotal)} FCFA${rembourse}.${resilie}`);
      onSucces();
    } catch (erreur) {
      if (erreur instanceof ErreurAuthentification) {
        toast.error("Session expirée — veuillez vous reconnecter.");
        deconnecter();
        return;
      }
      toast.error(erreur instanceof Error ? erreur.message : "Échec de l'émission de l'avoir.");
    } finally {
      setEnCours(false);
    }
  }

  return (
    <Dialog open={facture !== null} onOpenChange={(v) => !v && onFerme()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Émettre un avoir</DialogTitle>
          <DialogDescription>
            Facture n° {facture && numeroDeFacture(facture)} — sélectionnez les lignes et quantités à créditer (6.4). Cette action est irréversible.
          </DialogDescription>
        </DialogHeader>

        <ul className="space-y-3">
          {lignes.map((ligne) => {
            const coche = ligne.idLigne in selection;
            return (
              <li key={ligne.idLigne} className="flex items-center gap-3">
                <Checkbox
                  id={`avoir-ligne-${ligne.idLigne}`}
                  checked={coche}
                  disabled={ligne.quantiteDisponible <= 0}
                  onCheckedChange={(v) => basculerLigne(ligne, v === true)}
                />
                <Label htmlFor={`avoir-ligne-${ligne.idLigne}`} className="flex-1 font-normal text-card-foreground">
                  {ligne.libelle}
                  <span className="ml-1 text-xs text-muted-foreground">
                    {/* une ligne remisée qui ne se divise pas juste s'affiche avec son total, jamais avec un prix unitaire arrondi */}
                    {ligne.prixApplique % ligne.quantite === 0
                      ? `(${ligne.quantite} × ${formateurFcfa.format(ligne.prixApplique / ligne.quantite)} FCFA)`
                      : `(${ligne.quantite} pour ${formateurFcfa.format(ligne.prixApplique)} FCFA)`}
                  </span>
                  {ligne.quantiteDisponible < ligne.quantite && (
                    <span className="ml-1 text-xs text-muted-foreground">
                      — {ligne.quantiteDisponible > 0 ? `${ligne.quantiteDisponible} encore à créditer` : "déjà intégralement crédité"}
                    </span>
                  )}
                </Label>
                <Input
                  type="number"
                  min={1}
                  max={ligne.quantiteDisponible}
                  aria-label={`Quantité à créditer — ${ligne.libelle}`}
                  disabled={!coche}
                  value={selection[ligne.idLigne] ?? ligne.quantiteDisponible}
                  onChange={(e) =>
                    setSelection((s) => ({ ...s, [ligne.idLigne]: Math.max(1, Math.min(Number(e.target.value), ligne.quantiteDisponible)) }))
                  }
                  className="h-9 w-20 tabular-nums"
                />
              </li>
            );
          })}
          {lignes.length === 0 && <p className="text-sm text-muted-foreground">Chargement des lignes…</p>}
        </ul>

        <div className="flex items-center gap-2">
          <Checkbox id="avoir-restituer-stock" checked={restituerStock} onCheckedChange={(v) => setRestituerStock(v === true)} />
          <Label htmlFor="avoir-restituer-stock" className="font-normal text-card-foreground">
            Restituer les articles au stock
          </Label>
        </div>

        <div>
          <Label htmlFor="avoir-remboursement">Remboursement du client</Label>
          <Select value={remboursement} onValueChange={(v) => setRemboursement(v as ModeRemboursement)}>
            <SelectTrigger id="avoir-remboursement" className="mt-1 w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(LIBELLES_REMBOURSEMENT) as ModeRemboursement[]).map((mode) => (
                <SelectItem key={mode} value={mode}>
                  {LIBELLES_REMBOURSEMENT[mode]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p className="mt-1 text-xs text-muted-foreground">
            Un remboursement s'enregistre avec l'avoir et se déduit de la caisse du jour. Sans remboursement, la somme reste affichée « à rembourser » au tableau de bord et sur la fiche du client.
          </p>
        </div>

        {proposeResiliation && (
          <div role="status" className="space-y-3 rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm text-card-foreground">
            <p>
              Cet avoir reprend toute la vente, mais l'abonnement n° {abonnementRecrute} reste actif et son numéro de série reste pris.
              {lignes[0]?.commissionEnCours && " La commission CANAL+ de ce recrutement reste due tant que l'abonnement n'est pas résilié."}
            </p>
            <div className="flex items-center gap-2">
              <Checkbox id="avoir-resilier" checked={resilier} onCheckedChange={(v) => setResilier(v === true)} />
              <Label htmlFor="avoir-resilier" className="font-normal text-card-foreground">
                Résilier aussi l'abonnement (définitif)
              </Label>
            </div>
          </div>
        )}

        <div className="flex items-center justify-between rounded-lg border border-border bg-muted/40 p-3 text-sm font-semibold">
          <span>Montant de l'avoir</span>
          <span className="tabular-nums text-destructive">-{formateurFcfa.format(total)} FCFA</span>
        </div>

        <DialogFooter>
          <Button variant="outline" className="cursor-pointer" onClick={onFerme}>
            Annuler
          </Button>
          <Button variant="destructive" className="cursor-pointer gap-2" disabled={enCours || lignesSelectionnees.length === 0} onClick={confirmer}>
            <ReceiptText className="size-4" />
            {enCours ? "Émission…" : "Émettre l'avoir"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
