import { describe, it, expect, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { creerDbTest, type Db } from "../../test-utils/db.js";
import { executerJobQuotidien } from "./job-quotidien.service.js";
import * as schema from "../../db/schema.js";
import type { FournisseurNotification } from "../notifications/fournisseur.js";

let db: Db;
let siteId: number;
let userId: number;
let idFormule: number;
let idFamilleCanal: number;

beforeEach(() => {
  db = creerDbTest();
  const ent = db.insert(schema.entreprise).values({ nom: "Boutique Test" }).returning().get();
  siteId = db.insert(schema.site).values({ idEntreprise: ent.idEntreprise, nom: "Site A" }).returning().get().idSite;
  userId = db
    .insert(schema.utilisateur)
    .values({ siteId, nom: "A", prenom: "B", identifiant: "ab", motDePasseHash: "h", role: "CAISSIER" })
    .returning()
    .get().idUser;
  idFamilleCanal = db.insert(schema.familleAbonnement).values({ libelle: "CANAL+" }).returning().get().idFamille;
  idFormule = db
    .insert(schema.formule)
    .values({ idFamille: idFamilleCanal, libelle: "EVASION", prix: 10500, rang: 2 })
    .returning()
    .get().idFormule;
});

function creerAbonne(telephone: string) {
  return db.insert(schema.abonne).values({ siteId, nom: "N", prenom: "P", telephone }).returning().get();
}

function creerAbonnement(idAbonne: number, dateDebut: string, dateFin: string, statut: "ACTIF" | "EXPIRE" | "RESILIE" = "ACTIF") {
  return db
    .insert(schema.abonnement)
    .values({ idAbonne, idFormule, siteId, dateDebut, dateFin, statut, creePar: userId })
    .returning()
    .get();
}

describe("executerJobQuotidien — expiration (4.3)", () => {
  it("bascule un abonnement ACTIF expiré en EXPIRE et trace l'historique sans utilisateur (job automatique)", () => {
    const abonne = creerAbonne("690000001");
    const sub = creerAbonnement(abonne.idAbonne, "2025-10-01", "2025-10-30");

    const resultat = executerJobQuotidien(db, "2025-10-31");

    const misAJour = db.select().from(schema.abonnement).where(eq(schema.abonnement.numeroAbonnement, sub.numeroAbonnement)).get();
    expect(misAJour?.statut).toBe("EXPIRE");
    expect(resultat.abonnementsExpires).toBe(1);

    const histo = db
      .select()
      .from(schema.historiqueAbonnement)
      .where(eq(schema.historiqueAbonnement.numeroAbonnement, sub.numeroAbonnement))
      .all();
    expect(histo).toHaveLength(1);
    expect(histo[0].typeChangement).toBe("STATUT");
    expect(histo[0].valeurAvant).toBe("ACTIF");
    expect(histo[0].valeurApres).toBe("EXPIRE");
    expect(histo[0].utilisateurId).toBeNull();
  });

  it("ne touche pas un abonnement encore valide le dernier jour inclus", () => {
    const abonne = creerAbonne("690000002");
    const sub = creerAbonnement(abonne.idAbonne, "2025-10-01", "2025-10-30");

    executerJobQuotidien(db, "2025-10-30");

    const inchange = db.select().from(schema.abonnement).where(eq(schema.abonnement.numeroAbonnement, sub.numeroAbonnement)).get();
    expect(inchange?.statut).toBe("ACTIF");
  });
});

// Décision du 2026-10-19 : si le poste était éteint le jour exact d'un palier (dimanche, coupure), l'alerte du palier
// atteint est créée au premier job suivant, une seule fois par cycle d'abonnement.
describe("executerJobQuotidien — rattrapage des alertes manquées (4.4)", () => {
  const alertesDe = (numero: number) => db.select().from(schema.alerteEcheance).where(eq(schema.alerteEcheance.numeroAbonnement, numero)).all();

  it("crée l'alerte J-7 manquée quand le poste redémarre à J-5", () => {
    const abonne = creerAbonne("690000021");
    const sub = creerAbonnement(abonne.idAbonne, "2025-10-01", "2025-10-30");

    const resultat = executerJobQuotidien(db, "2025-10-25"); // J-5 : le J-7 (23/10) est passé sans job

    expect(resultat.alertesCreees).toBe(1);
    expect(alertesDe(sub.numeroAbonnement).map((a) => [a.jalonJours, a.dateDeclenchement])).toEqual([[7, "2025-10-25"]]);
  });

  it("ne rattrape qu'une fois : les jours suivants du même palier ne créent rien", () => {
    const abonne = creerAbonne("690000022");
    const sub = creerAbonnement(abonne.idAbonne, "2025-10-01", "2025-10-30");

    executerJobQuotidien(db, "2025-10-25"); // J-5
    const lendemain = executerJobQuotidien(db, "2025-10-26"); // J-4, même palier

    expect(lendemain.alertesCreees).toBe(0);
    expect(alertesDe(sub.numeroAbonnement)).toHaveLength(1);
  });

  it("crée ensuite l'alerte du palier suivant (J-3) puis celle de J-1, chacune une fois", () => {
    const abonne = creerAbonne("690000023");
    const sub = creerAbonnement(abonne.idAbonne, "2025-10-01", "2025-10-30");

    executerJobQuotidien(db, "2025-10-25"); // rattrape J-7
    executerJobQuotidien(db, "2025-10-27"); // J-3 exact
    executerJobQuotidien(db, "2025-10-28"); // J-2 : même palier que J-3, rien de plus
    executerJobQuotidien(db, "2025-10-29"); // J-1 exact

    expect(alertesDe(sub.numeroAbonnement).map((a) => a.jalonJours).sort((a, b) => b - a)).toEqual([7, 3, 1]);
  });

  it("à la reprise après plusieurs jours d'arrêt, ne crée que l'alerte du palier atteint (pas toutes celles manquées)", () => {
    const abonne = creerAbonne("690000024");
    const sub = creerAbonnement(abonne.idAbonne, "2025-10-01", "2025-10-30");

    const resultat = executerJobQuotidien(db, "2025-10-28"); // J-2 : J-7 et J-3 manqués

    expect(resultat.alertesCreees).toBe(1);
    expect(alertesDe(sub.numeroAbonnement).map((a) => a.jalonJours)).toEqual([3]);
  });

  it("recommence au cycle suivant : après un réabonnement, les alertes du nouveau cycle se créent à nouveau", () => {
    const abonne = creerAbonne("690000025");
    const sub = creerAbonnement(abonne.idAbonne, "2025-10-01", "2025-10-30");
    executerJobQuotidien(db, "2025-10-25"); // alerte J-7 du cycle 1

    // réabonnement : même numéro, nouvelle date de fin
    db.update(schema.abonnement).set({ dateDebut: "2025-10-30", dateFin: "2025-11-29" }).where(eq(schema.abonnement.numeroAbonnement, sub.numeroAbonnement)).run();
    const resultat = executerJobQuotidien(db, "2025-11-22"); // J-7 du cycle 2

    expect(resultat.alertesCreees).toBe(1);
    expect(alertesDe(sub.numeroAbonnement)).toHaveLength(2);
  });

  it("n'alerte pas un abonnement qui a plus de 7 jours devant lui, ni un abonnement déjà expiré", () => {
    const abonne = creerAbonne("690000026");
    creerAbonnement(abonne.idAbonne, "2025-10-01", "2025-10-30");
    expect(executerJobQuotidien(db, "2025-10-15").alertesCreees).toBe(0);

    const expire = executerJobQuotidien(db, "2025-11-05"); // dépassé : il expire, aucune alerte de rappel
    expect(expire.alertesCreees).toBe(0);
    expect(expire.abonnementsExpires).toBe(1);
  });
});

describe("executerJobQuotidien — alertes J-7/J-3/J-1 (4.4)", () => {
  it("crée une alerte J-7 pour un abonnement à échéance dans 7 jours", () => {
    const abonne = creerAbonne("690000003");
    const sub = creerAbonnement(abonne.idAbonne, "2025-10-01", "2025-10-30");

    const resultat = executerJobQuotidien(db, "2025-10-23");

    expect(resultat.alertesCreees).toBe(1);
    const alertes = db
      .select()
      .from(schema.alerteEcheance)
      .where(eq(schema.alerteEcheance.numeroAbonnement, sub.numeroAbonnement))
      .all();
    expect(alertes).toHaveLength(1);
    expect(alertes[0].jalonJours).toBe(7);
    expect(alertes[0].dateDeclenchement).toBe("2025-10-23");
  });

  it("ne duplique pas l'alerte si le job tourne deux fois le même jour", () => {
    const abonne = creerAbonne("690000004");
    creerAbonnement(abonne.idAbonne, "2025-10-01", "2025-10-30");

    executerJobQuotidien(db, "2025-10-27"); // J-3
    const resultat2 = executerJobQuotidien(db, "2025-10-27");

    expect(resultat2.alertesCreees).toBe(0);
    const alertes = db.select().from(schema.alerteEcheance).all();
    expect(alertes).toHaveLength(1);
  });

  it("ne crée pas d'alerte en dehors de J-7/J-3/J-1", () => {
    const abonne = creerAbonne("690000005");
    creerAbonnement(abonne.idAbonne, "2025-10-01", "2025-10-30");

    const resultat = executerJobQuotidien(db, "2025-10-15");

    expect(resultat.alertesCreees).toBe(0);
  });

  it("8.8 : respecte des jalons personnalisés configurés sur l'entreprise", () => {
    db.update(schema.entreprise).set({ jalonAlerteUrgent: 2, jalonAlerteModere: 5, jalonAlerteAnticipe: 10 }).run();
    const abonne = creerAbonne("690000009");
    const sub = creerAbonnement(abonne.idAbonne, "2025-10-01", "2025-10-30");

    // J-12 : avant le premier seuil configuré (10), aucune alerte
    const resultatJ12 = executerJobQuotidien(db, "2025-10-18");
    expect(resultatJ12.alertesCreees).toBe(0);

    // J-10 (nouveau seuil "anticipé") déclenche bien une alerte
    const resultatJ10 = executerJobQuotidien(db, "2025-10-20");
    expect(resultatJ10.alertesCreees).toBe(1);
    const alertes = db.select().from(schema.alerteEcheance).where(eq(schema.alerteEcheance.numeroAbonnement, sub.numeroAbonnement)).all();
    expect(alertes[0].jalonJours).toBe(10);
  });

  it("4.4, 8.3 : notifie le client (SMS) à la création d'une alerte, et journalise l'envoi rattaché à l'alerte", () => {
    const abonne = creerAbonne("690000010");
    const sub = creerAbonnement(abonne.idAbonne, "2025-10-01", "2025-10-30");

    const resultat = executerJobQuotidien(db, "2025-10-29"); // J-1

    expect(resultat.notificationsTentees).toBe(1);
    const alerte = db.select().from(schema.alerteEcheance).where(eq(schema.alerteEcheance.numeroAbonnement, sub.numeroAbonnement)).get();
    const notifications = db.select().from(schema.notification).where(eq(schema.notification.idAbonne, abonne.idAbonne)).all();
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({ canal: "SMS", evenement: "ALERTE_ECHEANCE", statutEnvoi: "SIMULEE", idAlerte: alerte?.idAlerte });
  });

  // 8.3 : le client lit ce SMS — la date d'échéance s'écrit à la française
  // (30/10/2025), jamais au format technique ISO (2025-10-30).
  it("8.3 : le message de l'alerte donne la date d'échéance au format français", () => {
    const abonne = creerAbonne("690000012");
    creerAbonnement(abonne.idAbonne, "2025-10-01", "2025-10-30");

    executerJobQuotidien(db, "2025-10-29");

    const notification = db.select().from(schema.notification).where(eq(schema.notification.idAbonne, abonne.idAbonne)).get();
    expect(notification?.message).toContain("30/10/2025");
    expect(notification?.message).not.toContain("2025-10-30");
  });

  it("4.4 : journalise un échec d'envoi sans faire échouer le job quand le fournisseur est en panne", () => {
    const abonne = creerAbonne("690000011");
    creerAbonnement(abonne.idAbonne, "2025-10-01", "2025-10-30");
    const fournisseurEnPanne: FournisseurNotification = { envoyer: () => ({ reussi: false }) };

    const resultat = executerJobQuotidien(db, "2025-10-29", fournisseurEnPanne);

    expect(resultat.alertesCreees).toBe(1);
    expect(resultat.notificationsTentees).toBe(1);
    const notifications = db.select().from(schema.notification).where(eq(schema.notification.idAbonne, abonne.idAbonne)).all();
    expect(notifications[0].statutEnvoi).toBe("ECHOUEE");
  });
});

describe("executerJobQuotidien — suivi commission CANAL+ (6.2)", () => {
  function creerSuivi(numeroAbonnement: number, dateFinProbatoire: string) {
    return db
      .insert(schema.suiviCommissionCanalplus)
      .values({ numeroAbonnement, vendeurId: userId, montantCommission: 5000, dateFinProbatoire })
      .returning()
      .get();
  }

  it("annule la commission si l'abonnement expire pendant la période probatoire", () => {
    const abonne = creerAbonne("690000006");
    const sub = creerAbonnement(abonne.idAbonne, "2025-09-01", "2025-09-30"); // déjà expiré au 1er oct.
    const suivi = creerSuivi(sub.numeroAbonnement, "2026-01-01");

    const resultat = executerJobQuotidien(db, "2025-10-01");

    const misAJour = db.select().from(schema.suiviCommissionCanalplus).where(eq(schema.suiviCommissionCanalplus.idSuivi, suivi.idSuivi)).get();
    expect(misAJour?.statut).toBe("ANNULEE");
    expect(resultat.commissionsAnnulees).toBe(1);
  });

  it("confirme la commission une fois la période probatoire dépassée sans expiration", () => {
    const abonne = creerAbonne("690000007");
    const sub = creerAbonnement(abonne.idAbonne, "2025-11-01", "2026-06-01"); // large fenêtre, reste ACTIF
    const suivi = creerSuivi(sub.numeroAbonnement, "2026-01-01");

    const resultat = executerJobQuotidien(db, "2026-01-02");

    const misAJour = db.select().from(schema.suiviCommissionCanalplus).where(eq(schema.suiviCommissionCanalplus.idSuivi, suivi.idSuivi)).get();
    expect(misAJour?.statut).toBe("CONFIRMEE");
    expect(resultat.commissionsConfirmees).toBe(1);
  });

  // 6.2.3 : constaté en test grandeur nature — un recrutement antidaté de 5
  // mois (abonnement déjà expiré, jamais renouvelé) voyait sa commission
  // passer à CONFIRMEE au premier job, car la période probatoire était déjà
  // « dépassée » lors de la première évaluation.
  it("annule la commission d'un abonnement expiré avant la fin de la période probatoire, même si le premier job passe après celle-ci", () => {
    const abonne = creerAbonne("690000008");
    const sub = creerAbonnement(abonne.idAbonne, "2025-05-01", "2025-05-30"); // expiré, jamais renouvelé
    const suivi = creerSuivi(sub.numeroAbonnement, "2025-08-28"); // probation déjà terminée

    const resultat = executerJobQuotidien(db, "2025-10-01");

    const misAJour = db.select().from(schema.suiviCommissionCanalplus).where(eq(schema.suiviCommissionCanalplus.idSuivi, suivi.idSuivi)).get();
    expect(misAJour?.statut).toBe("ANNULEE");
    expect(resultat.commissionsAnnulees).toBe(1);
    expect(resultat.commissionsConfirmees).toBe(0);
  });
});

// 11.3 : "durée de conservation définie et paramétrable, avec archivage ou
// anonymisation au-delà" — anonymisation automatique des abonnés inactifs
describe("executerJobQuotidien — anonymisation automatique (11.3)", () => {
  it("anonymise un abonné inactif depuis plus longtemps que la durée de conservation configurée", () => {
    db.update(schema.entreprise).set({ dureeConservationDonneesJours: 30 }).run();
    const abonne = creerAbonne("690000008");
    creerAbonnement(abonne.idAbonne, "2025-01-01", "2025-01-31", "EXPIRE"); // très ancien

    const resultat = executerJobQuotidien(db, "2026-01-01");

    expect(resultat.abonnesAnonymises).toBe(1);
    const misAJour = db.select().from(schema.abonne).where(eq(schema.abonne.idAbonne, abonne.idAbonne)).get();
    expect(misAJour?.nom).toBe("Anonymisé");
    const audit = db.select().from(schema.journalAudit).where(eq(schema.journalAudit.idCible, String(abonne.idAbonne))).all();
    expect(audit).toHaveLength(1);
    expect(audit[0].utilisateurId).toBeNull();
  });

  it("n'anonymise pas un abonné inactif depuis moins longtemps que la durée de conservation", () => {
    db.update(schema.entreprise).set({ dureeConservationDonneesJours: 1095 }).run();
    const abonne = creerAbonne("690000009");
    creerAbonnement(abonne.idAbonne, "2025-01-01", "2025-01-31", "EXPIRE");

    const resultat = executerJobQuotidien(db, "2026-01-01");

    expect(resultat.abonnesAnonymises).toBe(0);
    const inchange = db.select().from(schema.abonne).where(eq(schema.abonne.idAbonne, abonne.idAbonne)).get();
    expect(inchange?.nom).not.toBe("Anonymisé");
  });

  // 10.3, 10.4 : le mode dégradé (lecture seule) n'efface jamais de données. L'anonymisation est
  // irréversible : une boutique dont l'abonnement éditeur a expiré ne doit pas perdre ses clients en silence.
  it("n'anonymise personne tant que la licence est en mode dégradé, puis rattrape à la réactivation", () => {
    db.update(schema.entreprise).set({ dureeConservationDonneesJours: 30 }).run();
    const abonne = creerAbonne("690000011");
    creerAbonnement(abonne.idAbonne, "2025-01-01", "2025-01-31", "EXPIRE");
    const licence = db
      .insert(schema.licence)
      .values({ empreinteInstallation: "empreinte-test", dateExpirationAbonnement: "2025-12-31", derniereRevalidationReussie: "2026-01-01T00:00:00.000Z" })
      .returning()
      .get();

    const resultat = executerJobQuotidien(db, "2026-01-01");

    expect(resultat.abonnesAnonymises).toBe(0);
    expect(db.select().from(schema.abonne).where(eq(schema.abonne.idAbonne, abonne.idAbonne)).get()?.nom).not.toBe("Anonymisé");

    db.update(schema.licence).set({ dateExpirationAbonnement: "2027-12-31" }).where(eq(schema.licence.idLicence, licence.idLicence)).run();
    expect(executerJobQuotidien(db, "2026-01-02").abonnesAnonymises).toBe(1);
  });

  it("n'anonymise pas un abonné avec un abonnement encore ACTIF", () => {
    db.update(schema.entreprise).set({ dureeConservationDonneesJours: 30 }).run();
    const abonne = creerAbonne("690000010");
    creerAbonnement(abonne.idAbonne, "2025-01-01", "2027-01-31", "ACTIF");

    const resultat = executerJobQuotidien(db, "2026-01-01");

    expect(resultat.abonnesAnonymises).toBe(0);
  });
});

// 4.4 : J-7 courtoisie, J-3 relance ferme, J-1 dernier rappel. Le SMS dit qui écrit, pour quel abonnement et quand : les trois
// messages étaient identiques et muets sur l'expéditeur et l'opérateur, ce qui ne dit rien à un client qui a plusieurs abonnements.
describe("executerJobQuotidien — contenu des relances (4.4)", () => {
  function messagesEnvoyes(dateFin: string) {
    const abonne = creerAbonne("690000001");
    const sub = creerAbonnement(abonne.idAbonne, "2025-10-01", dateFin);
    const envoyes: string[] = [];
    const fournisseur: FournisseurNotification = { envoyer: (_canal, params) => (envoyes.push(params.message), { reussi: true, simule: true }) };
    executerJobQuotidien(db, "2025-10-29", fournisseur);
    return { envoyes, numero: sub.numeroAbonnement };
  }

  it("J-7 : ton de courtoisie, avec la boutique, la formule et l'échéance en clair", () => {
    const { envoyes } = messagesEnvoyes("2025-11-05");

    expect(envoyes).toEqual([
      "Boutique Test : Bonjour P N, votre abonnement CANAL+ formule EVASION arrive à échéance dans 7 jours, le 05/11/2025. Réabonnez-vous dès maintenant pour profiter de vos programmes sans coupure. Merci de votre fidélité !",
    ]);
  });

  it("J-3 : relance ferme", () => {
    const { envoyes } = messagesEnvoyes("2025-11-01");

    expect(envoyes).toHaveLength(1);
    expect(envoyes[0]).toContain("Boutique Test : P N, plus que 3 jours ! Votre formule CANAL+ EVASION");
    expect(envoyes[0]).toContain("expire le 01/11/2025");
    expect(envoyes[0]).toContain("pour éviter la suspension");
  });

  it("J-1 : dernier rappel, « demain »", () => {
    const { envoyes } = messagesEnvoyes("2025-10-30");

    expect(envoyes).toHaveLength(1);
    expect(envoyes[0]).toContain("dernier rappel");
    expect(envoyes[0]).toContain("expire demain, 30/10/2025");
  });
});

// Le client doit pouvoir répondre à la relance : le numéro de la boutique (appel et/ou WhatsApp) termine le SMS quand il est renseigné.
describe("executerJobQuotidien — contact de la boutique dans la relance (4.4)", () => {
  function messageDeRelance() {
    const abonne = creerAbonne("690000001");
    creerAbonnement(abonne.idAbonne, "2025-10-01", "2025-10-30");
    const envoyes: string[] = [];
    const fournisseur: FournisseurNotification = { envoyer: (_canal, params) => (envoyes.push(params.message), { reussi: true, simule: true }) };
    executerJobQuotidien(db, "2025-10-29", fournisseur);
    return envoyes[0];
  }

  it("termine le SMS par le téléphone et le WhatsApp de la boutique de l'abonnement", () => {
    db.update(schema.site).set({ telephone: "677 00 00 00", telephoneWhatsapp: "699 11 22 33" }).where(eq(schema.site.idSite, siteId)).run();

    expect(messageDeRelance().endsWith("Contact : 677 00 00 00 ou WhatsApp 699 11 22 33.")).toBe(true);
  });

  it("n'ajoute rien quand la boutique n'a renseigné aucun numéro (e-mail et site web ne vont pas dans un SMS)", () => {
    db.update(schema.site).set({ email: "contact@boutique.cm", siteWeb: "www.boutique.cm" }).where(eq(schema.site.idSite, siteId)).run();

    const message = messageDeRelance();

    expect(message).not.toContain("Contact");
    expect(message).not.toContain("boutique.cm");
  });
});
