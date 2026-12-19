// Current promotions. Migros' own promotion search ignores the search term and
// returns only ids, so a term goes through the product search instead and the
// products with a promotion are kept.

import { swissDate } from "../dates.js";
import { getProductDetails, getPromotions as currentPromotions, searchProducts } from "./migros.js";
import { offerFields } from "./tools.js";

type Product = Record<string, unknown>;

const BATCH = 50;
/** Products looked at for a search term: the search returns 100 at most. */
const MAX_SEARCHED = 100;

export interface PromotionSource {
  search(query: string): Promise<string[]>;
  current(): Promise<string[]>;
  details(ids: string[]): Promise<Product[]>;
}

const live: PromotionSource = {
  search: async (query) => (await searchProducts(query, "de", "store")).productIds.map(String),
  current: async () =>
    (await currentPromotions()).filter((i) => i.type === "PRODUCT").map((i) => String(i.id)),
  details: async (ids) => (await getProductDetails(ids)) as Product[],
};

/** The promotion of one product, or undefined if it has none or it is over. */
export function promotionOf(product: Product, today: string): Product | undefined {
  const offer = product.offer as Product | undefined;
  const badges = ((offer?.badges as Product[] | undefined) ?? []).filter((b) => b && typeof b === "object");
  const promoted = offer?.promotionPrice || badges.some((b) => /PROMOTION/.test(String(b.type)));
  const range = offer?.promotionDateRange as { startDate?: string; endDate?: string } | undefined;
  if (!promoted || (range?.endDate && range.endDate < today)) return undefined;
  const { price, promoPrice, unitPrice, quantity } = offerFields(product);
  return {
    productId: String(product.uid),
    name: product.title ?? product.name,
    quantity,
    price,
    promoPrice,
    unitPriceWithoutPromotion: unitPrice,
    conditions: badges.map((b) => b.description).filter(Boolean),
    validFrom: range?.startDate,
    validUntil: range?.endDate,
    ...(range?.startDate && range.startDate > today ? { startsLater: true } : {}),
  };
}

export async function getPromotions(query: string, limit = 30, source: PromotionSource = live, now = new Date()) {
  const term = query.trim();
  const ids = (term ? await source.search(term) : await source.current()).slice(0, term ? MAX_SEARCHED : Math.min(limit, BATCH));
  const batches: string[][] = [];
  for (let i = 0; i < ids.length; i += BATCH) batches.push(ids.slice(i, i + BATCH));
  const products = (await Promise.all(batches.map((b) => source.details(b)))).flat();
  const today = swissDate(now);
  const found = products.flatMap((p) => promotionOf(p, today) ?? []);
  return {
    query: term || undefined,
    count: Math.min(found.length, limit),
    promotions: found.slice(0, limit),
    hint: term
      ? `Checked the ${ids.length} best matches in the Migros stores' range. A conditions entry like "Ab 2 Stück" must be met for the price.`
      : "A selection of the current promotions. Give a query such as Poulet or Kaffee for one kind of product.",
  };
}
