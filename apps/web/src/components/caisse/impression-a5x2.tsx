import { lignesContactBoutique, montantEnLettres } from "@mboapilot/shared";
import { QrCode } from "@/components/ui/qr-code";
import { cn } from "@/lib/utils";
import type { InfosEntreprise } from "@/lib/types";
import type { FormatImpression } from "./format-impression";

const OPTIONS_FORMAT: { valeur: FormatImpression; libelle: string }[] = [
  { valeur: "TICKET", libelle: "Ticket 80 mm" },
  { valeur: "A5X2", libelle: "A5 × 2" },
];

export function SelecteurFormatImpression({ format, onChange }: { format: FormatImpression; onChange: (format: FormatImpression) => void }) {
  return (
    <div role="radiogroup" aria-label="Format d'impression" className="inline-flex rounded-md border border-border p-0.5">
      {OPTIONS_FORMAT.map((option) => {
        const actif = format === option.valeur;
        return (
          <button
            key={option.valeur}
            type="button"
            role="radio"
            aria-checked={actif}
            onClick={() => onChange(option.valeur)}
            className={cn(
              "min-h-11 cursor-pointer rounded px-3 md:min-h-9 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
              actif ? "bg-primary text-primary-foreground" : "text-foreground hover:bg-muted",
            )}
          >
            {option.libelle}
          </button>
        );
      })}
    </div>
  );
}

export interface LigneMontantA5 {
  libelle: string;
  montant: number;
  gras?: boolean;
}

// entreprise assujettie à la TVA : colonne « Taxe », montant HT et ligne de TVA ; sinon un simple total, avec la mention « TVA non applicable »
export type TvaA5 = { applicable: true; ht: number; taxe: number; tauxLibelle: string | null } | { applicable: false; mentionNonApplicable: boolean };

// ce que la feuille sait afficher : déjà mis en forme par l'écran appelant (reçu de caisse, duplicata, pro-forma)
export interface DocumentA5 {
  titre: string; // « Facture », « Pro-forma »
  numero?: string; // « N° 123 »
  date: string;
  client?: string;
  operation?: string;
  reperes?: string[]; // n° abonné, décodeur, échéance
  promo?: string | null; // publicité ou promotion en cours
  imagePromo?: string | null; // la même en image, déjà résolue en URL locale
  bandeau?: { titre: string; detail?: string }; // DUPLICATA, PRO-FORMA : encadré bien visible sur chaque exemplaire
  lignes: LigneMontantA5[];
  tva?: TvaA5; // absent : aucune mention de TVA
  payePar?: string; // « Espèces », « Mobile Money »…
  libelleTotal: string;
  total: number;
  devise: string;
  reglements?: LigneMontantA5[];
  soldes?: LigneMontantA5[]; // monnaie rendue, solde restant dû
  qr?: string; // adresse de vérification : absente, aucun QR n'est imprimé
  note?: string;
  mentions?: string;
}

// 1925 (centièmes de %) devient « 19,25 % » ; null : taux inconnu
export function libelleTauxTva(tauxCentiemes: number | null): string | null {
  return tauxCentiemes === null ? null : `${(tauxCentiemes / 100).toString().replace(".", ",")} %`;
}

const formateurFcfa = new Intl.NumberFormat("fr-FR");

interface PropsFeuille {
  infosEntreprise: InfosEntreprise | null;
  // logo déjà résolu en URL locale (blob) par l'appelant : l'endpoint qui le sert exige une authentification Bearer
  logoUrl: string | null;
  document: DocumentA5;
}

export function FeuilleA5x2({ infosEntreprise, logoUrl, document }: PropsFeuille) {
  return (
    <>
      {/* la feuille est un A4 paysage sans marge : chaque moitié mesure exactement un A5 portrait */}
      <style>{`@media print { @page { size: A4 landscape; margin: 0; } }`}</style>
      <div
        data-format="A5X2"
        className="grid w-full max-w-5xl divide-y divide-dashed divide-neutral-400 border border-neutral-300 bg-white text-neutral-900 md:grid-cols-2 md:divide-x md:divide-y-0 print:w-[297mm] print:max-w-none print:grid-cols-2 print:divide-x print:divide-y-0 print:border-0"
      >
        <Exemplaire etiquette="Exemplaire abonné" infosEntreprise={infosEntreprise} logoUrl={logoUrl} document={document} />
        <Exemplaire etiquette="Exemplaire boutique" infosEntreprise={infosEntreprise} logoUrl={logoUrl} document={document} />
      </div>
    </>
  );
}

// « N° abonné : 15290946 » devient un libellé et sa valeur, alignés comme sur le modèle du distributeur
function separerRepere(repere: string): { libelle: string; valeur: string } {
  const coupure = repere.indexOf(" : ");
  return coupure === -1 ? { libelle: "", valeur: repere } : { libelle: repere.slice(0, coupure), valeur: repere.slice(coupure + 3) };
}

function LigneInfo({ libelle, valeur, fort }: { libelle: string; valeur: string; fort?: boolean }) {
  return (
    <div className="flex gap-3">
      <dt className="w-[22mm] shrink-0 text-neutral-700">{libelle}</dt>
      <dd className={cn("min-w-0 break-words", fort && "font-medium")}>{valeur}</dd>
    </div>
  );
}

function Exemplaire({ etiquette, infosEntreprise, logoUrl, document }: PropsFeuille & { etiquette: string }) {
  const entreprise = infosEntreprise?.entreprise;
  const site = infosEntreprise?.site;
  const tva = document.tva;
  const avecTaxe = tva?.applicable === true;
  const reperes = (document.reperes ?? []).map(separerRepere);
  const echeance = reperes.find((r) => r.libelle.startsWith("Échéance"));
  const autresReperes = reperes.filter((r) => r !== echeance);
  const contact = [site?.adresse, ...lignesContactBoutique(site ?? {})].filter((ligne): ligne is string => !!ligne);
  return (
    <section
      aria-label={etiquette}
      className="relative flex flex-col gap-2.5 p-5 text-[11px] leading-snug md:aspect-[148.5/210] print:box-border print:h-[210mm] print:w-[148.5mm] print:p-[10mm] print:[break-inside:avoid]"
    >
      <p className="text-right text-[9px] font-semibold uppercase tracking-[0.2em] text-neutral-700">{etiquette}</p>

      <header className="flex items-start gap-3">
        {logoUrl && <img src={logoUrl} alt="" className="max-h-14 max-w-28 shrink-0 object-contain object-left" />}
        <div className="min-w-0 text-[10px] text-neutral-700">
          <p className="font-heading text-sm font-semibold uppercase text-neutral-900">{entreprise?.nom ?? "—"}</p>
          {contact.map((ligne) => (
            <p key={ligne}>{ligne}</p>
          ))}
        </div>
      </header>

      <div className="flex items-center justify-between gap-3 border-y-4 border-neutral-300 py-1.5">
        <p className="min-w-0 truncate"><span className="mr-3 text-neutral-700">PDV</span>{site?.nom ?? "—"}</p>
        <div className="shrink-0 border border-neutral-900 px-3 py-1 text-center">
          <p className="font-heading text-xs font-bold uppercase tracking-wide">
            {document.titre}{document.numero ? ` ${document.numero}` : ""}
          </p>
        </div>
      </div>

      {document.bandeau && (
        <div role="note" className="border-2 border-neutral-900 px-2 py-1 text-center">
          <p className="text-xs font-bold uppercase tracking-widest">{document.bandeau.titre}</p>
          {document.bandeau.detail && <p className="text-[10px]">{document.bandeau.detail}</p>}
        </div>
      )}

      {(document.client || document.operation || reperes.length > 0) && (
        <dl className="space-y-0.5">
          {autresReperes.map((r, i) => (
            <LigneInfo key={i} libelle={r.libelle} valeur={r.valeur} />
          ))}
          {document.client && <LigneInfo libelle="Nom" valeur={document.client} fort />}
          {document.operation && <LigneInfo libelle="Opération" valeur={document.operation} />}
        </dl>
      )}
      {echeance && (
        <dl className="w-3/5 border border-neutral-400 px-2 py-1">
          <LigneInfo libelle="Échéance" valeur={echeance.valeur} fort />
        </dl>
      )}

      <table className="w-full border-collapse border-t-4 border-neutral-300">
        <thead>
          <tr className="border-b border-neutral-900 text-left text-[10px] font-semibold">
            <th className="py-1 font-semibold">Désignation</th>
            {avecTaxe && <th className="w-10 py-1 text-center font-semibold">Taxe</th>}
            <th className="py-1 text-right font-semibold">Montant</th>
          </tr>
        </thead>
        <tbody>
          {document.lignes.map((ligne, i) => (
            <tr key={i} className="align-top">
              <td className="py-0.5 pr-2">{ligne.libelle}</td>
              {avecTaxe && <td className="py-0.5 text-center">B</td>}
              <td className="py-0.5 text-right tabular-nums">{formateurFcfa.format(ligne.montant)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="space-y-0.5 border-t border-neutral-900 pt-1">
        <div className="flex justify-between gap-2 text-sm font-bold">
          <span>{document.libelleTotal}</span>
          <span className="tabular-nums">{formateurFcfa.format(document.total)}</span>
        </div>
        <p className="text-right text-[10px]">{montantEnLettres(document.total)} {document.devise}</p>
        {tva?.applicable && (
          <div className="space-y-0.5 pt-1.5">
            <div className="flex justify-between gap-2">
              <span>Montant HT</span>
              <span className="tabular-nums">{formateurFcfa.format(tva.ht)}</span>
            </div>
            <div className="flex justify-between gap-2">
              <span>(B) TVA{tva.tauxLibelle ? ` ${tva.tauxLibelle}` : ""}</span>
              <span className="tabular-nums">{formateurFcfa.format(tva.taxe)}</span>
            </div>
          </div>
        )}
        {tva?.applicable === false && tva.mentionNonApplicable && <p className="pt-1 text-right text-[10px] font-medium">TVA non applicable</p>}
      </div>

      {document.reglements && document.reglements.length > 0 && (
        <div className="space-y-0.5">
          <p className="text-[10px] font-semibold">Règlement</p>
          {document.reglements.map((r, i) => (
            <div key={i} className="flex justify-between gap-2">
              <span>{r.libelle}</span>
              <span className="tabular-nums">{formateurFcfa.format(r.montant)}</span>
            </div>
          ))}
          {document.soldes?.map((s, i) => (
            <div key={i} className={cn("flex justify-between gap-2", s.gras && "font-semibold")}>
              <span>{s.libelle}</span>
              <span className="tabular-nums">{formateurFcfa.format(s.montant)}</span>
            </div>
          ))}
        </div>
      )}

      {document.note && <p className="text-[10px] text-neutral-700">{document.note}</p>}

      {/* la promotion se tient au bas de l'exemplaire, juste au-dessus du bloc de signature */}
      {(document.promo || document.imagePromo) && (
        <div className="mt-auto space-y-1.5">
          {document.imagePromo && <img src={document.imagePromo} alt="Promotion en cours" className="mx-auto max-h-[40mm] w-full object-contain" />}
          {document.promo && <p className="whitespace-pre-line break-words border border-neutral-900 px-2 py-1.5 text-center text-xs font-semibold">{document.promo}</p>}
        </div>
      )}

      <div className={cn("grid grid-cols-2 gap-3 border-t border-neutral-400 pt-2", !document.promo && !document.imagePromo && "mt-auto")}>
        <dl className="space-y-0.5">
          <LigneInfo libelle="Fait le" valeur={document.date} />
          {site?.nom && <LigneInfo libelle="Fait à" valeur={site.nom} />}
          {document.payePar && <LigneInfo libelle="Payé par" valeur={document.payePar} />}
          <LigneInfo libelle="Devise" valeur={document.devise} />
        </dl>
        <div className="flex min-h-16 flex-col border border-neutral-400 px-2 py-1">
          <p className="flex justify-between text-[10px] text-neutral-700">
            <span>Signature</span>
            <span>Cachet</span>
          </p>
          {document.qr && (
            <div className="mt-auto flex items-end justify-between gap-2">
              <QrCode valeur={document.qr} taille={56} />
              <p className="text-[8px] text-neutral-700">Scanner pour vérifier</p>
            </div>
          )}
        </div>
      </div>

      <footer className="border-t-4 border-neutral-300 pt-1">
        <p className="text-[9px] text-neutral-700">{document.mentions}</p>
      </footer>
    </section>
  );
}
