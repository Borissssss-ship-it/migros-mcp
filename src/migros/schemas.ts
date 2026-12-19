import { z } from "zod";

// ---------------------------------------------------------------------------
// Limits. The AI fills these in, and can be steered by text it read: an id goes
// into a Migros URL only if it is a plain id, and nothing is unbounded.
// ---------------------------------------------------------------------------

/** Product, store, order and receipt ids: digits and letters, as Migros uses them. */
export const ID_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;
const MAX_QUERY = 200;
const MAX_IDS = 50;
/** More of one product than a household buys at once; catches a slip like 10000. */
export const MAX_QUANTITY = 999;

const id = (what: string) =>
  z.string().regex(ID_PATTERN, `${what} must be a plain id from Migros (letters, digits, - or _)`);
const query = () => z.string().max(MAX_QUERY);
const language = () => z.string().max(5);
const listId = () => z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

// ---------------------------------------------------------------------------
// Anonymous: products, stores, promotions
// ---------------------------------------------------------------------------

/**
 * Stores and the online shop (home delivery) sell many products in different
 * packs and at different prices, and some products in only one of them.
 */
const channel = () =>
  z
    .enum(["store", "online", "both"])
    .optional()
    .describe('Which shop: "store" (Migros stores), "online" (Migros Online home delivery) or "both". Default: both.');

export const SearchProductsSchema = z.object({
  query: query().describe("Search query for Migros products"),
  language: language().optional().default("de").describe("Language for results (de, fr, it, en). Default: de"),
  channel: channel(),
});

export const GetProductDetailsSchema = z.object({
  productIds: z
    .array(id("productIds"))
    .min(1)
    .max(MAX_IDS)
    .describe("Array of product IDs (UIDs) to get details for. Get these from search_products first."),
  channel: channel(),
});

export type Channel = "store" | "online" | "both";

export const SearchStoresSchema = z.object({
  query: query().describe("Search query for Migros stores (city name, zip code, etc.)"),
});

export const GetStockSchema = z.object({
  productId: id("productId").describe("Product UID to check stock for. Get this from search_products."),
  storeId: id("storeId").describe("Store ID (costCenterId) to check stock at. Get this from search_stores."),
});

export const GetPromotionsSchema = z.object({
  query: query().optional().default("").describe("Optional search query to filter promotions"),
});

// ---------------------------------------------------------------------------
// Anonymous: recipes (Migusto)
// ---------------------------------------------------------------------------

export const SearchRecipesSchema = z.object({
  query: query().optional().describe("Free-text search term, e.g. 'pasta carbonara'."),
  ingredients: z
    .array(z.string().max(100))
    .max(20)
    .optional()
    .describe("Filter to recipes that use these ingredients."),
  language: language().optional().describe("Language code: de, fr, it. Default: de."),
  limit: z.number().int().min(1).max(50).optional().describe("Max recipes to return. Default: 20."),
  offset: z.number().int().min(0).max(10_000).optional().describe("0-based offset for pagination."),
});

export const GetRecipeDetailsSchema = z.object({
  slug: z
    .string()
    .max(300)
    .describe("Recipe slug from search_recipes (the URL-safe name, e.g. 'marroni-aus-dem-ofen')."),
  language: language().optional().describe("Language code: de, fr, it. Default: de."),
});

export const GetRecipeProductsSchema = z.object({
  recipeId: z.string().max(20).describe("Numeric recipe id from search_recipes (e.g. '39632'). NOT the slug."),
  language: language().optional().describe("Language code: de, fr, it. Default: de."),
  limit: z.number().int().min(1).max(100).optional().describe("Max products to return. Default: 50."),
  offset: z.number().int().min(0).max(10_000).optional().describe("0-based offset for pagination."),
});

