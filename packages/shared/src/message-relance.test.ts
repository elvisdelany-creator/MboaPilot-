import { describe, it, expect } from "vitest";
import { delaiEcheance, messageRelanceEcheance, salutation } from "./message-relance.js";

const base = { entreprise: "NEXT SERVICES", famille: "CANAL+", formule: "ACCESS", client: { civilite: "M" as const, prenom: "Jean", nom: "NGA", numeroAbonneCanal: "15290946" }, dateFin: "20/12/2026" };

// 4.4 : J-7 courtoisie, J-3 relance ferme, J-1 dernier rappel — le client sait qui lui écrit, pour quel abonnement et quand. Textes validés par la boutique.
describe("messageRelanceEcheance", () => {
  it("rappel anticipé : courtoisie, avec la boutique, la civilité, la formule, le n° d'abonné et l'échéance", () => {
    expect(messageRelanceEcheance({ ...base, joursRestants: 10, rang: 3, contact: "Contact : 677 00 00 00." })).toBe(
      "NEXT SERVICES : Bonjour M. NGA, votre abonnement CANAL+ formule ACCESS (abonné n° 15290946) arrive à échéance dans 10 jours, le 20/12/2026. Réabonnez-vous dès maintenant pour profiter de vos programmes sans coupure. Contact : 677 00 00 00. Merci de votre fidélité !",
    );
  });

  it("trois jours avant : relance ferme", () => {
    expect(messageRelanceEcheance({ ...base, joursRestants: 3, rang: 2 })).toBe(
      "NEXT SERVICES : M. NGA, plus que 3 jours ! Votre formule CANAL+ ACCESS (abonné n° 15290946) expire le 20/12/2026. Réabonnez-vous vite pour éviter la suspension.",
    );
  });

  it("la veille : dernier rappel, « demain »", () => {
    expect(messageRelanceEcheance({ ...base, joursRestants: 1, rang: 1 })).toBe(
      "NEXT SERVICES : M. NGA, dernier rappel : votre formule CANAL+ ACCESS (abonné n° 15290946) expire demain, 20/12/2026. Réabonnez-vous sans attendre et ne manquez rien.",
    );
  });

  it("le jour même : « aujourd'hui », jamais « dans 0 jours », et sans répétition", () => {
    const m = messageRelanceEcheance({ ...base, joursRestants: 0, rang: 1 });
    expect(m).toContain("expire aujourd'hui, 20/12/2026");
    expect(m).not.toContain("dans 0");
    expect(m.match(/aujourd'hui/g)).toHaveLength(1);
  });

  it("sans n° d'abonné ni boutique : rien n'est inventé, et la phrase commence par une majuscule", () => {
    const m = messageRelanceEcheance({ ...base, entreprise: " ", client: { prenom: "marie", nom: "Essomba" }, joursRestants: 3, rang: 2 });
    expect(m.startsWith("Marie Essomba, plus que 3 jours")).toBe(true);
    expect(m).not.toContain("abonné n°");
  });
});

describe("salutation", () => {
  it("suit la civilité de la fiche, sinon dit prénom et nom : on ne devine pas", () => {
    expect(salutation({ civilite: "MME", prenom: "Awa", nom: "Mbia" })).toBe("Mme Mbia");
    expect(salutation({ civilite: null, prenom: "Camille", nom: "Mbia" })).toBe("Camille Mbia");
  });
});

describe("delaiEcheance", () => {
  it("dit « aujourd'hui », « demain » ou « dans N jours »", () => {
    expect(delaiEcheance(0)).toBe("aujourd'hui");
    expect(delaiEcheance(1)).toBe("demain");
    expect(delaiEcheance(5)).toBe("dans 5 jours");
  });
});

describe("bords", () => {
  it("une échéance déjà dépassée n'est jamais présentée comme à venir", () => {
    expect(delaiEcheance(-1)).toBe("aujourd'hui");
  });

  it("sans contact (absent, vide ou espaces), le message est le même", () => {
    const sans = messageRelanceEcheance({ ...base, joursRestants: 3, rang: 2 });
    expect(messageRelanceEcheance({ ...base, joursRestants: 3, rang: 2, contact: "   " })).toBe(sans);
  });
});
