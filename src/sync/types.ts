// What the iPhone and the server exchange: the last state of the Migros account
// (snapshot) and the changes waiting for the iPhone (changes).

import { z } from "zod";

const id = z.number().int().positive();

export const ItemSchema = z.object({
  id: z.string().min(1).max(100),
  type: z.string().max(40),
  quantity: z.number().min(0),
  name: z.string().max(300).optional(),
  note: z.string().max(500).optional(),
});
export type Item = z.infer<typeof ItemSchema>;

export const ListSchema = z.object({ id, name: z.string().max(200), sharedWith: z.number().int().min(0).optional(), items: z.array(ItemSchema).max(1000) });
export type List = z.infer<typeof ListSchema>;

const record = z.record(z.string(), z.unknown());

// A part the iPhone could not read is left out; the server then keeps its older copy.
export const SnapshotSchema = z.object({
  lists: z.array(ListSchema).max(50),
  cumulus: record.nullable().optional(),
  coupons: z.array(record).max(500).optional(),
  bons: z.array(record).max(500).optional(),
  receipts: z.array(record).max(500).optional(),
});
export type Snapshot = z.infer<typeof SnapshotSchema> & { syncedAt: string };

export const ReportSchema = z.object({
  results: z
    .array(z.object({ id: z.string().regex(/^\d{1,15}$/), ok: z.boolean(), error: z.string().max(300).optional() }))
    .max(500),
  snapshot: SnapshotSchema.optional(),
});
export type Report = z.infer<typeof ReportSchema>;

/** Quantities are targets, not differences: applying a change twice gives the same list. */
export type ChangeBody =
  | { kind: "item"; listId: number; listName: string; productId: string; type: string; quantity: number; name?: string; note?: string }
  | { kind: "coupon"; ean: string; active: boolean; name?: string }
  | { kind: "list_create"; name: string }
  | { kind: "list_rename"; listId: number; listName: string; name: string }
  // listName is what the user confirmed; the iPhone deletes nothing if the list is called otherwise by then.
  | { kind: "list_delete"; listId: number; listName: string };
export type Change = ChangeBody & { id: string; by: string; at: string };
export type FailedChange = Change & { error: string };
