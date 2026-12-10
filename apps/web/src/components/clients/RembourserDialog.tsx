import { numeroDeFacture } from "@mboapilot/shared";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Wallet } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ErreurAuthentification, rembourserFactureRequete, type ModeRemboursement } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";

export interface RemboursementCible {
  idFacture: number;
  montantARembourser: number;
}

interface Props {
  cible: RemboursementCible | null;
  onFerme: () => void;
  onSucces: () => void;
}

const formateurFcfa = new Intl.NumberFormat("fr-FR");
const LIBELLES: Record<ModeRemboursement, string> = { CASH: "Espèces", MOBILE_MONEY: "Mobile Money", CHEQUE: "Chèque", VIREMENT: "Virement" };

// 6.4 : l'argent dû au client après un avoir se rend aussi plus tard — en une ou plusieurs fois, jamais plus que le dû
export function RembourserDialog({ cible, onFerme, onSucces }: Props) {
  const { session, deconnecter } = useAuth();
  const token = session!.token;

  const [mode, setMode] = useState<ModeRemboursement>("CASH");
  const [montant, setMontant] = useState("");
  const [enCours, setEnCours] = useState(false);

  useEffect(() => {
    setMode("CASH");
    setMontant(cible ? String(cible.montantARembourser) : "");
  }, [cible]);

  const saisi = Number(montant);
  const valide = cible !== null && Number.isInteger(saisi) && saisi >= 1 && saisi <= cible.montantARembourser;

  async function confirmer() {
    if (!cible || !valide) return;
    setEnCours(true);
    try {
      const resultat = await rembourserFactureRequete(token, cible.idFacture, { mode, montant: saisi });
      toast.success(
        `${formateurFcfa.format(resultat.montantRembourse)} FCFA remboursés sur la facture n° ${numeroDeFacture(cible)}.${resultat.resteARembourser > 0 ? ` Reste à rembourser : ${formateurFcfa.format(resultat.resteARembourser)} FCFA.` : ""}`
      );
      onSucces();
    } catch (erreur) {
      if (erreur instanceof ErreurAuthentification) {
        toast.error("Session expirée — veuillez vous reconnecter.");
        deconnecter();
        return;
      }
      toast.error(erreur instanceof Error ? erreur.message : "Échec du remboursement.");
    } finally {
      setEnCours(false);
    }
  }

  return (
    <Dialog open={cible !== null} onOpenChange={(v) => !v && !enCours && onFerme()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Rembourser le client</DialogTitle>
          <DialogDescription>
            Facture n° {cible && numeroDeFacture(cible)} — {formateurFcfa.format(cible?.montantARembourser ?? 0)} FCFA à rembourser. La somme se déduit de la caisse du jour.
          </DialogDescription>
        </DialogHeader>

        <div>
          <Label htmlFor="remboursement-montant">Montant rendu (FCFA)</Label>
          <Input
            id="remboursement-montant"
            type="number"
            inputMode="numeric"
            min={1}
            max={cible?.montantARembourser}
            value={montant}
            onChange={(e) => setMontant(e.target.value)}
            aria-invalid={!valide}
            className="mt-1 h-11 text-base tabular-nums"
          />
          {cible !== null && saisi > cible.montantARembourser && <p className="mt-1 text-xs text-destructive">Ce montant dépasse ce qui est dû au client.</p>}
        </div>

        <div>
          <Label htmlFor="remboursement-mode">Moyen de remboursement</Label>
          <Select value={mode} onValueChange={(v) => setMode(v as ModeRemboursement)}>
            <SelectTrigger id="remboursement-mode" className="mt-1 w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(LIBELLES) as ModeRemboursement[]).map((m) => (
                <SelectItem key={m} value={m}>
                  {LIBELLES[m]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <DialogFooter>
          <Button variant="outline" className="cursor-pointer" disabled={enCours} onClick={onFerme}>
            Retour
          </Button>
          <Button className="cursor-pointer gap-2" disabled={enCours || !valide} onClick={confirmer}>
            <Wallet className="size-4" />
            {enCours ? "Remboursement…" : "Enregistrer le remboursement"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
