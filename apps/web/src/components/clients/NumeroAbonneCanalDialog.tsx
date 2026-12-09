import { useEffect, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { definirNumeroAbonneCanalRequete, ErreurAuthentification } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";

export interface NumeroAbonneCanalCible {
  idAbonne: number;
  nomClient: string;
  numero: string; // "" quand CANAL+ n'a pas encore donné le numéro
}

interface Props {
  cible: NumeroAbonneCanalCible | null;
  onFerme: () => void;
  onSucces: () => void;
}

// le n° d'abonné est attribué par CANAL+ après le recrutement : unique et définitif. Il se saisit ici une fois reçu ; seule une faute de
// frappe se corrige ensuite, par un gérant ou un administrateur (le serveur le vérifie).
export function NumeroAbonneCanalDialog({ cible, onFerme, onSucces }: Props) {
  const { session, deconnecter } = useAuth();
  const token = session!.token;
  const [numero, setNumero] = useState("");
  const [enCours, setEnCours] = useState(false);
  const correction = (cible?.numero ?? "") !== "";

  useEffect(() => setNumero(cible?.numero ?? ""), [cible]);

  async function confirmer(evenement: FormEvent) {
    evenement.preventDefault();
    if (!cible || numero.trim() === "") return;
    setEnCours(true);
    try {
      const resultat = await definirNumeroAbonneCanalRequete(token, cible.idAbonne, numero);
      toast.success(`N° d'abonné CANAL+ ${resultat.numeroAbonneCanal} enregistré pour ${cible.nomClient}.`);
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
          <DialogTitle>N° d'abonné CANAL+</DialogTitle>
          <DialogDescription>
            {correction
              ? "Ce numéro ne change jamais chez CANAL+ : ne le corrigez que pour une faute de frappe. La correction est inscrite au journal."
              : `Numéro communiqué par CANAL+ après le recrutement de ${cible?.nomClient ?? "ce client"}. Il est unique et ne pourra plus être modifié depuis la caisse.`}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={confirmer} className="space-y-4">
          <div>
            <Label htmlFor="numero-abonne-canal">N° d'abonné CANAL+</Label>
            <Input
              id="numero-abonne-canal"
              value={numero}
              maxLength={30}
              autoComplete="off"
              onChange={(e) => setNumero(e.target.value)}
              placeholder="Ex. 15290946"
              className="mt-1 h-11 text-base tabular-nums"
            />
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
