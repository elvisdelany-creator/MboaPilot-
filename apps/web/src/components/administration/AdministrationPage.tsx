import { useEffect, useState } from "react";
import { toast } from "sonner";
import { decrireEntreeAudit, lireDateServeur } from "@mboapilot/shared";
import { Plus, ShieldCheck } from "lucide-react";
import {
  chargerJournalAudit,
  chargerSites,
  chargerUtilisateurs,
  ErreurAuthentification,
  modifierCompteUtilisateurRequete,
  modifierSiteRequete,
} from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { AppHeader, type Vue } from "@/components/layout/AppHeader";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { NouveauCompteDialog } from "./NouveauCompteDialog";
import { ReinitialiserMotDePasseDialog } from "./ReinitialiserMotDePasseDialog";
import { NouveauSiteDialog } from "./NouveauSiteDialog";
import { ModifierSiteDialog } from "./ModifierSiteDialog";
import { DesactiverSiteDialog } from "./DesactiverSiteDialog";
import { EVENEMENT_PROFIL_A_RELIRE } from "@/lib/evenements";
import { CatalogueTab } from "./CatalogueTab";
import { ComptesPartagesTab } from "./ComptesPartagesTab";
import { ParametresTab } from "./ParametresTab";
import type { CompteUtilisateur, EntreeJournalAudit, Role, Site } from "@/lib/types";

interface Props {
  onNaviguer: (vue: Vue) => void;
  // onglet ouvert à l'arrivée (ex. « catalogue » depuis le guide d'une caisse vide) ; sinon le premier de la liste
  ongletInitial?: string;
}

const LIBELLES_ROLES: Record<Role, string> = {
  ADMINISTRATEUR: "Administrateur",
  GERANT: "Gérant",
  CAISSIER: "Caissier",
  TECHNICIEN_SAV: "Technicien SAV",
  COMPTABLE: "Comptable",
  APPORTEUR: "Apporteur d'affaires",
};
const ROLES: Role[] = ["ADMINISTRATEUR", "GERANT", "CAISSIER", "TECHNICIEN_SAV", "COMPTABLE", "APPORTEUR"];
const LIBELLES_ACTION: Record<string, string> = { CREATION: "Création", MODIFICATION: "Modification", SUPPRESSION: "Suppression" };
// taille de page du serveur (audit.repository.ts)
const TAILLE_PAGE_JOURNAL = 200;
// choix de la liste du journal : un périmètre, ou une source précise (jamais un nom de table à taper)
const FILTRES_JOURNAL: { valeur: string; libelle: string; parametres: { perimetre?: string; tableCible?: string } }[] = [
  { valeur: "gestion", libelle: "Gestion (hors ventes)", parametres: { perimetre: "gestion" } },
  { valeur: "ventes", libelle: "Ventes et encaissements", parametres: { perimetre: "ventes" } },
  { valeur: "tout", libelle: "Tout", parametres: { perimetre: "tout" } },
  { valeur: "configuration", libelle: "Configuration seulement", parametres: { perimetre: "configuration" } },
  { valeur: "stock", libelle: "Stock seulement", parametres: { tableCible: "stock_mouvement" } },
  { valeur: "abonnements", libelle: "Abonnements seulement", parametres: { tableCible: "historique_abonnement" } },
  { valeur: "prix", libelle: "Prix des articles seulement", parametres: { tableCible: "historique_prix_produit" } },
  { valeur: "sav", libelle: "SAV seulement", parametres: { tableCible: "sav_historique" } },
];

const formateurDateHeure = new Intl.DateTimeFormat("fr-FR", { dateStyle: "short", timeStyle: "short" });

// 8.7 : gestion des comptes utilisateurs (de toutes les boutiques), des sites
// de l'entreprise et consultation du journal d'audit (11.5) — réservé à
// l'Administrateur. La bascule de supervision entre plusieurs sites (2.5.2)
// est différée en V2 (12.1).
// 8.8 : le paramétrage (catalogue, comptes streaming, taxes/mentions
// légales/logo) reste, lui, ouvert au Gérant — ces onglets ne sont donc pas
// restreints comme les comptes/sites/audit ci-dessus.
export function AdministrationPage({ onNaviguer, ongletInitial }: Props) {
  const { session, deconnecter } = useAuth();
  const token = session!.token;
  const utilisateur = session!.utilisateur;
  const estAdministrateur = utilisateur.role === "ADMINISTRATEUR";

  const [comptes, setComptes] = useState<CompteUtilisateur[] | null>(null);
  const [sites, setSites] = useState<Site[]>([]);
  const [journal, setJournal] = useState<EntreeJournalAudit[] | null>(null);
  // le serveur renvoie les 200 entrées les plus récentes : une page pleine laisse supposer qu'il y en a d'anciennes
  const [journalPeutRemonter, setJournalPeutRemonter] = useState(false);
  const [journalEnCoursDeRemontee, setJournalEnCoursDeRemontee] = useState(false);
  const [filtreJournal, setFiltreJournal] = useState("gestion");
  const parametresJournal = FILTRES_JOURNAL.find((f) => f.valeur === filtreJournal)?.parametres ?? {};
  const [nouveauCompteOuvert, setNouveauCompteOuvert] = useState(false);
  const [nouveauSiteOuvert, setNouveauSiteOuvert] = useState(false);
  const [siteAModifier, setSiteAModifier] = useState<Site | null>(null);
  const [siteADesactiver, setSiteADesactiver] = useState<Site | null>(null);
  const [compteReinitCible, setCompteReinitCible] = useState<CompteUtilisateur | null>(null);

  function gererErreur(erreur: unknown, messageParDefaut: string) {
    if (erreur instanceof ErreurAuthentification) {
      toast.error("Session expirée — veuillez vous reconnecter.");
      deconnecter();
      return;
    }
    toast.error(erreur instanceof Error ? erreur.message : messageParDefaut);
  }

  function rechargerComptes() {
    chargerUtilisateurs(token)
      .then(setComptes)
      .catch((e) => gererErreur(e, "Impossible de charger les comptes utilisateurs."));
  }

  function rechargerSites() {
    chargerSites(token)
      .then(setSites)
      .catch((e) => gererErreur(e, "Impossible de charger les sites."));
  }

  function rechargerJournal() {
    chargerJournalAudit(token, parametresJournal)
      .then((entrees) => {
        setJournal(entrees);
        setJournalPeutRemonter(entrees.length >= TAILLE_PAGE_JOURNAL);
      })
      .catch((e) => gererErreur(e, "Impossible de charger le journal d'audit."));
  }

  function remonterJournal() {
    if (!journal || journal.length === 0) return;
    setJournalEnCoursDeRemontee(true);
    chargerJournalAudit(token, parametresJournal, journal[journal.length - 1].curseur)
      .then((entrees) => {
        setJournal((courant) => [...(courant ?? []), ...entrees]);
        setJournalPeutRemonter(entrees.length >= TAILLE_PAGE_JOURNAL);
      })
      .catch((e) => gererErreur(e, "Impossible de charger les entrées plus anciennes."))
      .finally(() => setJournalEnCoursDeRemontee(false));
  }

  useEffect(() => {
    if (estAdministrateur) rechargerComptes();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);
  useEffect(() => {
    if (estAdministrateur) rechargerSites();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);
  useEffect(() => {
    if (!estAdministrateur) return;
    const identifiant = setTimeout(rechargerJournal, 200);
    return () => clearTimeout(identifiant);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, filtreJournal]);

  async function changerRole(compte: CompteUtilisateur, role: Role) {
    try {
      await modifierCompteUtilisateurRequete(token, compte.idUser, { role });
      rechargerComptes();
      rechargerJournal();
    } catch (erreur) {
      gererErreur(erreur, "Échec du changement de rôle.");
    }
  }

  async function basculerActifCompte(compte: CompteUtilisateur) {
    try {
      await modifierCompteUtilisateurRequete(token, compte.idUser, { actif: compte.actif !== 1 });
      toast.success(compte.actif === 1 ? `Compte « ${compte.identifiant} » désactivé.` : `Compte « ${compte.identifiant} » réactivé.`);
      rechargerComptes();
      rechargerJournal();
    } catch (erreur) {
      gererErreur(erreur, "Échec de la mise à jour du compte.");
    }
  }

  // une boutique ouverte, renommée ou désactivée change les listes, le journal et le nom rappelé dans l'en-tête
  function apresChangementDeSite() {
    rechargerSites();
    rechargerComptes();
    rechargerJournal();
    window.dispatchEvent(new Event(EVENEMENT_PROFIL_A_RELIRE));
  }

  async function basculerActifSite(site: Site) {
    try {
      await modifierSiteRequete(token, site.idSite, { actif: site.actif !== 1 });
      toast.success(site.actif === 1 ? `Boutique « ${site.nom} » désactivée.` : `Boutique « ${site.nom} » réactivée.`);
      apresChangementDeSite();
    } catch (erreur) {
      gererErreur(erreur, "Échec de la mise à jour du site.");
    }
  }

  return (
    <div className="flex h-dvh flex-col bg-background">
      <AppHeader vueActive="administration" onNaviguer={onNaviguer} />

      <div className="flex-1 overflow-y-auto p-6">
        <div className="mx-auto max-w-3xl space-y-6">
          <div className="flex items-center gap-3">
            <ShieldCheck className="size-8 text-muted-foreground" aria-hidden="true" />
            <div>
              <h1 className="font-heading text-lg font-semibold text-foreground">Administration</h1>
              <p className="text-sm text-muted-foreground">
                {estAdministrateur ? "Comptes utilisateurs, sites, catalogue et paramètres (8.7, 8.8)." : "Catalogue, comptes streaming et paramètres (8.8)."}
              </p>
            </div>
          </div>

          <Tabs defaultValue={ongletInitial ?? (estAdministrateur ? "utilisateurs" : "catalogue")}>
            <TabsList>
              {estAdministrateur && <TabsTrigger value="utilisateurs">Utilisateurs</TabsTrigger>}
              {estAdministrateur && <TabsTrigger value="sites">Sites</TabsTrigger>}
              <TabsTrigger value="catalogue">Catalogue</TabsTrigger>
              <TabsTrigger value="comptes-partages">Comptes streaming</TabsTrigger>
              <TabsTrigger value="parametres">Paramètres</TabsTrigger>
              {estAdministrateur && <TabsTrigger value="audit">Journal d'audit</TabsTrigger>}
            </TabsList>

            {estAdministrateur && (
              <>
            <TabsContent value="utilisateurs" className="space-y-3">
              <div className="flex items-center justify-between">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Comptes ({comptes?.length ?? 0})</p>
                <Button size="sm" className="cursor-pointer gap-1" onClick={() => setNouveauCompteOuvert(true)}>
                  <Plus className="size-4" />
                  Nouveau compte
                </Button>
              </div>
              <ul className="space-y-2">
                {comptes?.map((c) => {
                  const soiMeme = c.idUser === utilisateur.idUser;
                  return (
                    <li key={c.idUser}>
                      <Card className="flex-row flex-wrap items-center justify-between gap-3 p-3">
                        <div>
                          <p className="font-medium text-card-foreground">
                            {c.prenom} {c.nom} {soiMeme && <span className="text-muted-foreground">(vous)</span>}
                          </p>
                          <p className="text-sm text-muted-foreground">
                            @{c.identifiant}
                            {sites.length > 1 && ` · ${c.nomSite}`}
                            {c.siteActif !== 1 && " (boutique désactivée)"}
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Select value={c.role} onValueChange={(v) => changerRole(c, v as Role)}>
                            <SelectTrigger className="h-9 w-44" aria-label={`Rôle de ${c.prenom} ${c.nom}`}>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {ROLES.map((r) => (
                                <SelectItem key={r} value={r}>
                                  {LIBELLES_ROLES[r]}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          <Badge variant={c.actif === 1 ? "default" : "outline"}>{c.actif === 1 ? "Actif" : "Inactif"}</Badge>
                          <Button variant="outline" size="sm" className="cursor-pointer" onClick={() => setCompteReinitCible(c)}>
                            Réinitialiser le mot de passe
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            className="cursor-pointer"
                            disabled={soiMeme && c.actif === 1}
                            title={soiMeme && c.actif === 1 ? "Impossible de désactiver votre propre compte" : undefined}
                            onClick={() => basculerActifCompte(c)}
                          >
                            {c.actif === 1 ? "Désactiver" : "Réactiver"}
                          </Button>
                        </div>
                      </Card>
                    </li>
                  );
                })}
              </ul>
            </TabsContent>

            <TabsContent value="sites" className="space-y-3">
              <div className="flex items-center justify-between">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Sites ({sites.length})</p>
                <Button size="sm" className="cursor-pointer gap-1" onClick={() => setNouveauSiteOuvert(true)}>
                  <Plus className="size-4" />
                  Nouveau site
                </Button>
              </div>
              <ul className="space-y-2">
                {sites.map((s) => {
                  const lAvecVous = s.idSite === utilisateur.siteId;
                  const coordonnees = [s.adresse, s.telephone].filter(Boolean).join(" · ");
                  return (
                    <li key={s.idSite}>
                      <Card className="flex-row flex-wrap items-center justify-between gap-3 p-3">
                        <div>
                          <p className="font-medium text-card-foreground">
                            {s.nom} {lAvecVous && <span className="text-muted-foreground">(votre boutique)</span>}
                          </p>
                          {coordonnees && <p className="text-sm text-muted-foreground">{coordonnees}</p>}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge variant={s.actif === 1 ? "default" : "outline"}>{s.actif === 1 ? "Actif" : "Inactif"}</Badge>
                          <Button variant="outline" size="sm" className="cursor-pointer" aria-label={`Modifier la boutique ${s.nom}`} onClick={() => setSiteAModifier(s)}>
                            Modifier
                          </Button>
                          {s.actif !== 1 ? (
                            <Button variant="outline" size="sm" className="cursor-pointer" onClick={() => basculerActifSite(s)}>
                              Réactiver
                            </Button>
                          ) : (
                            // on ne désactive pas la boutique à laquelle son propre compte est rattaché : pas de bouton à refuser
                            !lAvecVous && (
                              <Button variant="outline" size="sm" className="cursor-pointer" onClick={() => setSiteADesactiver(s)}>
                                Désactiver
                              </Button>
                            )
                          )}
                        </div>
                      </Card>
                    </li>
                  );
                })}
              </ul>
            </TabsContent>
              </>
            )}

            <TabsContent value="catalogue">
              <CatalogueTab />
            </TabsContent>

            <TabsContent value="comptes-partages">
              <ComptesPartagesTab />
            </TabsContent>

            <TabsContent value="parametres">
              <ParametresTab />
            </TabsContent>

            {estAdministrateur && (
            <TabsContent value="audit" className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Entrées affichées ({journal?.length ?? 0})</p>
                <Select value={filtreJournal} onValueChange={setFiltreJournal}>
                  <SelectTrigger className="h-9 w-64" aria-label="Contenu du journal">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {FILTRES_JOURNAL.map((f) => (
                      <SelectItem key={f.valeur} value={f.valeur}>
                        {f.libelle}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              {journal?.length === 0 && <p className="text-sm text-muted-foreground">Aucune entrée.</p>}
              <ul className="space-y-1.5">
                {journal?.map((entree) => {
                  // 11.5 : valeur avant/après de chaque changement, en clair
                  const description = decrireEntreeAudit(entree);
                  return (
                    <li key={entree.curseur}>
                      <Card className="gap-1 p-3">
                        <div className="flex items-center justify-between gap-2 text-sm">
                          <span className="font-medium text-card-foreground">
                            {LIBELLES_ACTION[entree.action]} — {description.objet} n° {description.reference}
                          </span>
                          <span className="text-xs text-muted-foreground">{formateurDateHeure.format(lireDateServeur(entree.dateAction))}</span>
                        </div>
                        <p className="text-sm text-muted-foreground">
                          {entree.utilisateurId === null
                            ? "Action système (tâche automatique quotidienne)"
                            : `Par ${entree.utilisateurPrenom} ${entree.utilisateurNom}`}
                        </p>
                        {description.changements.length > 0 && (
                          <ul className="mt-1 space-y-0.5 border-t border-border pt-1.5 text-xs text-muted-foreground">
                            {description.changements.map((c) => (
                              <li key={c.champ}>
                                <span className="font-medium text-card-foreground">{c.champ} : </span>
                                {c.avant !== null && c.apres !== null ? `${c.avant} → ${c.apres}` : (c.apres ?? `${c.avant} (supprimé)`)}
                              </li>
                            ))}
                          </ul>
                        )}
                      </Card>
                    </li>
                  );
                })}
              </ul>
              {journalPeutRemonter && (
                <Button variant="outline" className="w-full cursor-pointer" disabled={journalEnCoursDeRemontee} onClick={remonterJournal}>
                  {journalEnCoursDeRemontee ? "Chargement…" : "Voir les entrées plus anciennes"}
                </Button>
              )}
            </TabsContent>
            )}
          </Tabs>
        </div>
      </div>

      <NouveauCompteDialog
        ouvert={nouveauCompteOuvert}
        sites={sites}
        onFerme={() => setNouveauCompteOuvert(false)}
        onSucces={() => { setNouveauCompteOuvert(false); rechargerComptes(); rechargerJournal(); }}
      />

      <NouveauSiteDialog
        ouvert={nouveauSiteOuvert}
        onFerme={() => setNouveauSiteOuvert(false)}
        onSucces={() => { setNouveauSiteOuvert(false); apresChangementDeSite(); }}
      />

      <ModifierSiteDialog site={siteAModifier} onFerme={() => setSiteAModifier(null)} onSucces={() => { setSiteAModifier(null); apresChangementDeSite(); }} />

      <DesactiverSiteDialog
        site={siteADesactiver}
        nombreComptes={comptes?.filter((c) => c.siteId === siteADesactiver?.idSite && c.actif === 1 && c.role !== "ADMINISTRATEUR" && c.role !== "APPORTEUR").length ?? 0}
        onFerme={() => setSiteADesactiver(null)}
        onConfirme={(site) => { setSiteADesactiver(null); basculerActifSite(site); }}
      />

      <ReinitialiserMotDePasseDialog
        compte={compteReinitCible}
        onFerme={() => setCompteReinitCible(null)}
        onSucces={() => { setCompteReinitCible(null); rechargerJournal(); }}
      />
    </div>
  );
}
