ALTER TABLE `abonne` ADD `numero_abonne_canal` text;--> statement-breakpoint
CREATE UNIQUE INDEX `uq_abonne_numero_abonne_canal` ON `abonne` (`numero_abonne_canal`);