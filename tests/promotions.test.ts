import { describe, expect, it } from "vitest";
import { getPromotions, type PromotionSource } from "../src/migros/promotions.js";

const now = new Date("2026-12-19T12:00:00Z");
const product = (uid: number, offer: object) => ({ uid, title: `P${uid}`, offer });
const promo = (startDate: string, endDate: string) => ({
  price: { advertisedDisplayValue: "8.–", advertisedValue: 8 },
  promotionPrice: { advertisedDisplayValue: "6.72" },
  promotionDateRange: { startDate, endDate },
  badges: [
    { type: "PERCENTAGE_PROMOTION", description: "16%" },
    { type: "MINIMUM_PIECES", description: "Ab 2 Stück" },
  ],
});

const source: PromotionSource = {
  search: async (q) => (q === "Kaffee" ? ["1", "2", "3", "4"] : []),
  current: async () => ["4"],
  details: async (ids) =>
    [
      product(1, promo("2026-12-17", "2026-12-24")),
      product(2, promo("2026-12-10", "2026-12-18")),
      product(3, { price: { advertisedDisplayValue: "5.00" }, badges: [{ type: "NEW", description: "Neu" }] }),
      product(4, promo("2026-12-22", "2026-12-28")),
    ].filter((p) => ids.includes(String(p.uid))),
};

describe("getPromotions", () => {
  it("keeps the matching products that are on promotion, with their conditions", async () => {
    const r = await getPromotions("Kaffee", 30, source, now);
    expect(r.promotions).toMatchObject([
      { productId: "1", price: "CHF 8.–", promoPrice: "CHF 6.72", conditions: ["16%", "Ab 2 Stück"], validUntil: "2026-12-24" },
      { productId: "4", startsLater: true },
    ]);
  });

  it("says so when there is none, and lists current ones without a query", async () => {
    expect((await getPromotions("Tee", 30, source, now)).count).toBe(0);
    expect((await getPromotions("", 30, source, now)).promotions).toHaveLength(1);
  });
});
