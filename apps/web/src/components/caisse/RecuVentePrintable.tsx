import { useEffect, useState } from "react";
import { Printer, RotateCcw, X } from "lucide-react";
import { numeroDeFacture, construireUrlVerification, jourDouala, lignesContactBoutique, lignesReperes, lireDateServeur, promoAAfficher } from "@mboapilot/shared";
import { chargerReperesFacture } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { QrCode } from "@/components/ui/qr-code";
import { cn } from "@/lib/utils";
import { useFormatImpression } from "./format-impression";
import { useImagePromo } from "./use-image-promo";
import { FeuilleA5x2, SelecteurFormatImpression, libelleTauxTva, type DocumentA5 } from "./impression-a5x2";
import type { InfosEntreprise } from "@/lib/types";

export interface LigneRecu {
  libelle: string;
  montant: number;
}

export interface RecuVente {
  operation: "Recrutement" | "Réabonnement" | "Vente";
  numeroAbonnement: number | null;
  lignes: LigneRecu[];
  total: number;
  // 3.2.3, 6.1, 8.8 : montant de taxe déjà figé sur la facture au moment de
  // sa création (jamais recalculé ici avec le taux courant, qui peut avoir
  // changé depuis) — 0 si aucune taxe n'était configurée
  montantTaxe: number;
  modePaiement: "CASH" | "CHEQUE" | "VIREMENT" | "MOBILE_MONEY";
  montantEncaisse: number;
  dateHeure: string;
  // 13.1 : "QR code de vérification sur factures et tickets" — identifiant
  // et jeton de la facture réellement créée, pour construire l'URL publique
  idFacture: number;
  numeroFacture?: string;
  jetonVerification: string;
  // client rattaché à la vente (imprimé sur la facture) ; absent pour une vente comptoir sans client
  nomClient?: string;
  // 6.4 (règle 2) : une facture BROUILLON (aucun encaissement) ne s'imprime ni ne se transmet jamais
  statutFacture: "BROUILLON" | "VALIDEE";
  // réimpression : chaque paiement de la facture (acompte puis solde) ; absent à la caisse, où le reçu n'a qu'un paiement
  paiements?: { mode: "CASH" | "CHEQUE" | "VIREMENT" | "MOBILE_MONEY"; montant: number; dateHeure: string }[];
  // réimpression : ce qui a changé depuis la vente, calculé par le serveur
  avoirs?: { idFacture: number; numeroFacture?: string; dateHeure: string; montant: number }[];
  rembourse?: number;
  soldeDu?: number;
}

interface Props {
  infosEntreprise: InfosEntreprise | null;
  // 3.2.1, 13.2 : logo de l'entreprise, déjà résolu en URL locale (blob) par
  // l'appelant — l'endpoint qui le sert exige une authentification Bearer
  logoUrl: string | null;
  recu: RecuVente;
  // appelé par le premier bouton : « Nouvelle vente » à la caisse, « Fermer » pour un duplicata
  onNouvelleVente: () => void;
  // réimpression d'un reçu passé : mention DUPLICATA (date de réimpression) pour qu'une copie ne passe pas pour l'original
  duplicata?: { reimprimeLe: string };
}

const formateurFcfa = new Intl.NumberFormat("fr-FR");
const formateurDateHeure = new Intl.DateTimeFormat("fr-FR", { dateStyle: "short", timeStyle: "short" });
const formateurDateCourte = new Intl.DateTimeFormat("fr-FR", { dateStyle: "short" });
// « Espèces », ou « Espèces, Mobile Money » si la facture a été réglée de plusieurs façons
function payePar(recu: { modePaiement: keyof typeof LIBELLE_MODE_PAIEMENT; paiements?: { mode: keyof typeof LIBELLE_MODE_PAIEMENT }[] }): string {
  const modes = recu.paiements && recu.paiements.length > 0 ? recu.paiements.map((p) => p.mode) : [recu.modePaiement];
  return [...new Set(modes)].map((m) => LIBELLE_MODE_PAIEMENT[m]).join(", ");
}

const LIBELLE_MODE_PAIEMENT: Record<"CASH" | "CHEQUE" | "VIREMENT" | "MOBILE_MONEY", string> = {
  CASH: "Comptant",
  CHEQUE: "Chèque",
  VIREMENT: "Virement bancaire",
  MOBILE_MONEY: "Mobile Money",
};

// 6.7, 9.2 : ticket de caisse — édité immédiatement au comptoir après
// encaissement. Mise en page pensée pour une imprimante thermique 80mm
// (window.print(), comme l'export PDF de la fiche 360°, 8.1) mais lisible à
// l'écran en attendant l'intégration matérielle.
export function RecuVentePrintable({ infosEntreprise, logoUrl, recu, onNouvelleVente, duplicata }: Props) {
  const [format, changerFormat] = useFormatImpression();
  const token = useAuth().session!.token;
  // n° abonné, décodeur et échéance viennent du serveur ; null tant qu'ils ne sont pas arrivés, pour ne pas imprimer une facture sans eux
  const [reperes, setReperes] = useState<string[] | null>(null);
  const imprimable = recu.statutFacture === "VALIDEE";
  useEffect(() => {
    setReperes(null);
    if (!imprimable) return;
    let abandon = false;
    chargerReperesFacture(token, recu.idFacture)
      .then((r) => !abandon && setReperes(lignesReperes(r, { duplicata: !!duplicata })))
      // l'impression reste possible sans eux : la vente est faite, le client attend son ticket
      .catch(() => !abandon && setReperes([]));
    return () => {
      abandon = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, recu.idFacture, imprimable]);
  const imagePromo = useImagePromo(infosEntreprise);
  const promo = promoAAfficher(infosEntreprise?.entreprise.messagePromo, infosEntreprise?.entreprise.promoJusquau, jourDouala());
  // un duplicata ne connaît pas la monnaie rendue (le paiement enregistré ne la dit pas) : il ne l'invente pas
  const monnaieRendue = !duplicata && recu.modePaiement === "CASH" ? Math.max(0, recu.montantEncaisse - recu.total) : 0;
  // un duplicata tient compte des avoirs et des remboursements intervenus depuis la vente : le serveur dit ce qui reste dû
  const soldeDu = recu.soldeDu ?? Math.max(0, recu.total - recu.montantEncaisse);
  const ajustements = [
    ...(recu.avoirs ?? []).map((a) => ({ libelle: `Avoir n° ${numeroDeFacture(a)} — ${formateurDateCourte.format(lireDateServeur(a.dateHeure))}`, montant: a.montant })),
    ...(recu.rembourse ? [{ libelle: "Remboursé", montant: recu.rembourse }] : []),
  ];

  // 3.2.3, 6.1, 8.8 : "porte le total, la TVA/taxes le cas échéant" — montant
  // figé sur la facture à sa création, jamais recalculé ici avec le taux
  // courant (qui peut avoir changé depuis l'émission de ce ticket)
  const { montantTaxe } = recu;
  const adressePublique = infosEntreprise?.entreprise.adressePubliqueVerification ?? null;
  const montantHT = recu.total - montantTaxe;
  const taxeApplicable = montantTaxe !== 0;

  if (recu.statutFacture === "BROUILLON") {
    return (
      <div className="flex h-dvh flex-col items-center justify-center bg-background p-6">
        <div className="w-full max-w-sm space-y-3 rounded-lg border border-border bg-card p-6 text-card-foreground">
          <h2 className="font-heading text-lg font-semibold">Vente enregistrée, en attente d'encaissement</h2>
          <p className="text-sm">
            {recu.operation} — facture n° {numeroDeFacture(recu)} : {formateurFcfa.format(recu.total)} {infosEntreprise?.entreprise.devise ?? "FCFA"} restent dus.
          </p>
          <p className="text-sm text-muted-foreground">
            Une facture sans encaissement ne s'imprime pas et ne se transmet pas au client. Le ticket sera disponible dès le premier encaissement, même partiel.
          </p>
          <Button autoFocus className="cursor-pointer gap-2" onClick={onNouvelleVente}>
            <RotateCcw className="size-4" />
            Nouvelle vente
          </Button>
        </div>
      </div>
    );
  }

  const a5 = format === "A5X2";
  const devise = infosEntreprise?.entreprise.devise ?? "FCFA";
  const documentA5: DocumentA5 = {
    titre: "Facture",
    numero: `N° ${numeroDeFacture(recu)}`,
    date: `${duplicata ? "Vente du " : ""}${formateurDateHeure.format(lireDateServeur(recu.dateHeure))}`,
    client: recu.nomClient,
    operation: recu.numeroAbonnement !== null ? `${recu.operation} — abonnement n° ${recu.numeroAbonnement}` : recu.operation,
    reperes: reperes ?? [],
    promo,
    imagePromo,
    bandeau: duplicata
      ? { titre: "DUPLICATA", detail: `Réimprimé le ${formateurDateHeure.format(lireDateServeur(duplicata.reimprimeLe))} — ne remplace pas l'original` }
      : undefined,
    lignes: recu.lignes,
    payePar: payePar(recu),
    tva: taxeApplicable
      ? { applicable: true, ht: montantHT, taxe: montantTaxe, tauxLibelle: libelleTauxTva(infosEntreprise?.entreprise.tauxTva ?? null) }
      : { applicable: false, mentionNonApplicable: !infosEntreprise?.entreprise.tauxTva },
    libelleTotal: `Total${taxeApplicable ? " TTC" : ""}`,
    total: recu.total,
    devise,
    reglements:
      recu.paiements
        ? recu.paiements.map((p) => ({
            libelle: `${LIBELLE_MODE_PAIEMENT[p.mode]}${recu.paiements!.length > 1 ? ` — ${formateurDateCourte.format(lireDateServeur(p.dateHeure))}` : ""}`,
            montant: p.montant,
          }))
        : [{ libelle: LIBELLE_MODE_PAIEMENT[recu.modePaiement], montant: recu.montantEncaisse }],
    soldes: [
      ...ajustements,
      ...(monnaieRendue > 0 ? [{ libelle: "Monnaie rendue", montant: monnaieRendue }] : []),
      ...(soldeDu > 0 ? [{ libelle: "Solde restant dû", montant: soldeDu, gras: true }] : []),
    ],
    qr: adressePublique ? construireUrlVerification(adressePublique, recu.idFacture, recu.jetonVerification) : undefined,
    mentions: infosEntreprise?.entreprise.mentionsLegales || "Merci de votre confiance.",
  };

  return (
    <div
      className={cn(
        "flex h-dvh flex-col items-center overflow-y-auto bg-background p-6",
        // en A5 × 2, la feuille occupe toute la page imprimée : plus de hauteur d'écran ni de marge autour
        a5 && "print:block print:h-auto print:overflow-visible print:bg-white print:p-0",
      )}
    >
      <style>{`@media print { .no-print { display: none !important; } body { background: white; } }`}</style>

      {a5 && <FeuilleA5x2 infosEntreprise={infosEntreprise} logoUrl={logoUrl} document={documentA5} />}

      <div className={cn("w-full max-w-xs space-y-3 border border-border bg-card p-4 font-mono text-sm text-card-foreground print:border-none", a5 && "hidden")}>
        <div className="text-center">
          {logoUrl && <img src={logoUrl} alt="" className="mx-auto mb-1 max-h-12 object-contain" />}
          <p className="font-semibold">{infosEntreprise?.entreprise.nom ?? "—"}</p>
          <p className="text-xs text-muted-foreground">{infosEntreprise?.site.nom}</p>
          {infosEntreprise?.site.adresse && <p className="text-xs text-muted-foreground">{infosEntreprise.site.adresse}</p>}
          {lignesContactBoutique(infosEntreprise?.site ?? {}).map((ligne) => (
            <p key={ligne} className="text-xs text-muted-foreground">{ligne}</p>
          ))}
        </div>

        <Separator />

        {duplicata && (
          <div role="note" className="border-2 border-foreground py-1 text-center">
            <p className="text-sm font-bold tracking-widest">DUPLICATA</p>
            <p className="text-[10px]">Réimprimé le {formateurDateHeure.format(lireDateServeur(duplicata.reimprimeLe))} — ne remplace pas l'original</p>
          </div>
        )}

        <p className="text-xs">{duplicata ? "Vente du " : ""}{formateurDateHeure.format(lireDateServeur(recu.dateHeure))}</p>
        <p className="text-xs font-semibold">Facture N° {numeroDeFacture(recu)}</p>
        {recu.nomClient && <p className="text-xs">Client : {recu.nomClient}</p>}
        <p className="text-xs">{recu.numeroAbonnement !== null ? `${recu.operation} — abonnement n° ${recu.numeroAbonnement}` : recu.operation}</p>
        {reperes?.map((repere) => (
          <p key={repere} className="text-xs font-medium">{repere}</p>
        ))}

        <Separator />

        <ul className="space-y-1">
          {recu.lignes.map((l, i) => (
            <li key={i} className="flex items-center justify-between gap-2">
              <span>{l.libelle}</span>
              <span className="tabular-nums">{formateurFcfa.format(l.montant)}</span>
            </li>
          ))}
        </ul>

        <Separator />

        {taxeApplicable && (
          <>
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>Total HT</span>
              <span className="tabular-nums">{formateurFcfa.format(montantHT)}</span>
            </div>
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>dont TVA</span>
              <span className="tabular-nums">{formateurFcfa.format(montantTaxe)}</span>
            </div>
          </>
        )}
        <div className="flex items-center justify-between font-semibold">
          <span>TOTAL{taxeApplicable ? " TTC" : ""}</span>
          <span className="tabular-nums">{formateurFcfa.format(recu.total)} {infosEntreprise?.entreprise.devise ?? "FCFA"}</span>
        </div>
        {recu.paiements ? (
          recu.paiements.map((p, i) => (
            <div key={i} className="flex items-center justify-between text-xs">
              <span>
                {LIBELLE_MODE_PAIEMENT[p.mode]}
                {recu.paiements!.length > 1 ? ` — ${formateurDateCourte.format(lireDateServeur(p.dateHeure))}` : ""}
              </span>
              <span className="tabular-nums">{formateurFcfa.format(p.montant)}</span>
            </div>
          ))
        ) : (
          <div className="flex items-center justify-between text-xs">
            <span>{LIBELLE_MODE_PAIEMENT[recu.modePaiement]}</span>
            <span className="tabular-nums">{formateurFcfa.format(recu.montantEncaisse)}</span>
          </div>
        )}
        {ajustements.map((a) => (
          <div key={a.libelle} className="flex items-center justify-between gap-2 text-xs">
            <span>{a.libelle}</span>
            <span className="tabular-nums">{formateurFcfa.format(a.montant)}</span>
          </div>
        ))}
        {monnaieRendue > 0 && (
          <div className="flex items-center justify-between text-xs">
            <span>Monnaie rendue</span>
            <span className="tabular-nums">{formateurFcfa.format(monnaieRendue)}</span>
          </div>
        )}
        {soldeDu > 0 && (
          <div className="flex items-center justify-between text-xs font-medium">
            <span>Solde restant dû</span>
            <span className="tabular-nums">{formateurFcfa.format(soldeDu)}</span>
          </div>
        )}

        <Separator />

        {/* 13.1 : le QR mène à l'adresse PUBLIQUE de la boutique (Paramètres) ; sans elle, un lien « localhost » serait
            mort sur le téléphone du client : aucun QR n'est alors imprimé */}
        {adressePublique && (
          <>
            <div className="flex flex-col items-center gap-1">
              <QrCode valeur={construireUrlVerification(adressePublique, recu.idFacture, recu.jetonVerification)} taille={80} />
              <p className="text-[10px] text-muted-foreground">Scanner pour vérifier ce document</p>
            </div>

            <Separator />
          </>
        )}

        {imagePromo && <img src={imagePromo} alt="Promotion en cours" className="mx-auto max-h-40 w-full object-contain" />}
        {promo && <p className="whitespace-pre-line break-words border border-foreground px-2 py-1.5 text-center text-xs font-semibold">{promo}</p>}

        <p className="text-center text-xs text-muted-foreground">{infosEntreprise?.entreprise.mentionsLegales || "Merci de votre confiance."}</p>
      </div>

      <div className="no-print mt-6 flex flex-wrap items-center justify-center gap-2">
        {/* le focus arrive ici une fois la vente encaissée (au clavier : Entrée pour la suivante, au lieu de refaire le tour de la page) */}
        <Button autoFocus variant="outline" className="cursor-pointer gap-2" onClick={onNouvelleVente}>
          {duplicata ? <X className="size-4" /> : <RotateCcw className="size-4" />}
          {duplicata ? "Fermer" : "Nouvelle vente"}
        </Button>
        <SelecteurFormatImpression format={format} onChange={changerFormat} />
        <Button className="cursor-pointer gap-2" disabled={reperes === null || imagePromo === undefined} onClick={() => window.print()}>
          <Printer className="size-4" />
          {duplicata ? "Imprimer le duplicata" : a5 ? "Imprimer la facture" : "Imprimer le ticket"}
        </Button>
      </div>
    </div>
  );
}
