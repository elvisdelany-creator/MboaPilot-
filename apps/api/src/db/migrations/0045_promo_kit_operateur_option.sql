CREATE TABLE `kit_promo` (
	`id_kit` integer NOT NULL,
	`id_formule` integer NOT NULL,
	`prix_materiel` integer NOT NULL,
	`date_debut` text NOT NULL,
	`date_fin` text NOT NULL,
	PRIMARY KEY(`id_kit`, `id_formule`),
	FOREIGN KEY (`id_kit`) REFERENCES `kit`(`id_kit`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`id_formule`) REFERENCES `formule`(`id_formule`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
ALTER TABLE `option_complement` ADD `id_famille` integer REFERENCES famille_abonnement(id_famille);
--> statement-breakpoint
-- options existantes : leur opérateur est celui de leurs formules, quand il n'y en a qu'un
UPDATE `option_complement` SET `id_famille` = (
	SELECT MIN(f.id_famille) FROM formule_option_compat c JOIN formule f ON f.id_formule = c.id_formule
	WHERE c.id_option = option_complement.id_option
	HAVING COUNT(DISTINCT f.id_famille) = 1
);
