import { describe, it, expect, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { creerDbTest, type Db } from "../../test-utils/db.js";
import * as schema from "../../db/schema.js";

// Demandé par la boutique : « FACTURE N° 1226-1 » (mois, année, puis numéro d'ordre dans le mois, qui repart à 1).
let db: Db;
let siteId: number;
let userId: number;

beforeEach(() => {
  db = creerDbTest();
  const ent = db.insert(schema.entreprise).values({ nom: "Boutique Test" }).returning().get();
  siteId = db.insert(schema.site).values({ idEntreprise: ent.idEntreprise, nom: "Site A" }).returning().get().idSite;
  userId = db.insert(schema.utilisateur).values({ siteId, nom: "A", prenom: "B", identifiant: "ab", motDePasseHash: "h", role: "ADMINISTRATEUR" }).returning().get().idUser;
});

const facturer = (dateCreation: string, extra: Partial<typeof schema.facture.$inferInsert> = {}) => {
  const id = db.insert(schema.facture).values({ siteId, creePar: userId, montantTotal: 1000, statut: "VALIDEE", dateCreation, ...extra }).returning().get().idFacture;
  return db.select().from(schema.facture).where(eq(schema.facture.idFacture, id)).get()!;
};

describe("numéro de facture", () => {
  it("porte le mois, l'année puis le rang dans le mois", () => {
    expect(facturer("2026-12-03 09:00:00").numero).toBe("1226-1");
    expect(facturer("2026-12-31 22:00:00").numero).toBe("1226-2");
  });

  it("repart à 1 chaque mois, à l'heure de Douala (UTC+1) et non à l'heure UTC", () => {
    expect(facturer("2026-12-31 22:30:00").numero).toBe("1226-1");
    // 23 h 30 UTC le 31 décembre : il est déjà 0 h 30 le 1er janvier à Douala
    expect(facturer("2026-12-31 23:30:00").numero).toBe("0127-1");
    expect(facturer("2027-01-02 10:00:00").numero).toBe("0127-2");
    expect(facturer("2026-12-05 10:00:00").numero).toBe("1226-2");
  });

  it("les avoirs suivent la même série que les factures", () => {
    const facture = facturer("2026-12-03 09:00:00");
    expect(facturer("2026-12-04 09:00:00", { type: "AVOIR", factureOrigineId: facture.idFacture, montantTotal: -1000 }).numero).toBe("1226-2");
  });

  it("un numéro n'est jamais réutilisé, même si la dernière facture du mois est supprimée", () => {
    facturer("2026-12-03 09:00:00");
    const derniere = facturer("2026-12-04 09:00:00", { statut: "BROUILLON" }); // seule une vente sans encaissement s'efface
    db.delete(schema.facture).where(eq(schema.facture.idFacture, derniere.idFacture)).run();

    expect(facturer("2026-12-05 09:00:00").numero).toBe("1226-3");
  });

  it("un numéro déjà fourni (reprise de données) est conservé tel quel", () => {
    expect(facturer("2026-12-03 09:00:00", { numero: "ANCIEN-7" }).numero).toBe("ANCIEN-7");
  });
});
