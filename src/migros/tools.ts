import {
  searchProducts as apiSearchProducts,
  getProductDetails as apiGetProductDetails,
  getStock as apiGetStock,
  searchStores as apiSearchStores,
  searchRecipes as apiSearchRecipes,
  getRecipeDetails as apiGetRecipeDetails,
  getRecipe as apiGetRecipe,
  getOnlineProductCards as apiGetOnlineProductCards,
  isMigrosIdList,
} from "./migros.js";
import { uidsNeedingOnlinePrice } from "./online.js";
import { productIdsFromRecipe, recipeLanguage } from "./recipes.js";
import { plainText } from "./security.js";
import type { Channel } from "./schemas.js";

export async function searchProducts(query: string, language: string, channel: Channel = "both"): Promise<string> {
  const result = await apiSearchProducts(query, language, channel);

  if (result.productIds.length === 0) {
    return JSON.stringify({
      message: `No products found for "${query}"`,
      numberOfProducts: 0,
      productIds: [],
    });
  }

  let hint =
    "Use get_product_details with these product IDs for nutrition, ingredients, and the price and pack in stores and online.";
  if (channel === "online") {
    hint += " All of these can be ordered for home delivery (Migros Online); stores may not sell all of them.";
  } else if (channel === "store") {
    hint += " These come from the store catalogue; some may not be sold online.";
  }
  if (!result.onlineOnlyProductIds?.length) {
    return JSON.stringify(
      { channel, numberOfProducts: result.numberOfProducts, productIds: result.productIds, hint },
      null,
      2
    );
  }

  return JSON.stringify(
    {
      channel,
      numberOfProducts: result.numberOfProducts,
      productIds: result.productIds,
      onlineOnlyProductIds: result.onlineOnlyProductIds,
      hint:
        hint +
        " onlineOnlyProductIds (also in productIds) were found only by the Migros Online shop search, " +
        "for example 'Partner' products. They can be delivered and added to the shopping list, but stores don't sell them, so get_stock won't find them.",
    },
    null,
    2
  );
}

function formatNutrition(product: Record<string, unknown>): string | null {
  const productInfo = product.productInformation as Record<string, unknown> | undefined;
  const nutrients = (productInfo?.nutrientsInformation ?? product.nutrientsInformation) as
    { nutrientsTable?: { headers?: unknown[]; rows?: unknown[] } } | undefined;

  if (!nutrients?.nutrientsTable?.rows) return null;

  const table = nutrients.nutrientsTable;
  const headers = (table.headers as Array<{ label?: string; unit?: string }>) ?? [];
  const rows = (table.rows as Array<{ label?: string; values?: string[] }>) ?? [];

  if (rows.length === 0) return null;

  // Headers can be strings or objects with label/unit
  const headerLabels = headers.map((h) => {
    if (typeof h === "string") return h;
    return `${h.label ?? ""}${h.unit ? ` (${h.unit})` : ""}`;
  });

  const lines: string[] = [];
  lines.push(`| Nutrient | ${headerLabels.join(" | ")} |`);
  lines.push(`| --- | ${headerLabels.map(() => "---").join(" | ")} |`);

  for (const row of rows) {
    const values = (row.values ?? []).join(" | ");
    lines.push(`| ${row.label ?? ""} | ${values} |`);
  }

  return lines.join("\n");
}

function formatProduct(product: Record<string, unknown>): Record<string, unknown> {
  const p = product as Record<string, unknown>;
  const productInfo = p.productInformation as Record<string, unknown> | undefined;
  const mainInfo = productInfo?.mainInformation as Record<string, unknown> | undefined;

  // Brand can be top-level or nested in mainInformation
  const brandInfo = mainInfo?.brand as Record<string, unknown> | undefined;
  const brand = p.brand ?? brandInfo?.name;

  const formatted: Record<string, unknown> = {
    uid: p.uid,
    migrosId: p.migrosId,
    name: p.name ?? p.title,
    brand: brand,
    versioning: p.versioning,
    description: p.description,
  };

  // Ratings
  const rating = mainInfo?.rating as Record<string, unknown> | undefined;
  const ratings = (rating ?? p.ratings) as Record<string, unknown> | undefined;
  if (ratings) {
    formatted.ratings = {
      average: ratings.nbStars ?? ratings.average,
      count: ratings.nbReviews ?? ratings.count,
    };
  }

  // Ingredients
  const ingredients = mainInfo?.ingredients ?? p.ingredients;
  if (ingredients) {
    // Migros sends the ingredient list as HTML; pass it on as plain text.
    formatted.ingredients = plainText(String(ingredients));
  }

  // Allergens
  const allergens = mainInfo?.allergens ?? mainInfo?.allergenIndication ?? p.allergenText;
  if (allergens) {
    formatted.allergens = allergens;
  }

  // Nutrition table (formatted as markdown)
  const nutritionTable = formatNutrition(product);
  if (nutritionTable) {
    formatted.nutrition = nutritionTable;
  }

  // Categories
  const categories = p.categories as Array<Record<string, unknown>> | undefined;
  if (categories && categories.length > 0) {
    formatted.categories = categories.map((c) => c.name ?? c.code).filter(Boolean);
  }

  // GTINs
  if (p.gtins) {
    formatted.gtins = p.gtins;
  }

  return formatted;
}

const BASE_UNITS: Record<string, [number, "g" | "ml"]> = {
  g: [1, "g"],
  kg: [1000, "g"],
  ml: [1, "ml"],
  cl: [10, "ml"],
  dl: [100, "ml"],
  l: [1000, "ml"],
};

/** "1.75l" → 1750 ml, "4 × 400 g" → 1600 g; ranges and pieces → undefined. */
export function packAmount(quantity: unknown): { amount: number; base: "g" | "ml" } | undefined {
  if (typeof quantity !== "string") return undefined;
  const m = /^\s*(?:(\d+)\s*[×x]\s*)?(\d+(?:[.,]\d+)?)\s*(kg|g|ml|cl|dl|l)\s*$/i.exec(quantity);
  if (!m) return undefined;
  const [factor, base] = BASE_UNITS[m[3].toLowerCase()];
  return { amount: Number(m[1] ?? 1) * Number(m[2].replace(",", ".")) * factor, base };
}

/**
 * Migros sometimes reports a unit price that can't be right, e.g. CHF
 * 185.71/100ml for 1.75 l at CHF 3.25 (the pack read as 1.75 ml). When the
 * price and pack give a unit price more than 2× off, use that one instead.
 */
export function checkedUnitPrice(
  price: number,
  quantity: unknown,
  unitPrice: { value: number; unit: string }
): { value: number; note?: string } {
  const pack = packAmount(quantity);
  const per = packAmount(/^\d/.test(unitPrice.unit) ? unitPrice.unit : `1${unitPrice.unit}`);
  if (!pack || !per || pack.base !== per.base || pack.amount <= 0 || price <= 0) return { value: unitPrice.value };
  const expected = (price * per.amount) / pack.amount;
  const ratio = unitPrice.value / expected;
  if (ratio <= 2 && ratio >= 0.5) return { value: unitPrice.value };
  const value = Math.round(expected * 100) / 100;
  return {
    value,
    note: `Migros reports CHF ${unitPrice.value}/${unitPrice.unit}, which doesn't fit CHF ${price} for ${String(quantity)}; recomputed.`,
  };
}

/** Price, unit price, promotion price and pack from a product's `offer` (store details or an online card). */
export function offerFields(product: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const offer = product.offer as Record<string, unknown> | undefined;
  const offerPrice = offer?.price as Record<string, unknown> | undefined;
  // Some products come without a price (e.g. out of season): leave it out
  // rather than showing "CHF undefined".
  if (offerPrice && offerPrice.advertisedDisplayValue != null) {
    out.price = `CHF ${offerPrice.advertisedDisplayValue}`;
    const unitPrice = offerPrice.unitPrice as Record<string, unknown> | undefined;
    if (unitPrice && unitPrice.value != null) {
      const price = typeof offerPrice.advertisedValue === "number" ? offerPrice.advertisedValue : NaN;
      const checked: { value: unknown; note?: string } =
        typeof unitPrice.value === "number" && typeof unitPrice.unit === "string" && Number.isFinite(price)
          ? checkedUnitPrice(price, offer?.quantity, { value: unitPrice.value, unit: unitPrice.unit })
          : { value: unitPrice.value };
      out.unitPrice = `CHF ${checked.value}/${unitPrice.unit}`;
      if (checked.note) out.unitPriceNote = checked.note;
    }
  }
  const promoPrice = offer?.promotionPrice as Record<string, unknown> | undefined;
  if (promoPrice?.advertisedDisplayValue) {
    out.promoPrice = `CHF ${promoPrice.advertisedDisplayValue}`;
  }
  if (offer?.quantity) {
    out.quantity = offer.quantity;
  }
  return out;
}

/** The store offer: price and pack in Migros stores, from the in-store details. */
function storeOffer(product: Record<string, unknown>): Record<string, unknown> {
  const out = offerFields(product);
  const availability = product.productAvailability as Record<string, unknown> | undefined;
  if (availability && typeof availability === "object" && "isAvailable" in availability) {
    out.isAvailable = availability.isAvailable;
  }
  if (out.price === undefined) {
    out.note = "No store price: Migros stores don't sell this product, or not at the moment.";
  }
  return out;
}

type Hint = { type?: unknown };

function hintsOf(card: Record<string, unknown>): string[] {
  const offer = card.offer as Record<string, unknown> | undefined;
  const hints = (offer?.hints as Hint[] | null | undefined) ?? [];
  return hints.map((h) => String(h?.type ?? "")).filter(Boolean);
}

/**
 * How the online shop delivers a product: "frozen" (in a freezer box) or
 * "chilled" (in a cool bag), from the card's FROZEN hint and its freshness
 * picto. Products delivered at room temperature have neither.
 */
export function storageOf(card: Record<string, unknown>): "frozen" | "chilled" | undefined {
  if (hintsOf(card).includes("FROZEN")) return "frozen";
  const offer = card.offer as Record<string, unknown> | undefined;
  const pictos = (offer?.pictos as Array<Record<string, unknown>> | undefined) ?? [];
  for (const p of pictos) {
    if (p?.type !== "FRESHNESS") continue;
    const path = String(p.imagePath ?? "");
    if (/\/FROZEN\b/.test(path)) return "frozen";
    if (/\/FRESH\b/.test(path)) return "chilled";
  }
  return undefined;
}

/**
 * The online offer: what Migros Online (home delivery) sells under this
 * product id, which can be a different pack and price than in stores, and
 * whether it can be ordered at all.
 */
export function onlineOffer(card: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const offer = card.offer as Record<string, unknown> | undefined;
  const fields = offerFields(card);
  const hints = hintsOf(card);
  const availability = card.productAvailability;

  if (availability === "INSTORE_ONLY" || hints.includes("OFFLINE_PRODUCT")) {
    out.orderable = false;
    out.reason = "Sold in stores only, not by Migros Online.";
  } else if (fields.price === undefined || hints.includes("UNKNOWN_AVAILABILITY")) {
    out.orderable = false;
    out.reason = "Migros Online has no offer for it at the moment (unavailable for delivery).";
  } else {
    out.orderable = true;
  }
  // Where Migros sells it (ONLINE_ONLY, ONLINE_AND_INSTORE, INSTORE_ONLY). Not "availability":
  // in the basket tools that word is the stock status (AVAILABLE, INSUFFICIENT_STOCK, …).
  if (typeof availability === "string") out.salesChannel = availability;
  Object.assign(out, fields);

  if (offer?.isVariableWeight === true) {
    out.variableWeight = true;
    out.weightNote =
      "Sold by weight: the pack weighs within the range shown and is charged by its exact weight. The basket quantity counts packs.";
  }
  if (typeof offer?.maxOrderableQuantity === "number") out.maxOrderableQuantity = offer.maxOrderableQuantity;

  const badges = (offer?.badges as Array<Record<string, unknown>> | undefined) ?? [];
  if (badges.some((b) => b?.type === "PARTNER")) {
    out.partner = true;
  }

  const moId = card.migrosOnlineId;
  if (typeof moId === "string" || typeof moId === "number") {
    out.migrosOnlineId = String(moId);
    if (/^\d+$/.test(String(moId))) {
      out.url = `https://www.migros.ch/de/product/mo/${moId}`;
    }
  }
  return out;
}

/** "400g" and "400 g" are the same pack; "400g" and "4 × 400 g" are not. */
function samePack(a: unknown, b: unknown): boolean {
  const norm = (v: unknown) => String(v).replace(/\s+/g, "").toLowerCase();
  return norm(a) === norm(b);
}

/**
 * One product as get_product_details shows it: product information at the
 * top, then the store and/or online offer, each in its own object, so a
 * price or pack is never mistaken for the other channel's.
 */
export function describeProduct(
  details: Record<string, unknown> | undefined,
  card: Record<string, unknown> | undefined,
  channel: Channel
): Record<string, unknown> {
  const out = formatProduct(details ?? card ?? {});
  if (!out.categories && card) {
    const breadcrumb = card.breadcrumb as Array<Record<string, unknown>> | undefined;
    if (breadcrumb?.length) out.categories = breadcrumb.map((c) => c.name).filter(Boolean);
  }
  const storage = card ? storageOf(card) : undefined;
  if (storage) out.storage = storage;

  if (channel !== "online") {
    out.store = details ? storeOffer(details) : { note: "Not in the store catalogue: Migros stores don't sell it." };
  }
  if (channel !== "store") {
    out.online = card ? onlineOffer(card) : { orderable: false, reason: "Not found in the Migros Online shop." };
  }
  const store = out.store as Record<string, unknown> | undefined;
  const online = out.online as Record<string, unknown> | undefined;
  if (store?.quantity && online?.quantity && !samePack(store.quantity, online.quantity)) {
    out.packDiffers = `Stores sell ${store.quantity}, Migros Online sells ${online.quantity}. Use the online pack and price for a delivery order.`;
  }
  if (!details) {
    out.source = "Migros Online shop only (no nutrition or ingredients for this product)";
  }
  return out;
}

export async function getProductDetails(productIds: string[], channel: Channel = "both"): Promise<string> {
  const products = ((await apiGetProductDetails(productIds)) ?? []) as Record<string, unknown>[];

  // Online cards are asked for by uid, so migrosIds (12+ digits) go through
  // the uids the store details returned. With channel "store", only products
  // without a store price need them (online-only products such as "Partner").
  const uids = isMigrosIdList(productIds)
    ? products.map((p) => String(p.uid ?? "")).filter((u) => /^\d+$/.test(u))
    : [...new Set([...productIds, ...products.map((p) => String(p.uid ?? ""))])].filter((u) => /^\d+$/.test(u));
  const needOnline = channel === "store" ? uidsNeedingOnlinePrice(productIds, products) : uids;
  const cards = (await apiGetOnlineProductCards(needOnline)) as Record<string, unknown>[];
  const cardByUid = new Map(cards.map((c) => [String(c.uid), c]));

  const formatted = products.map((p) => {
    const card = cardByUid.get(String(p.uid));
    cardByUid.delete(String(p.uid));
    // An online-only product in "store" mode still shows its online offer: it's the only one it has.
    const show: Channel = channel === "store" && card ? "both" : channel;
    return describeProduct(p, card, show);
  });
  for (const card of cardByUid.values()) {
    formatted.push(describeProduct(undefined, card, channel === "store" ? "both" : channel));
  }

  if (formatted.length === 0) {
    return JSON.stringify({
      message: "No product details found for the given IDs",
      productIds,
    });
  }

  return JSON.stringify(formatted, null, 2);
}

export async function getStock(productId: string, storeId: string): Promise<string> {
  const result = await apiGetStock(productId, storeId);

  if (result.stock === null) {
    return JSON.stringify({
      productId,
      storeId,
      inStock: null,
      message:
        "No stock data for this product at this store: it may not be sold there, or Migros has no data. Unknown, not out of stock.",
    });
  }

  return JSON.stringify({
    productId,
    storeId,
    inStock: result.stock > 0,
    stock: result.stock,
    note: "Stock is updated once a day and is approximate.",
  });
}

export async function searchStores(query: string): Promise<string> {
  const stores = await apiSearchStores(query);

  if (!stores || stores.length === 0) {
    return JSON.stringify({
      message: `No stores found for "${query}"`,
    });
  }

  return JSON.stringify(stores, null, 2);
}

// ---------------------------------------------------------------------------
// Recipes (Migusto)
// ---------------------------------------------------------------------------

export async function searchRecipes(args: {
  query?: string;
  ingredients?: string[];
  language?: string;
  limit?: number;
  offset?: number;
}): Promise<string> {
  // Migusto only serves German, French, and Italian — no English content.
  const lang = recipeLanguage(args.language);

  const result = await apiSearchRecipes(
    { query: args.query, ingredients: args.ingredients, limit: args.limit ?? 20, offset: args.offset ?? 0 },
    lang
  );

  const list = result.recipes;
  return JSON.stringify(
    {
      count: list.length,
      total: result.total,
      language: lang,
      recipes: list,
      hint:
        list.length > 0
          ? "Use get_recipe_details with a slug for ingredients + instructions. Use get_recipe_products with the recipe id (NOT slug) to get Migros products (uids) you can add to the list."
          : "No recipes matched. Try different search terms. Note: Migusto only serves de/fr/it content.",
    },
    null,
    2
  );
}

export async function getRecipeDetails(args: { slug: string; language?: string }): Promise<string> {
  const result = await apiGetRecipeDetails(args.slug, recipeLanguage(args.language));
  return JSON.stringify(result, null, 2);
}

/**
 * Product details for recipe product ids. Recipes name products by migrosId
 * (12 digits); the basket wants the uid, which the product details carry.
 * Returns [] instead of failing, so the ids still come back.
 */
async function recipeProductDetails(ids: string[]): Promise<Record<string, unknown>[]> {
  const migrosIds = ids.filter((id) => isMigrosIdList([id]));
  const uids = ids.filter((id) => !isMigrosIdList([id]));
  const lists = await Promise.all(
    [migrosIds, uids]
      .filter((group) => group.length > 0)
      .map((group) => apiGetProductDetails(group).catch(() => [] as unknown[]))
  );
  return lists.flat() as Record<string, unknown>[];
}

/** One recipe product, matched to its product details if there are any. */
export function recipeProduct(id: string, details: Record<string, unknown>[]): Record<string, unknown> {
  const match = details.find((d) => String(d.migrosId) === id || String(d.uid) === id);
  if (!match) return isMigrosIdList([id]) ? { migrosId: id } : { uid: id };
  const f = { ...formatProduct(match), ...offerFields(match) };
  const out: Record<string, unknown> = {
    uid: f.uid !== undefined ? String(f.uid) : undefined,
    migrosId: f.migrosId !== undefined ? String(f.migrosId) : undefined,
    name: f.name,
    brand: f.brand,
    versioning: f.versioning,
    price: f.price,
    promoPrice: f.promoPrice,
    quantity: f.quantity,
  };
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

export async function getRecipeProducts(args: {
  recipeId: string;
  language?: string;
  limit?: number;
  offset?: number;
}): Promise<string> {
  const lang = recipeLanguage(args.language);
  const recipe = await apiGetRecipe(args.recipeId, lang);
  const all = productIdsFromRecipe(recipe);
  const offset = args.offset ?? 0;
  const page = all.slice(offset, offset + (args.limit ?? 50));

  const details = page.length > 0 ? await recipeProductDetails(page) : [];
  const products = page.map((id) => recipeProduct(id, details));
  const productIds = products.map((p) => p.uid).filter((uid): uid is string => typeof uid === "string");

  return JSON.stringify(
    {
      recipeId: String(recipe.id ?? args.recipeId),
      title: recipe.title,
      language: lang,
      count: products.length,
      total: all.length,
      products,
      productIds,
      hint:
        all.length > 0
          ? "productIds are uids for add_to_shopping_list. These are the products Migusto suggests for the recipe; for other ingredients use search_products. price and quantity are the store offer: Migros Online may sell a different pack at a different price, so for a delivery order check get_product_details (online)."
          : "Migusto suggests no products for this recipe. Use get_recipe_details for the ingredient list and search_products for each ingredient.",
    },
    null,
    2
  );
}
