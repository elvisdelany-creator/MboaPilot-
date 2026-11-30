import { describe, it, expect, afterEach } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Migration 0040 sur une boutique qui a déjà vendu : les anciennes factures prennent la date de leur premier encaissement, les anciennes lignes
// leur formule et leur option, et les commissions de recrutements redevenus impayés sont suspendues.
const dossiers: string[] = [];
afterEach(() => {
  for (const d of dossiers.splice(0)) rmSync(d, { recursive: true, force: true });
});

// les migrations telles qu'elles étaient avant la 0040
function migrationsAnciennes(): string {
  const dossier = mkdtempSync(join(tmpdir(), "mboapilot-test-migration-"));
  dossiers.push(dossier);
  cpSync("./src/db/migrations", dossier, { recursive: true });
  const journal = JSON.parse(readFileSync(join(dossier, "meta", "_journal.json"), "utf8"));
  journal.entries = journal.entries.filter((e: { idx: number }) => e.idx < 40);
  writeFileSync(join(dossier, "meta", "_journal.json"), JSON.stringify(journal));
  return dossier;
}

function boutiqueExistante() {
  const sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON");
  const db = drizzle(sqlite);
  migrate(db, { migrationsFolder: migrationsAnciennes() });
  sqlite.exec(`
    insert into entreprise (id_entreprise, nom) values (1, 'Boutique');
    insert into site (id_site, id_entreprise, nom) values (1, 1, 'Akwa');
    insert into utilisateur (id_user, site_id, nom, prenom, identifiant, mot_de_passe_hash, role) values (1, 1, 'A', 'B', 'ab', 'h', 'GERANT');
    insert into abonne (id_abonne, site_id, nom, prenom, telephone) values (1, 1, 'Ngo', 'Aline', '677000001');
    insert into famille_abonnement (id_famille, libelle) values (1, 'CANAL+');
    insert into formule (id_formule, id_famille, libelle, prix, rang) values (1, 1, 'ACCESS', 5000, 1), (2, 1, 'EVASION', 10500, 2);
    insert into option_complement (id_option, libelle, prix) values (1, 'English', 5000);
    insert into sous_distributeur (id_apporteur, nom) values (1, 'Apporteur');
    -- abonnement 1 recruté en ACCESS le 1er, passé en EVASION le 10 ; abonnement 2 : recrutement redevenu impayé
    insert into abonnement (numero_abonnement, id_abonne, id_formule, site_id, date_debut, date_fin, cree_par) values
      (1, 1, 2, 1, '2026-10-01', '2026-11-09', 1), (2, 1, 1, 1, '2026-10-01', '2026-10-30', 1);
    insert into historique_abonnement (numero_abonnement, type_changement, valeur_avant, valeur_apres, date_changement) values
      (1, 'FORMULE', '1', '2', '2026-10-10 09:00:00');
    insert into facture (id_facture, site_id, id_abonne, statut, type, montant_total, cree_par, date_creation) values
      (1, 1, 1, 'VALIDEE', 'VENTE', 10000, 1, '2026-10-01 08:00:00'),
      (2, 1, 1, 'VALIDEE', 'VENTE', 5500, 1, '2026-10-10 09:00:00'),
      (3, 1, 1, 'BROUILLON', 'VENTE', 5000, 1, '2026-10-01 08:00:00'),
      (4, 1, 1, 'VALIDEE', 'VENTE', 0, 1, '2026-10-05 08:00:00');
    insert into facture (id_facture, site_id, id_abonne, statut, type, facture_origine_id, montant_total, cree_par, date_creation) values
      (5, 1, 1, 'VALIDEE', 'AVOIR', 1, -5000, 1, '2026-10-20 08:00:00');
    insert into ligne_vente (id_ligne, id_facture, id_option, numero_abonnement, prix_applique) values
      (1, 1, null, 1, 5000), (2, 1, 1, 1, 5000), (3, 2, null, 1, 5500), (4, 3, null, 2, 5000);
    insert into ligne_vente (id_ligne, id_facture, numero_abonnement, prix_applique, ligne_origine_id) values (5, 5, 1, -5000, 2);
    insert into paiement (id_facture, mode, montant, utilisateur_id, date_paiement) values
      (1, 'CASH', 4000, 1, '2026-10-02 10:00:00'), (1, 'CASH', 6000, 1, '2026-10-04 10:00:00'), (2, 'CASH', 5500, 1, '2026-10-10 09:00:00'),
      (1, 'CASH', -5000, 1, '2026-10-20 08:00:00');
    insert into suivi_commission_canalplus (numero_abonnement, vendeur_id, apporteur_id, montant_commission, date_fin_probatoire) values
      (1, 1, 1, 1000, '2027-01-29'), (2, 1, 1, 500, '2027-01-29');
  `);
  migrate(db, { migrationsFolder: "./src/db/migrations" });
  return sqlite;
}

describe("migration 0040 : les ventes déjà enregistrées", () => {
  it("comptent à la date de leur premier encaissement, à défaut de leur création ; les ventes impayées ne comptent pas", () => {
    const q = boutiqueExistante();

    expect(q.prepare("select id_facture f, sens s, date_ecriture d from ecriture_vente order by id_facture").all()).toEqual([
      { f: 1, s: 1, d: "2026-10-02 10:00:00" },
      { f: 2, s: 1, d: "2026-10-10 09:00:00" },
      { f: 4, s: 1, d: "2026-10-05 08:00:00" },
      { f: 5, s: 1, d: "2026-10-20 08:00:00" },
    ]);
  });

  it("retrouvent la formule vendue d'après l'historique, et l'option des lignes d'avoir", () => {
    const q = boutiqueExistante();

    expect(q.prepare("select id_ligne l, id_formule f, id_option o from ligne_vente order by id_ligne").all()).toEqual([
      { l: 1, f: 1, o: null },
      { l: 2, f: 1, o: 1 },
      { l: 3, f: 2, o: null },
      { l: 4, f: 1, o: null },
      { l: 5, f: 1, o: 1 },
    ]);
  });

  it("suspendent la commission d'un recrutement impayé, et elle seule", () => {
    const q = boutiqueExistante();

    expect(q.prepare("select numero_abonnement n, suspendue s from suivi_commission_canalplus order by numero_abonnement").all()).toEqual([
      { n: 1, s: 0 },
      { n: 2, s: 1 },
    ]);
  });

  it("suivent ensuite chaque changement de statut", () => {
    const q = boutiqueExistante();
    q.exec("update facture set statut = 'VALIDEE' where id_facture = 3");
    q.exec("update facture set statut = 'VALIDEE' where id_facture = 3"); // sans changement : aucune écriture
    q.exec("update facture set statut = 'BROUILLON' where id_facture = 3");

    expect(q.prepare("select sens s from ecriture_vente where id_facture = 3 order by id_ecriture").all()).toEqual([{ s: 1 }, { s: -1 }]);
    q.exec("insert into ligne_vente (id_facture, numero_abonnement, prix_applique) values (3, 1, 100)");
    expect(q.prepare("select id_formule f from ligne_vente order by id_ligne desc limit 1").get()).toEqual({ f: 2 });
  });
});
