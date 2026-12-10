import { Label } from "@/components/ui/label";

interface Props {
  id: string;
  valeur: "" | "M" | "MME";
  onChange: (valeur: "" | "M" | "MME") => void;
}

// « M. » ou « Mme » dans les messages envoyés au client ; facultative, jamais devinée d'après le prénom
export function ChampCivilite({ id, valeur, onChange }: Props) {
  return (
    <div>
      <Label htmlFor={id}>Civilité</Label>
      <select
        id={id}
        value={valeur}
        onChange={(e) => onChange(e.target.value as Props["valeur"])}
        className="mt-1 block h-11 w-full cursor-pointer rounded-md border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring md:h-9"
      >
        <option value="">Non précisée</option>
        <option value="M">M.</option>
        <option value="MME">Mme</option>
      </select>
    </div>
  );
}
