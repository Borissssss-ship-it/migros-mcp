/**
 * Unit tests for online-only products such as "Partner" products (issue #8).
 * No network: the HTTP layer is replaced by a fake.
 */

import { describe, it } from "vitest";
import assert from "node:assert/strict";
import {
  getOnlineCards,
  mergeSearchResults,
  uidsNeedingOnlinePrice,
  onlineCardsBody,
  onlineSearchBody,
  onlineWarehouseId,
  productIdsFromOnlineSearch,
  searchOnline,
  type Post,
} from "../src/migros/online.js";
import { checkedUnitPrice, describeProduct, onlineOffer, packAmount, storageOf } from "../src/migros/tools.js";

/** A fake transport that records each call and answers with `reply`. */
function fakePost(reply: { status: number; data: unknown }) {
  const calls: Array<{ url: string; body: any; headers: Record<string, string> }> = [];
  const post: Post = async (url, body, headers) => {
    calls.push({ url, body, headers });
    return reply;
  };
  return { post, calls };
}

// Shaped like the website's product card for a partner product (08.11.2026).
const partnerCard = {
  brand: "Barilla",
  breadcrumb: [
    { id: "7494735", name: "Pasta, Würzmittel & Konserven" },
    { id: "7494976", name: "Teigwaren" },
  ],
  description: "Barilla · Penne Rigate · Glutenfrei",
  isConsignmentProduct: false,
  isMgbCompatible: true,
  migrosOnlineId: "222716",
  name: "Penne Rigate",
  offer: {
    badges: [{ description: "Partner", type: "PARTNER" }],
    channel: { offerType: "ONLINE", warehouseId: 2 },
    price: {
      advertisedDisplayValue: "3.50",
      advertisedValue: 3.5,
      unitPrice: { unit: "100g", value: 0.88 },
    },
    quantity: "400 g",
    quantityPrice: "0.88/100g",
    type: "STANDARD",
  },
  productAvailability: "ONLINE_ONLY",
  title: "Barilla · Penne Rigate · Glutenfrei",
  uid: 100040201,
  versioning: "Glutenfrei",
};

describe("online search request", () => {
  it("picks the website's default warehouse per language", () => {
    assert.equal(onlineWarehouseId("de"), 2);
    assert.equal(onlineWarehouseId("it"), 2);
    assert.equal(onlineWarehouseId("fr"), 1);
    assert.equal(onlineWarehouseId("en"), 1);
    assert.equal(onlineWarehouseId("xx"), 2);
    assert.equal(onlineWarehouseId(undefined), 2);
  });

  it("sends the same body as the website in order-online mode, without sponsored products", () => {
    assert.deepEqual(onlineSearchBody("barilla glutenfrei", "de"), {
      query: "barilla glutenfrei",
      language: "de",
      storeType: "ONLINE",
      warehouseId: 2,
      sortFields: [],
      sortOrder: "asc",
      from: 0,
      limit: 100,
      filters: {},
      searchAlgorithm: "DEFAULT",
      enabledSponsoredProducts: false,
    });
  });

  it("posts to the online search with the guest token and returns product ids", async () => {
    const { post, calls } = fakePost({
      status: 200,
      data: { items: [{ id: 100040201, type: "PRODUCT" }], numberOfProducts: 1 },
    });
    const ids = await searchOnline("barilla penne glutenfrei", "de", "guest-token", post);
    assert.deepEqual(ids, ["100040201"]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://www.migros.ch/product-display/public/v2/products/search");
    assert.equal(calls[0].headers.leshopch, "guest-token");
    assert.equal(calls[0].headers["migros-language"], "de");
    assert.equal(calls[0].body.storeType, "ONLINE");
  });

  it("sends the language header only for a plain two-letter code", async () => {
    const { post, calls } = fakePost({ status: 200, data: { items: [] } });
    await searchOnline("x", "de\r\nX-Evil: 1", "t", post);
    assert.equal("migros-language" in calls[0].headers, false);
  });

  it("throws on an error status, so the caller can fall back", async () => {
    const { post } = fakePost({ status: 403, data: "blocked" });
    await assert.rejects(searchOnline("x", "de", "t", post), /403/);
  });
});

describe("productIdsFromOnlineSearch", () => {
  it("keeps products only, in order, as strings", () => {
    const ids = productIdsFromOnlineSearch({
      items: [
        { id: 100002154, type: "PRODUCT" },
        { id: 5, type: "GROUPED_PROMOTION" },
        { id: "100040201", type: "PRODUCT" },
        { type: "PRODUCT" },
      ],
    });
    assert.deepEqual(ids, ["100002154", "100040201"]);
  });

  it("handles empty or odd answers", () => {
    assert.deepEqual(productIdsFromOnlineSearch(null), []);
    assert.deepEqual(productIdsFromOnlineSearch({}), []);
    assert.deepEqual(productIdsFromOnlineSearch({ items: "nope" }), []);
  });
});

describe("mergeSearchResults", () => {
  const store = { productIds: ["100002154", "100007447", "100002156"], numberOfProducts: 3 };

  it("returns the in-store result unchanged when the online search adds nothing", () => {
    assert.equal(mergeSearchResults(store, []), store);
    const same = mergeSearchResults(store, ["100007447", "100002154"]);
    assert.deepEqual(same, { productIds: ["100002154", "100007447", "100002156"], numberOfProducts: 3 });
    assert.equal("onlineOnlyProductIds" in same, false);
  });

  it("appends online-only ids after the in-store ones, once each", () => {
    const merged = mergeSearchResults(store, ["100002154", "100040201", "100040190", "100040201"]);
    assert.deepEqual(merged.productIds, ["100002154", "100007447", "100002156", "100040201", "100040190"]);
    assert.deepEqual(merged.onlineOnlyProductIds, ["100040201", "100040190"]);
    assert.equal(merged.numberOfProducts, 5);
  });

  it("finds online products when the in-store search finds nothing", () => {
    const merged = mergeSearchResults({ productIds: [], numberOfProducts: 0 }, ["100040201"]);
    assert.deepEqual(merged.productIds, ["100040201"]);
    assert.equal(merged.numberOfProducts, 1);
  });
});

describe("product details fallback", () => {
  const priced = (uid: unknown) => ({ uid, offer: { price: { advertisedDisplayValue: "3.90" } } });

  it("asks the online shop only for uids without an in-store price", () => {
    // Live 08.11.2026: the partner penne comes back from the in-store details, but with no offer.
    const details = [priced(100002154), priced("100007447"), { uid: 100040201, name: "Penne Rigate" }];
    assert.deepEqual(uidsNeedingOnlinePrice(["100002154", "100040201", "100007447", "100040190"], details), [
      "100040201",
      "100040190",
    ]);
  });

  it("makes no online call when every product has an in-store price", () => {
    assert.deepEqual(uidsNeedingOnlinePrice(["100002154"], [priced(100002154)]), []);
  });

  it("ignores duplicates and ids that aren't numbers", () => {
    assert.deepEqual(uidsNeedingOnlinePrice(["100040201", "100040201", "abc", ""], []), ["100040201"]);
  });

  it("asks for product cards the way the website does", () => {
    const body = onlineCardsBody(["100040201", "100040190"], new Date("2026-11-08T10:00:00Z")) as any;
    assert.deepEqual(body, {
      offerFilter: { storeType: "ONLINE", warehouseId: 2, ongoingOfferDate: "2026-11-08T00:00:00" },
      productFilter: { uids: [100040201, 100040190] },
    });
  });

  it("posts the card request with the guest token", async () => {
    const { post, calls } = fakePost({ status: 200, data: [partnerCard] });
    const cards = await getOnlineCards(["100040201"], "guest-token", post);
    assert.equal(cards.length, 1);
    assert.equal(calls[0].url, "https://www.migros.ch/product-display/public/v4/product-cards");
    assert.equal(calls[0].headers.leshopch, "guest-token");
    assert.deepEqual(calls[0].body.productFilter, { uids: [100040201] });
  });

  it("makes no call without numeric uids, and copes with odd answers", async () => {
    const none = fakePost({ status: 200, data: [] });
    assert.deepEqual(await getOnlineCards(["abc"], "t", none.post), []);
    assert.equal(none.calls.length, 0);
    const odd = fakePost({ status: 200, data: { error: "x" } });
    assert.deepEqual(await getOnlineCards(["1"], "t", odd.post), []);
    const failed = fakePost({ status: 500, data: "" });
    await assert.rejects(getOnlineCards(["1"], "t", failed.post), /500/);
  });
});

// Shaped like the website's cards and store details on 30.11.2026 (uids from a
// real delivery order where the store data alone led to wrong amounts).
const card = (uid: number, offer: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  uid,
  name: "x",
  migrosOnlineId: "4781753",
  productAvailability: "ONLINE_AND_INSTORE",
  offer: { channel: { offerType: "ONLINE", warehouseId: 2 }, type: "STANDARD", ...offer },
  ...extra,
});
const hackfleischCard = card(100008488, {
  isVariableWeight: true,
  maxOrderableQuantity: 96,
  price: { advertisedDisplayValue: "5.40", unitPrice: { unit: "100g", value: 1.8 } },
  quantity: "270–330 g",
  pictos: [
    { type: "FRESHNESS", imagePath: "https://media.www.migros.ch/product-display/media/,/pictures/pictos/FRESH?v=1" },
    { type: "VARIABLE_WEIGHT", imagePath: "https://media.www.migros.ch/x/pictos/VARIABLE_WEIGHT?v=1" },
  ],
});
const hackfleischStore = {
  uid: 100008488,
  name: "Hackfleisch",
  offer: { price: { advertisedDisplayValue: "1.80", unitPrice: { unit: "100g", value: 1.8 } }, quantity: "100 g" },
  productAvailability: { isAvailable: true },
};
const thymianCard = card(100052914, { hints: [{ type: "OFFLINE_PRODUCT" }] }, { productAvailability: "INSTORE_ONLY" });
const broccoliUnavailableCard = card(100170127, { hints: [{ type: "UNKNOWN_AVAILABILITY" }] });
const broccoliFrozenCard = card(100137425, {
  hints: [{ type: "FROZEN" }],
  price: { advertisedDisplayValue: "3.95" },
  quantity: "500 g",
  pictos: [{ type: "FRESHNESS", imagePath: "https://media.www.migros.ch/x/pictos/FROZEN?v=1" }],
});

describe("onlineOffer", () => {
  it("shows the online pack, price, weight range and link of an orderable product", () => {
    const out = onlineOffer(hackfleischCard);
    assert.equal(out.orderable, true);
    assert.equal(out.price, "CHF 5.40");
    assert.equal(out.unitPrice, "CHF 1.8/100g");
    assert.equal(out.quantity, "270–330 g");
    assert.equal(out.variableWeight, true);
    assert.match(String(out.weightNote), /exact weight/);
    assert.equal(out.maxOrderableQuantity, 96);
    assert.equal(out.url, "https://www.migros.ch/de/product/mo/4781753");
  });

  it("says why an in-store-only or unavailable product can't be ordered", () => {
    const thymian = onlineOffer(thymianCard);
    assert.equal(thymian.orderable, false);
    assert.match(String(thymian.reason), /stores only/);
    assert.equal(thymian.salesChannel, "INSTORE_ONLY");
    assert.equal("availability" in thymian, false);
    const broccoli = onlineOffer(broccoliUnavailableCard);
    assert.equal(broccoli.orderable, false);
    assert.match(String(broccoli.reason), /no offer/);
  });

  it("marks a partner product", () => {
    const out = onlineOffer(partnerCard);
    assert.equal(out.partner, true);
    assert.equal(out.salesChannel, "ONLINE_ONLY");
    assert.equal(out.orderable, true);
    const other = { ...partnerCard, offer: { ...partnerCard.offer, badges: [{ type: "PROMOTION" }] } };
    assert.equal("partner" in onlineOffer(other), false);
  });
});

describe("storageOf", () => {
  it("tells frozen from chilled from room temperature", () => {
    assert.equal(storageOf(broccoliFrozenCard), "frozen");
    assert.equal(storageOf(card(1, { hints: [{ type: "FROZEN" }] })), "frozen");
    assert.equal(storageOf(hackfleischCard), "chilled");
    assert.equal(storageOf(partnerCard), undefined);
  });
});

describe("describeProduct", () => {
  it("keeps store and online offers apart and flags a different pack", () => {
    const out = describeProduct(hackfleischStore, hackfleischCard, "both");
    assert.equal("price" in out, false, "no price at the top level");
    assert.deepEqual(out.store, { price: "CHF 1.80", unitPrice: "CHF 1.8/100g", quantity: "100 g", isAvailable: true });
    assert.equal((out.online as any).quantity, "270–330 g");
    assert.equal((out.online as any).price, "CHF 5.40");
    assert.match(String(out.packDiffers), /100 g.*270–330 g/);
    assert.equal(out.storage, "chilled");
  });

  it("shows only the asked-for channel", () => {
    assert.equal("online" in describeProduct(hackfleischStore, hackfleischCard, "store"), false);
    const online = describeProduct(hackfleischStore, hackfleischCard, "online");
    assert.equal("store" in online, false);
    assert.equal("packDiffers" in online, false);
  });

  it("doesn't flag packs that differ only in spacing", () => {
    const store = { ...hackfleischStore, offer: { ...hackfleischStore.offer, quantity: "500g" } };
    const online = card(100008488, { price: { advertisedDisplayValue: "1" }, quantity: "500 g" });
    assert.equal("packDiffers" in describeProduct(store, online, "both"), false);
  });

  it("says when a product isn't in the online shop or not in stores", () => {
    const noCard = describeProduct(hackfleischStore, undefined, "both");
    assert.equal((noCard.online as any).orderable, false);
    const onlyOnline = describeProduct(undefined, partnerCard, "both");
    assert.match(String((onlyOnline.store as any).note), /don't sell/);
    assert.equal((onlyOnline.online as any).price, "CHF 3.50");
    assert.deepEqual(onlyOnline.categories, ["Pasta, Würzmittel & Konserven", "Teigwaren"]);
    assert.match(String(onlyOnline.source), /Migros Online/);
  });
});

describe("unit price check", () => {
  it("reads packs in g and ml, with a count", () => {
    assert.deepEqual(packAmount("1.75l"), { amount: 1750, base: "ml" });
    assert.deepEqual(packAmount("4 × 400 g"), { amount: 1600, base: "g" });
    assert.deepEqual(packAmount("1kg"), { amount: 1000, base: "g" });
    assert.equal(packAmount("270–330 g"), undefined);
    assert.equal(packAmount("1 Stück"), undefined);
  });

  it("recomputes a unit price that is far off (100150171: 1.75 l, CHF 3.25)", () => {
    const r = checkedUnitPrice(3.25, "1.75l", { value: 185.71, unit: "100ml" });
    assert.equal(r.value, 0.19);
    assert.match(String(r.note), /185.71.*recomputed/);
  });

  it("keeps a plausible one, rounding included", () => {
    assert.deepEqual(checkedUnitPrice(2, "500g", { value: 0.41, unit: "100g" }), { value: 0.41 });
    assert.deepEqual(checkedUnitPrice(1.5, "1kg", { value: 0.15, unit: "100g" }), { value: 0.15 });
    assert.deepEqual(checkedUnitPrice(1.5, "400g", { value: 0.38, unit: "100g" }), { value: 0.38 });
  });

  it("leaves what it can't compare alone", () => {
    assert.deepEqual(checkedUnitPrice(5.4, "270–330 g", { value: 99, unit: "100g" }), { value: 99 });
    assert.deepEqual(checkedUnitPrice(3, "500 g", { value: 99, unit: "100ml" }), { value: 99 });
  });

  it("shows the recomputed price and the note in the store offer", () => {
    const milk = {
      uid: 100150171,
      name: "Milchdrink",
      offer: {
        price: { advertisedDisplayValue: "3.25", advertisedValue: 3.25, unitPrice: { unit: "100ml", value: 185.71 } },
        quantity: "1.75l",
      },
    };
    const out = describeProduct(milk, undefined, "store");
    assert.equal((out.store as any).unitPrice, "CHF 0.19/100ml");
    assert.match(String((out.store as any).unitPriceNote), /recomputed/);
  });
});
