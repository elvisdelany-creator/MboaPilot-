import { useCallback, useEffect, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { numeroDeFacture, lireDateServeur } from "@mboapilot/shared";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { EmettreAvoirDialog } from "@/components/clients/EmettreAvoirDialog";
import { AnnulerPaiementDialog } from "@/components/clients/AnnulerPaiementDialog";
import { RembourserDialog, type RemboursementCible } from "@/components/clients/RembourserDialog";
import { chargerARembourser, chargerVentesSansClient, ErreurAuthentification, type FactureARembourser, type VenteSansClient } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import type { Paiement } from "@/lib/types";

const formateurFcfa = new Intl.NumberFormat("fr-FR");
const formateurDate = new Intl.DateTimeFormat("fr-FR", { dateStyle: "short" });
const LIBELLE_MODE: Record<Paiement["mode"], string> = { CASH: "Comptant", CHEQUE: "Chèque", VIREMENT: "Virement", MOBILE_MONEY: "Mobile Money" };

interface Props {
  // une correction change les chiffres du tableau de bord (encaissements, ventes sans encaissement)
  onModification: () => void;
}

// 6.4 : corrections réservées à l'encadrement qu'aucune fiche client ne porte en entier — l'argent encore dû à des clients, et les ventes
// du comptoir faites sans client
export function CorrectionsVentes({ onModification }: Props) {
  const { session, deconnecter } = useAuth();
  const token = session!.token;

  const [aRembourser, setARembourser] = useState<FactureARembourser[]>([]);
  const [ventes, setVentes] = useState<VenteSansClient[]>([]);
  // numéro saisi, puis numéro réellement cherché ("" : les ventes récentes)
  const [saisie, setSaisie] = useState("");
  const [recherche, setRecherche] = useState("");
  const [remboursement, setRemboursement] = useState<RemboursementCible | null>(null);
  const [avoirCible, setAvoirCible] = useState<{ idFacture: number } | null>(null);
  const [paiementCible, setPaiementCible] = useState<Paiement | null>(null);

  const charger = useCallback(() => {
    const echec = (erreur: unknown) => {
      if (erreur instanceof ErreurAuthentification) {
        deconnecter();
        return;
      }
      toast.error(erreur instanceof Error ? erreur.message : "Impossible de charger les ventes à corriger.");
    };
    chargerARembourser(token).then(setARembourser).catch(echec);
    chargerVentesSansClient(token, recherche).then(setVentes).catch(echec);
  }, [token, recherche, deconnecter]);

  useEffect(charger, [charger]);

  function corrigee() {
    setRemboursement(null);
    setAvoirCible(null);
    setPaiementCible(null);
    charger();
    onModification();
  }

  function chercher(evenement: FormEvent) {
    evenement.preventDefault();
    setRecherche(saisie.trim());
  }

  return (
    <>
      {aRembourser.length > 0 && (
        <div className="mb-8">
          <h2 className="font-heading text-lg font-semibold text-foreground">À rembourser ({aRembourser.length})</h2>
          <p className="mb-3 text-sm text-muted-foreground">Un avoir a été émis et le client avait déjà payé : cet argent lui est encore dû.</p>
          <ul className="space-y-2">
            {aRembourser.map((f) => (
              <li key={f.idFacture}>
                <Card className="flex-row flex-wrap items-center justify-between gap-3 p-3">
                  <div>
                    <p className="font-medium text-card-foreground">
                      {formateurFcfa.format(f.montantARembourser)} FCFA · {f.client ?? "sans client"}
                    </p>
                    <p className="text-sm text-muted-foreground">
                      Facture n° {numeroDeFacture(f)} du {formateurDate.format(lireDateServeur(f.dateCreation))}
                    </p>
                  </div>
                  <Button variant="outline" size="sm" className="cursor-pointer" onClick={() => setRemboursement(f)}>
                    Rembourser
                  </Button>
                </Card>
              </li>
            ))}
          </ul>
        </div>
      )}

      {(ventes.length > 0 || recherche !== "") && (
        <div className="mb-8">
          <h2 className="font-heading text-lg font-semibold text-foreground">Ventes sans client</h2>
          <p className="mb-3 text-sm text-muted-foreground">
            Ventes du comptoir encaissées, à corriger d'ici ; celles d'un client se corrigent depuis sa fiche. Les plus récentes sont affichées, une plus ancienne se retrouve par le numéro porté sur son reçu.
          </p>
          <form onSubmit={chercher} className="mb-3 flex flex-wrap gap-2">
            <Input type="text" inputMode="text" maxLength={20} value={saisie} onChange={(e) => setSaisie(e.target.value)} placeholder="N° de facture (1226-1)" aria-label="Numéro de facture" className="h-9 w-44 tabular-nums" />
            <Button type="submit" variant="outline" size="sm" className="h-9 cursor-pointer">
              Chercher
            </Button>
            {recherche !== "" && (
              <Button type="button" variant="link" size="sm" className="h-9 cursor-pointer" onClick={() => { setSaisie(""); setRecherche(""); }}>
                Voir les récentes
              </Button>
            )}
          </form>
          {ventes.length === 0 && <p className="text-sm text-muted-foreground">Aucune vente encaissée sans client sous le n° {recherche}.</p>}
          <ul className="space-y-2">
            {ventes.map((v) => {
              const annules = new Set(v.paiements.map((p) => p.annulationDe));
              return (
                <li key={v.idFacture}>
                  <Card className="gap-1.5 p-3">
                    <p className="font-medium text-card-foreground">
                      Facture n° {numeroDeFacture(v)} · {formateurFcfa.format(v.montantTotal)} FCFA
                      {v.montantAvoirs < 0 && ` · avoirs ${formateurFcfa.format(v.montantAvoirs)} FCFA`}
                    </p>
                    <p className="text-sm text-muted-foreground">
                      {formateurDate.format(lireDateServeur(v.dateCreation))} · {v.lignes.map((l) => `${l.quantite} × ${l.libelle}`).join(", ")}
                    </p>
                    {v.paiements.map((p) => (
                      <div key={p.idPaiement} className="flex items-center justify-between gap-2 pl-3">
                        <p className="text-xs text-muted-foreground">
                          {p.annulationDe !== null ? "Annulation — " : p.montant < 0 && "Remboursement — "}
                          {LIBELLE_MODE[p.mode]} — {formateurFcfa.format(p.montant)} FCFA{annules.has(p.idPaiement) && " (annulé)"}
                        </p>
                        {p.annulationDe === null && !annules.has(p.idPaiement) && p.montant > 0 && (
                          <button type="button" className="inline-flex h-8 cursor-pointer items-center px-2 text-xs text-muted-foreground underline-offset-2 hover:text-destructive hover:underline" onClick={() => setPaiementCible(p)}>
                            Annuler l'encaissement
                          </button>
                        )}
                      </div>
                    ))}
                    <Button variant="outline" size="sm" className="w-fit cursor-pointer text-xs" onClick={() => setAvoirCible({ idFacture: v.idFacture })}>
                      Émettre un avoir
                    </Button>
                  </Card>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      <RembourserDialog cible={remboursement} onFerme={() => setRemboursement(null)} onSucces={corrigee} />
      <EmettreAvoirDialog facture={avoirCible} onFerme={() => setAvoirCible(null)} onSucces={corrigee} />
      <AnnulerPaiementDialog paiement={paiementCible} onFerme={() => setPaiementCible(null)} onSucces={corrigee} />
    </>
  );
}
