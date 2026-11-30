CREATE TABLE `ecriture_vente` (
	`id_ecriture` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id_facture` integer NOT NULL,
	`sens` integer NOT NULL,
	`date_ecriture` text DEFAULT (datetime('now')) NOT NULL,
	FOREIGN KEY (`id_facture`) REFERENCES `facture`(`id_facture`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `idx_ecriture_vente_date` ON `ecriture_vente` (`date_ecriture`,`id_facture`,`sens`);--> statement-breakpoint
CREATE INDEX `idx_ecriture_vente_facture` ON `ecriture_vente` (`id_facture`,`date_ecriture`);--> statement-breakpoint
ALTER TABLE `facture` ADD `annulee_le` text;--> statement-breakpoint
ALTER TABLE `ligne_vente` ADD `id_formule` integer REFERENCES formule(id_formule);--> statement-breakpoint
ALTER TABLE `paiement` ADD `annulation_de` integer REFERENCES paiement(id_paiement);--> statement-breakpoint
CREATE UNIQUE INDEX `idx_paiement_annulation` ON `paiement` (`annulation_de`);--> statement-breakpoint
ALTER TABLE `suivi_commission_canalplus` ADD `suspendue` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
-- Ventes déjà enregistrées : une facture validée compte à la date de son premier encaissement (à défaut, de sa création) ; un avoir à sa date.
INSERT INTO `ecriture_vente` (`id_facture`, `sens`, `date_ecriture`)
SELECT f.id_facture, 1,
  coalesce(CASE WHEN f.type = 'VENTE' THEN (SELECT min(p.date_paiement) FROM paiement p WHERE p.id_facture = f.id_facture AND p.montant > 0) END, f.date_creation)
FROM facture f WHERE f.statut = 'VALIDEE' ORDER BY f.id_facture;
--> statement-breakpoint
-- Formule vendue des lignes existantes : celle d'avant le premier changement postérieur à la facture, sinon celle d'aujourd'hui. La marge de
-- quelques secondes écarte le changement enregistré par la facture elle-même.
UPDATE `ligne_vente` SET `id_formule` = coalesce(
  (SELECT fo.id_formule FROM historique_abonnement h
     JOIN facture f ON f.id_facture = ligne_vente.id_facture
     JOIN formule fo ON fo.id_formule = CAST(h.valeur_avant AS INTEGER)
    WHERE h.numero_abonnement = ligne_vente.numero_abonnement AND h.type_changement = 'FORMULE'
      AND h.date_changement > strftime('%Y-%m-%d %H:%M:%S', f.date_creation, '+5 seconds')
    ORDER BY h.date_changement, h.id_histo LIMIT 1),
  (SELECT a.id_formule FROM abonnement a WHERE a.numero_abonnement = ligne_vente.numero_abonnement))
WHERE `numero_abonnement` IS NOT NULL AND `ligne_origine_id` IS NULL;
--> statement-breakpoint
-- Lignes d'avoir : même option et même formule que la ligne corrigée.
UPDATE `ligne_vente` SET
  `id_option` = (SELECT o.id_option FROM ligne_vente o WHERE o.id_ligne = ligne_vente.ligne_origine_id),
  `id_formule` = (SELECT o.id_formule FROM ligne_vente o WHERE o.id_ligne = ligne_vente.ligne_origine_id)
WHERE `ligne_origine_id` IS NOT NULL;
--> statement-breakpoint
-- Commissions de recrutements redevenus impayés (encaissement annulé) : suspendues jusqu'au nouvel encaissement.
UPDATE `suivi_commission_canalplus` SET `suspendue` = 1
WHERE (SELECT f.statut FROM facture f WHERE f.id_facture = (
         SELECT min(f1.id_facture) FROM ligne_vente l JOIN facture f1 ON f1.id_facture = l.id_facture
          WHERE l.numero_abonnement = suivi_commission_canalplus.numero_abonnement AND f1.type = 'VENTE')) = 'BROUILLON';
--> statement-breakpoint
-- Les écritures suivent le statut de la facture, quel que soit le chemin qui le change.
CREATE TRIGGER `ecriture_vente_a_la_creation` AFTER INSERT ON `facture` WHEN NEW.statut = 'VALIDEE'
BEGIN
  INSERT INTO ecriture_vente (id_facture, sens, date_ecriture) VALUES (NEW.id_facture, 1, NEW.date_creation);
END;
--> statement-breakpoint
CREATE TRIGGER `ecriture_vente_a_la_validation` AFTER UPDATE OF `statut` ON `facture` WHEN OLD.statut <> 'VALIDEE' AND NEW.statut = 'VALIDEE'
BEGIN
  INSERT INTO ecriture_vente (id_facture, sens, date_ecriture) VALUES (NEW.id_facture, 1, datetime('now'));
END;
--> statement-breakpoint
CREATE TRIGGER `ecriture_vente_a_la_devalidation` AFTER UPDATE OF `statut` ON `facture` WHEN OLD.statut = 'VALIDEE' AND NEW.statut <> 'VALIDEE'
BEGIN
  INSERT INTO ecriture_vente (id_facture, sens, date_ecriture) VALUES (NEW.id_facture, -1, datetime('now'));
END;
--> statement-breakpoint
CREATE TRIGGER `ligne_vente_formule_vendue` AFTER INSERT ON `ligne_vente` WHEN NEW.numero_abonnement IS NOT NULL AND NEW.id_formule IS NULL
BEGIN
  UPDATE ligne_vente SET id_formule = coalesce(
    (SELECT o.id_formule FROM ligne_vente o WHERE o.id_ligne = NEW.ligne_origine_id),
    (SELECT a.id_formule FROM abonnement a WHERE a.numero_abonnement = NEW.numero_abonnement))
  WHERE id_ligne = NEW.id_ligne;
END;
