import { useEffect, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { definirNumeroDecodeurRequete, ErreurAuthentification } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";

export interface DecodeurCible {
  numeroAbonnement: number;
  numeroSerie: string; // "" quand aucun numéro n'est enregistré
}

interface Props {
  cible: DecodeurCible | null;
  onFerme: () => void;
  onSucces: () => void;
}

// 3.2.2, 7.1 : le numéro imprimé sur les factures se saisit ou se corrige ici, sans vente ; un appareil remplacé passe par l'échange
export function NumeroDecodeurDialog({ cible, onFerme, onSucces }: Props) {
  const { session, deconnecter } = useAuth();
  const token = session!.token;
  const [numero, setNumero] = useState("");
  const [enCours, setEnCours] = useState(false);

  useEffect(() => setNumero(cible?.numeroSerie ?? ""), [cible]);

  async function confirmer(evenement: FormEvent) {
    evenement.preventDefault();
    if (!cible || numero.trim() === "") return;
    setEnCours(true);
    try {
      const resultat = await definirNumeroDecodeurRequete(token, cible.numeroAbonnement, numero);
      toast.success(`Décodeur n° ${resultat.numeroSerie} enregistré sur l'abonnement n° ${cible.numeroAbonnement}.`);
      onSucces();
    } catch (erreur) {
      if (erreur instanceof ErreurAuthentification) {
        toast.error("Session expirée — veuillez vous reconnecter.");
        deconnecter();
        return;
      }
      toast.error(erreur instanceof Error ? erreur.message : "Échec de l'enregistrement du numéro.");
    } finally {
      setEnCours(false);
    }
  }

  return (
    <Dialog open={cible !== null} onOpenChange={(v) => !v && !enCours && onFerme()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Numéro du décodeur</DialogTitle>
          <DialogDescription>
            Abonnement n° {cible?.numeroAbonnement}. Rien n'est vendu ni sorti du stock : pour un appareil remplacé, utilisez « Échanger le matériel ».
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={confirmer} className="space-y-4">
          <div>
            <Label htmlFor="numero-decodeur">Numéro inscrit sur le décodeur</Label>
            <Input id="numero-decodeur" value={numero} maxLength={100} autoComplete="off" onChange={(e) => setNumero(e.target.value)} className="mt-1 h-11 text-base" />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" className="cursor-pointer" disabled={enCours} onClick={onFerme}>
              Retour
            </Button>
            <Button type="submit" className="cursor-pointer" disabled={enCours || numero.trim() === ""}>
              {enCours ? "Enregistrement…" : "Enregistrer"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
