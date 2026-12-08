import { useEffect, useState } from "react";
import { jourDouala, promoEnCours } from "@mboapilot/shared";
import { chargerUrlImagePromo } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import type { InfosEntreprise } from "@/lib/types";

// image publicitaire à imprimer aujourd'hui : undefined tant qu'elle se charge (ne pas imprimer sans elle), null s'il n'y en a pas
export function useImagePromo(infosEntreprise: InfosEntreprise | null): string | null | undefined {
  const token = useAuth().session!.token;
  const attendue = !!infosEntreprise?.entreprise.imagePromo && promoEnCours(infosEntreprise.entreprise.promoJusquau, jourDouala());
  const [url, setUrl] = useState<string | null | undefined>(undefined);

  useEffect(() => {
    if (!attendue) return;
    setUrl(undefined);
    let abandon = false;
    let creee: string | null = null;
    chargerUrlImagePromo(token)
      .then((u) => {
        creee = u;
        if (!abandon) setUrl(u);
      })
      .catch(() => !abandon && setUrl(null));
    return () => {
      abandon = true;
      if (creee) URL.revokeObjectURL(creee);
    };
  }, [token, attendue, infosEntreprise?.entreprise.imagePromo]);

  return attendue ? url : null;
}
