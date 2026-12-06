import { useState, type ReactNode } from "react";
import { KeyRound, LogOut, Store } from "lucide-react";
import { peutAccederVue, type RoleUtilisateur, type VueApplication } from "@mboapilot/shared";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/lib/auth-context";
import { useEtatDemo } from "@/lib/demo";
import { ChangerMotDePasseDialog } from "./ChangerMotDePasseDialog";

const LIBELLES_ROLES: Record<string, string> = {
  ADMINISTRATEUR: "Administrateur",
  GERANT: "Gérant",
  CAISSIER: "Caissier",
  TECHNICIEN_SAV: "Technicien SAV",
  COMPTABLE: "Comptable",
  APPORTEUR: "Apporteur d'affaires",
};

export type Vue = VueApplication;

// ordre d'affichage de la navigation principale ; les écrans proposés dépendent
// du rôle (2.5.1, matrice partagée avec l'API dans packages/shared/acces-vues.ts)
const ONGLETS: { vue: Vue; libelle: string }[] = [
  { vue: "dashboard", libelle: "Tableau de bord" },
  { vue: "caisse", libelle: "Caisse" },
  { vue: "sav", libelle: "SAV" },
  { vue: "clients", libelle: "Clients" },
  { vue: "apporteurs", libelle: "Apporteurs" },
  { vue: "stock", libelle: "Catalogue" },
  { vue: "etats", libelle: "États" },
  { vue: "administration", libelle: "Administration" },
];

interface Props {
  vueActive: Vue;
  onNaviguer: (vue: Vue) => void;
  children?: ReactNode;
}

export function AppHeader({ vueActive, onNaviguer, children }: Props) {
  const { session, deconnecter } = useAuth();
  const utilisateur = session!.utilisateur;
  const [motDePasseOuvert, setMotDePasseOuvert] = useState(false);
  const demo = useEtatDemo();

  return (
    <>
    {demo?.actif && (
      <p role="note" className="shrink-0 bg-alert-j3-bg px-4 py-1.5 text-center text-xs font-medium text-alert-j3-fg">
        Démo publique : boutique fictive, aucune donnée réelle, remise à zéro régulièrement.
      </p>
    )}
    <header className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b border-border bg-card px-4 py-3">
      <nav aria-label="Navigation principale" className="flex flex-wrap items-center gap-1">
        {ONGLETS.filter(({ vue }) => peutAccederVue(utilisateur.role as RoleUtilisateur, vue)).map(({ vue, libelle }) => (
          <Button
            key={vue}
            variant={vueActive === vue ? "default" : "ghost"}
            className="h-9 cursor-pointer"
            aria-current={vueActive === vue ? "page" : undefined}
            onClick={() => onNaviguer(vue)}
          >
            {libelle}
          </Button>
        ))}
      </nav>

      {children}

      <div className="ml-auto flex min-w-0 items-center gap-3 text-sm text-muted-foreground">
        {/* sur un écran étroit, la boutique et le nom passent sur deux lignes ; les boutons restent à côté */}
        <span className="flex min-w-0 flex-wrap items-center justify-end gap-x-3 gap-y-0.5 text-right">
          {utilisateur.boutique && (
            <span className="flex items-center gap-1.5 font-medium text-foreground">
              <Store className="size-4 shrink-0" aria-hidden="true" />
              <span className="sr-only">Boutique : </span>
              <span className="max-w-48 truncate" title={utilisateur.boutique}>{utilisateur.boutique}</span>
            </span>
          )}
          <span>
            {utilisateur.prenom} {utilisateur.nom} · {LIBELLES_ROLES[utilisateur.role] ?? utilisateur.role}
          </span>
        </span>
        {/* en démo, les comptes sont partagés : le serveur refuse le changement de mot de passe, le bouton n'est donc pas proposé */}
        {!demo?.actif && (
          <Button variant="ghost" size="icon" className="size-9 cursor-pointer" aria-label="Changer mon mot de passe" onClick={() => setMotDePasseOuvert(true)}>
            <KeyRound className="size-4" />
          </Button>
        )}
        <Button variant="ghost" size="icon" className="size-9 cursor-pointer" aria-label="Se déconnecter" onClick={deconnecter}>
          <LogOut className="size-4" />
        </Button>
      </div>
      <ChangerMotDePasseDialog ouvert={motDePasseOuvert} onFerme={() => setMotDePasseOuvert(false)} />
    </header>
    </>
  );
}
