import { randomUUID } from "node:crypto";
import { and, eq, isNull, lt } from "drizzle-orm";
import type { Database } from "../db/client.js";
import type { ConnectionRow } from "../connections/repository.js";
import { connections, listings } from "../db/schema.js";
import { appendEvent } from "../feed/events.js";

export type NormalizedListing = {
  externalSku: string;
  externalVariantId: string;
  externalId: string | null;
  title: string | null;
  barcode: string | null;
  status: string | null;
  quantity: number | null;
  fulfillmentType: string | null;
};

export type ImportListingsOptions = {
  connection: ConnectionRow;
  fetchListings: () => Promise<{ listings: NormalizedListing[]; complete: boolean }>;
  now: Date;
};

export type ImportListingsResult = { seen: number; changed: number; removed: number; complete: boolean };

function hasChanged(existing: typeof listings.$inferSelect, next: NormalizedListing): boolean {
  return (
    existing.title !== next.title ||
    existing.status !== next.status ||
    existing.quantity !== next.quantity ||
    existing.barcode !== next.barcode ||
    existing.fulfillmentType !== next.fulfillmentType ||
    existing.externalId !== next.externalId ||
    existing.removedAt !== null
  );
}

/**
 * Re-lists a connection in full and reconciles the stored set.
 *
 * Listings have no cursor. Removal is inferred from absence, so it is only applied
 * when the run is complete: a truncated read looks identical to a delisting.
 */
export async function importListings(db: Database, options: ImportListingsOptions): Promise<ImportListingsResult> {
  const { connection, now } = options;
  const fetched = await options.fetchListings();

  let changed = 0;
  let removed = 0;

  await db.transaction(async (tx) => {
    for (const listing of fetched.listings) {
      const [existing] = await tx.select().from(listings).where(
        and(
          eq(listings.connectionId, connection.id),
          eq(listings.externalSku, listing.externalSku),
          eq(listings.externalVariantId, listing.externalVariantId),
        ),
      );

      if (existing && !hasChanged(existing, listing)) {
        await tx.update(listings).set({ lastSeenAt: now }).where(eq(listings.id, existing.id));
        continue;
      }

      const values = { ...listing, lastSeenAt: now, updatedAt: now, removedAt: null };
      if (existing) {
        await tx.update(listings).set(values).where(eq(listings.id, existing.id));
      } else {
        await tx.insert(listings).values({
          id: randomUUID(), merchantId: connection.merchantId, connectionId: connection.id, ...values,
        });
      }

      await appendEvent(tx as unknown as Database, {
        merchantId: connection.merchantId,
        connectionId: connection.id,
        channel: connection.channel,
        type: "listing.upserted",
        occurredAt: now,
        payload: { ...listing, updatedAt: now.toISOString() },
      });
      changed += 1;
    }

    if (fetched.complete) {
      const stale = await tx.select().from(listings).where(
        and(eq(listings.connectionId, connection.id), isNull(listings.removedAt), lt(listings.lastSeenAt, now)),
      );
      for (const row of stale) {
        await tx.update(listings).set({ removedAt: now }).where(eq(listings.id, row.id));
        await appendEvent(tx as unknown as Database, {
          merchantId: connection.merchantId,
          connectionId: connection.id,
          channel: connection.channel,
          type: "listing.removed",
          occurredAt: now,
          payload: { externalSku: row.externalSku, externalVariantId: row.externalVariantId, removedAt: now.toISOString() },
        });
        removed += 1;
      }
    }

    await tx.update(connections).set({ lastSyncedAt: now }).where(eq(connections.id, connection.id));
  });

  return { seen: fetched.listings.length, changed, removed, complete: fetched.complete };
}
