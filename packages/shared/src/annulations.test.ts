import { describe, it, expect } from "vitest";
import { soldeFacture, soldeTotalDu } from "./solde-facture.js";
import { decrireEntreeAudit } from "./description-audit.js";

describe("vente annulée", () => {
  const annulee = { idFacture: 1, type: "VENTE" as const, montantTotal: 5000, factureOrigineId: null, annuleeLe: "2026-10-02 09:00:00" };
  const due = { idFacture: 2, type: "VENTE" as const, montantTotal: 3000, factureOrigineId: null, annuleeLe: null };
  // l'encaissement annulé et son annulation se compensent
  const paiements = [
    { idFacture: 1, montant: 5000 },
    { idFacture: 1, montant: -5000 },
  ];

  it("n'est plus due par le client", () => {
    expect(soldeFacture(annulee, [annulee, due], paiements)).toBe(0);
    expect(soldeTotalDu([annulee, due], paiements)).toBe(3000);
  });

  it("se lit en français dans le journal d'activité", () => {
    const entree = decrireEntreeAudit({
      action: "CREATION",
      tableCible: "paiement",
      idCible: "8",
      valeurAvant: null,
      valeurApres: JSON.stringify({ annulationDe: 7, statut: "ANNULEE" }),
    });
    expect(entree.changements).toEqual([
      { champ: "Annule le paiement n°", avant: null, apres: "7" },
      { champ: "Statut", avant: null, apres: "Annulée" },
    ]);
  });
});
