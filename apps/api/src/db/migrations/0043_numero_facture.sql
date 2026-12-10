CREATE TABLE `facture_compteur` (
	`periode` text PRIMARY KEY NOT NULL,
	`dernier` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `facture` ADD `numero` text;--> statement-breakpoint
CREATE UNIQUE INDEX `uq_facture_numero` ON `facture` (`numero`);--> statement-breakpoint
CREATE TRIGGER `facture_numero` AFTER INSERT ON `facture` WHEN NEW.`numero` IS NULL
BEGIN
  INSERT INTO `facture_compteur` (`periode`, `dernier`)
  VALUES (strftime('%m', NEW.`date_creation`, '+1 hour') || substr(strftime('%Y', NEW.`date_creation`, '+1 hour'), 3), 1)
  ON CONFLICT(`periode`) DO UPDATE SET `dernier` = `dernier` + 1;
  UPDATE `facture` SET `numero` = (
    SELECT `periode` || '-' || `dernier` FROM `facture_compteur`
    WHERE `periode` = strftime('%m', NEW.`date_creation`, '+1 hour') || substr(strftime('%Y', NEW.`date_creation`, '+1 hour'), 3)
  ) WHERE `id_facture` = NEW.`id_facture`;
END;
