import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import type { Site } from "@/lib/types";

interface Props {
  // boutique dont la désactivation est demandée ; null = fenêtre fermée
  site: Site | null;
  nombreComptes: number;
  onFerme: () => void;
  onConfirme: (site: Site) => void;
}

// 2.5.2 : désactiver une boutique arrête le travail de toute une équipe — dit avant, jamais d'un seul clic
export function DesactiverSiteDialog({ site, nombreComptes, onFerme, onConfirme }: Props) {
  const comptes = nombreComptes === 0 ? "Aucun compte n'y est rattaché." : nombreComptes === 1 ? "Son compte ne pourra plus se connecter." : `Ses ${nombreComptes} comptes ne pourront plus se connecter.`;
  return (
    <Dialog open={site !== null} onOpenChange={(v) => !v && onFerme()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Désactiver la boutique « {site?.nom} » ?</DialogTitle>
          <DialogDescription>
            {comptes} Plus rien ne pourra y être vendu. Rien n'est supprimé : vous pourrez la réactiver.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" className="cursor-pointer" onClick={onFerme}>
            Annuler
          </Button>
          <Button variant="destructive" className="cursor-pointer" onClick={() => site && onConfirme(site)}>
            Désactiver la boutique
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
