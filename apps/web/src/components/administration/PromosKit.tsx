import { useEffect, useState } from "react";
import { toast } from "sonner";
import { jourDouala } from "@mboapilot/shared";
import { chargerPromosKit, definirPromoKitRequete, supprimerPromoKitRequete, ErreurAuthentification, type PromoKit } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { Formule } from "@/lib/types";

const formateurFcfa = new Intl.NumberFormat("fr-FR");
const jourLisible = (jour: string) => jour.split("-").reverse().join("/");
const etatPromo = (p: PromoKit, aujourdHui: string) => (p.dateFin < aujourdHui ? "terminée" : p.dateDebut > aujourdHui ? "à venir" : "en cours");

interface Props {
  idKit: number;
  libelleKit: string;
  formules: Formule[];
  onChange: () => void;
}

// promotion sur le matériel d'un kit : la formule reste au tarif normal, le matériel est vendu moins cher pendant la période
export function PromosKit({ idKit, libelleKit, formules, onChange }: Props) {
  const { session, deconnecter } = useAuth();
  const token = session!.token;
  const [promos, setPromos] = useState<PromoKit[]>([]);
  const [idFormule, setIdFormule] = useState("");
  const [prix, setPrix] = useState("");
  const [debut, setDebut] = useState("");
  const [fin, setFin] = useState("");
  const [enCours, setEnCours] = useState(false);

  function gererErreur(erreur: unknown, messageParDefaut: string) {
    if (erreur instanceof ErreurAuthentification) {
      toast.error("Session expirée — veuillez vous reconnecter.");
      deconnecter();
      return;
    }
    toast.error(erreur instanceof Error ? erreur.message : messageParDefaut);
  }

  function recharger() {
    chargerPromosKit(token, idKit)
      .then(setPromos)
      .catch((e) => gererErreur(e, "Impossible de charger les promotions."));
  }

  useEffect(recharger, [token, idKit]);

  async function enregistrer() {
    setEnCours(true);
    try {
      await definirPromoKitRequete(token, { idKit, idFormule: Number(idFormule), prixMateriel: Number(prix), dateDebut: debut, dateFin: fin });
      toast.success("Promotion enregistrée.");
      setIdFormule("");
      setPrix("");
      setDebut("");
      setFin("");
      recharger();
      onChange();
    } catch (erreur) {
      gererErreur(erreur, "Échec de l'enregistrement de la promotion.");
    } finally {
      setEnCours(false);
    }
  }

  async function retirer(idFormuleRetiree: number) {
    try {
      await supprimerPromoKitRequete(token, idKit, idFormuleRetiree);
      recharger();
      onChange();
    } catch (erreur) {
      gererErreur(erreur, "Échec du retrait de la promotion.");
    }
  }

  const aujourdHui = jourDouala();
  const champ = (nom: string) => `promo-${idKit}-${nom}`;

  return (
    <div className="space-y-1.5 border-t border-border pt-2">
      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Promotion sur le matériel</p>
      {promos.map((p) => (
        <div key={p.idFormule} className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>
            {formules.find((f) => f.idFormule === p.idFormule)?.libelle ?? "Formule désactivée"} — matériel à {formateurFcfa.format(p.prixMateriel)} FCFA du{" "}
            {jourLisible(p.dateDebut)} au {jourLisible(p.dateFin)} · <span className="font-medium text-card-foreground">{etatPromo(p, aujourdHui)}</span>
          </span>
          <Button variant="ghost" size="sm" className="h-6 cursor-pointer px-2" onClick={() => retirer(p.idFormule)}>
            Retirer
          </Button>
        </div>
      ))}
      <div className="flex flex-wrap items-end gap-2">
        <Select value={idFormule} onValueChange={setIdFormule}>
          <SelectTrigger className="h-8 min-w-32 flex-1 text-xs" aria-label={`Formule en promotion pour ${libelleKit}`}>
            <SelectValue placeholder="Formule…" />
          </SelectTrigger>
          <SelectContent>
            {formules.map((f) => (
              <SelectItem key={f.idFormule} value={String(f.idFormule)}>
                {f.libelle}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Input type="number" min={0} value={prix} onChange={(e) => setPrix(e.target.value)} placeholder="Prix promo" aria-label={`Prix promotionnel du matériel de ${libelleKit}`} className="h-8 w-28 text-xs" />
        <div className="flex items-center gap-1">
          <Label htmlFor={champ("debut")} className="text-xs font-normal text-muted-foreground">
            du
          </Label>
          <Input id={champ("debut")} type="date" value={debut} onChange={(e) => setDebut(e.target.value)} className="h-8 w-36 text-xs" />
          <Label htmlFor={champ("fin")} className="text-xs font-normal text-muted-foreground">
            au
          </Label>
          <Input id={champ("fin")} type="date" value={fin} onChange={(e) => setFin(e.target.value)} className="h-8 w-36 text-xs" />
        </div>
        <Button variant="outline" size="sm" className="h-8 cursor-pointer px-2 text-xs" disabled={!idFormule || prix === "" || !debut || !fin || enCours} onClick={enregistrer}>
          Enregistrer
        </Button>
      </div>
    </div>
  );
}
