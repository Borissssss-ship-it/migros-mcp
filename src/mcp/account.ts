// What the account tools do: read the last state the iPhone sent, and queue changes for it.

import { ValidationError } from "../errors.js";
import { getOnlineProductCards, getProductDetails } from "../migros/migros.js";
import { offerFields } from "../migros/tools.js";
import { withChanges, type Store } from "../sync/store.js";
import type { Change, ChangeBody, List, Snapshot } from "../sync/types.js";

type Product = Record<string, unknown>;
/** Looks products up by id, in stores first, then in the online shop. */
export type Lookup = (ids: string[]) => Promise<Product[]>;

export const lookupProducts: Lookup = async (ids) => {
  const out: Product[] = [];
  for (let i = 0; i < ids.length; i += 50) {
    const batch = ids.slice(i, i + 50);
    const found = (await getProductDetails(batch)) as Product[];
    const known = new Set(found.map((p) => String(p.uid)));
    out.push(...found, ...((await getOnlineProductCards(batch.filter((id) => !known.has(id)))) as Product[]));
  }
  return out;
};

const PENDING = "Waiting for the iPhone: it reaches the Migros app the next time the owner opens the Migros app or runs the sync.";

export interface Account {
  store: Store;
  user: string;
  lookup: Lookup;
}

async function state(store: Store): Promise<{ snapshot: Snapshot; waiting: Change[]; lists: List[] }> {
  const [snapshot, waiting] = await Promise.all([store.snapshot(), store.waiting()]);
  if (!snapshot)
    throw new ValidationError("No data from the Migros account yet. The owner has to set up the iPhone (page /iphone of this server) and run the sync once.");
  return { snapshot, waiting, lists: withChanges(snapshot.lists, waiting) };
}

const listKey = (l: List) => ({ listId: l.id, name: l.name, itemCount: l.items.length, sharedWith: l.sharedWith });

async function pickList(store: Store, lists: List[], asked?: number): Promise<List> {
  const id = asked ?? (await store.defaultListId()) ?? (lists.length === 1 ? lists[0].id : undefined);
  const list = lists.find((l) => l.id === id);
  if (list) return list;
  const why = id === undefined ? "No default list is set. Ask the user which list, then use listId or set_default_list." : `There is no list ${id}.`;
  throw new ValidationError(`${why} Lists: ${JSON.stringify(lists.map(listKey))}`);
}

export async function getLists({ store }: Account) {
  const { snapshot, lists } = await state(store);
  const defaultId = await store.defaultListId();
  return { syncedAt: snapshot.syncedAt, lists: lists.map((l) => ({ ...listKey(l), ...(l.id === defaultId ? { default: true } : {}) })) };
}

export async function getList({ store, lookup }: Account, args: { listId?: number }) {
  const { snapshot, waiting, lists } = await state(store);
  const list = await pickList(store, lists, args.listId);
  const changed = new Set(waiting.flatMap((c) => (c.kind === "item" && c.listId === list.id ? [c.productId] : [])));
  const ids = list.items.filter((i) => i.type === "PRODUCT").map((i) => i.id);
  // Names and prices are a help: the list is still worth showing without them.
  const details = new Map((ids.length ? await lookup(ids).catch(() => []) : []).map((p) => [String(p.uid), p]));
  return {
    ...listKey(list),
    syncedAt: snapshot.syncedAt,
    items: list.items.map((i) => {
      const p = details.get(i.id);
      const { price, promoPrice, quantity } = p ? offerFields(p) : {};
      return {
        productId: i.id,
        name: p?.title ?? p?.name ?? i.name ?? "(name unknown)",
        quantity: i.quantity,
        pack: quantity,
        price,
        promoPrice,
        note: i.note,
        ...(i.type === "PRODUCT" ? {} : { type: i.type }),
        ...(changed.has(i.id) ? { pending: true } : {}),
      };
    }),
    ...(changed.size ? { pendingNote: `${changed.size} change(s) here are not in the Migros app yet. ${PENDING}` } : {}),
  };
}

export interface ItemChange {
  productId: string;
  quantity: number;
  note?: string;
}

export async function changeList({ store, user, lookup }: Account, args: { listId?: number; items: ItemChange[] }) {
  const { lists } = await state(store);
  const list = await pickList(store, lists, args.listId);
  const ids = args.items.map((i) => i.productId);
  if (new Set(ids).size !== ids.length) throw new ValidationError("Give each productId only once.");
  const there = new Map(list.items.map((i) => [i.id, i]));
  const missing = args.items.filter((i) => i.quantity === 0 && !there.has(i.productId)).map((i) => i.productId);
  if (missing.length) throw new ValidationError(`Not on the list "${list.name}", nothing changed: ${missing.join(", ")}`);
  const fresh = ids.filter((id) => !there.has(id));
  const products = new Map((fresh.length ? await lookup(fresh) : []).map((p) => [String(p.uid), p]));
  const unknown = fresh.filter((id) => !products.has(id));
  if (unknown.length)
    throw new ValidationError(`Migros has no product with these ids, nothing changed: ${unknown.join(", ")}. Use productIds from search_products.`);
  const bodies = args.items.map((i): ChangeBody => {
    const old = there.get(i.productId);
    const p = products.get(i.productId);
    return {
      kind: "item",
      listId: list.id,
      listName: list.name,
      productId: i.productId,
      type: old?.type ?? "PRODUCT",
      quantity: i.quantity,
      name: p ? String(p.title ?? p.name ?? "") || undefined : old?.name,
      note: i.note,
    };
  });
  await store.add(bodies, user);
  return {
    list: listKey(list),
    queued: args.items.map((i, n) => ({
      productId: i.productId,
      name: (bodies[n] as { name?: string }).name,
      quantityBefore: there.get(i.productId)?.quantity ?? 0,
      quantityAfter: i.quantity,
    })),
    status: PENDING,
  };
}

export async function setDefaultList({ store }: Account, args: { listId: number }) {
  const { lists } = await state(store);
  const list = await pickList(store, lists, args.listId);
  await store.setDefaultList(list.id);
  return { defaultList: listKey(list) };
}

export async function createList({ store, user }: Account, args: { name: string }) {
  await store.add([{ kind: "list_create", name: args.name }], user);
  return { queued: `Create the list "${args.name}"`, status: `${PENDING} Items can be added to it after that.` };
}

export async function renameList({ store, user }: Account, args: { listId: number; name: string }) {
  const list = await pickList(store, (await state(store)).lists, args.listId);
  await store.add([{ kind: "list_rename", listId: list.id, listName: list.name, name: args.name }], user);
  return { queued: `Rename "${list.name}" to "${args.name}"`, status: PENDING };
}

export async function deleteList({ store, user }: Account, args: { listId: number; confirmName: string }) {
  const { lists } = await state(store);
  const list = await pickList(store, lists, args.listId);
  if (args.confirmName !== list.name)
    throw new ValidationError(`Nothing deleted: confirmName does not match the list's name "${list.name}".`);
  if (lists.length <= 1) throw new ValidationError("Nothing deleted: this is the only shopping list.");
  await store.add([{ kind: "list_delete", listId: list.id, listName: list.name }], user);
  return { queued: `Delete the list "${list.name}" with ${list.items.length} item(s)`, status: PENDING };
}

export async function getCumulus({ store }: Account) {
  const { snapshot } = await state(store);
  return { syncedAt: snapshot.syncedAt, cumulus: snapshot.cumulus ?? "unknown", bons: snapshot.bons ?? "unknown" };
}

export async function getCoupons({ store }: Account) {
  const { snapshot, waiting } = await state(store);
  const pending = new Map(waiting.flatMap((c) => (c.kind === "coupon" ? [[c.ean, c.active] as const] : [])));
  const coupons = (snapshot.coupons ?? []).map((c) => {
    const wanted = pending.get(String(c.ean));
    return wanted === undefined ? c : { ...c, pending: wanted ? "activate" : "deactivate" };
  });
  return { syncedAt: snapshot.syncedAt, count: coupons.length, coupons };
}

export async function setCoupon({ store, user }: Account, args: { ean: string; active: boolean }) {
  const { snapshot } = await state(store);
  const coupon = snapshot.coupons?.find((c) => String(c.ean) === args.ean);
  if (!coupon) throw new ValidationError(`No coupon with ean ${args.ean}. Use get_cumulus_coupons for the eans.`);
  if (args.active && coupon.canActivate === false && coupon.status !== "ACTIVE") throw new ValidationError("Migros does not allow activating this coupon.");
  const name = typeof coupon.name === "string" ? coupon.name : undefined;
  await store.add([{ kind: "coupon", ean: args.ean, active: args.active, name }], user);
  return { queued: `${args.active ? "Activate" : "Deactivate"} the coupon "${name ?? args.ean}"`, status: PENDING };
}

export async function getReceipts({ store }: Account, args: { from?: string; to?: string }) {
  const { snapshot } = await state(store);
  const date = (r: Record<string, unknown>) => {
    const found = Object.values(r).find((v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v));
    return typeof found === "string" ? found.slice(0, 10) : undefined;
  };
  const receipts = (snapshot.receipts ?? []).filter((r) => {
    const d = date(r);
    return d === undefined || ((!args.from || d >= args.from) && (!args.to || d <= args.to));
  });
  return {
    syncedAt: snapshot.syncedAt,
    count: receipts.length,
    receipts,
    hint: "Store receipts of the last 90 days. Their line items are only at https://account.migros.ch/purchases/receipts.",
  };
}

export async function getCheckoutLink({ store }: Account, args: { listId?: number }) {
  const list = await pickList(store, (await state(store)).lists, args.listId);
  return {
    checkoutUrl: "https://www.migros.ch/de?context=ecommerce",
    list: listKey(list),
    hint: `This connector never orders or pays. The user opens the link, picks the list "${list.name}" and checks out there.`,
  };
}

export async function syncStatus({ store }: Account) {
  const [snapshot, waiting] = await Promise.all([store.snapshot(), store.waiting()]);
  // After waiting(), which moves expired changes to the failed ones.
  const failed = await store.failed();
  return {
    lastSync: snapshot?.syncedAt ?? "never",
    waiting,
    failed,
    hint: waiting.length ? PENDING : "Nothing is waiting.",
  };
}

export async function cancelWaiting({ store }: Account, args: { ids: string[] }) {
  return { cancelled: await store.cancel(args.ids), asked: args.ids.length };
}
