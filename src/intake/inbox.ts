import { randomUUID } from "node:crypto";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { webhookInbox } from "../db/schema.js";

export type InboundDelivery = {
  source: string;
  deliveryId: string;
  topic: string;
  externalAccountId?: string | null;
};

/**
 * Records an inbound delivery and reports whether to process it.
 *
 * A delivery already marked processed is a duplicate and is skipped. A row that
 * exists but never completed is claimed again, so a handler that crashed mid-way
 * is retried rather than silently dropped.
 */
export async function claimDelivery(db: Database, delivery: InboundDelivery): Promise<"claimed" | "duplicate"> {
  const inserted = await db.insert(webhookInbox)
    .values({
      id: randomUUID(),
      source: delivery.source,
      deliveryId: delivery.deliveryId,
      topic: delivery.topic,
      externalAccountId: delivery.externalAccountId ?? null,
    })
    .onConflictDoNothing()
    .returning({ id: webhookInbox.id });

  if (inserted.length > 0) return "claimed";

  const [existing] = await db.select().from(webhookInbox).where(
    and(eq(webhookInbox.source, delivery.source), eq(webhookInbox.deliveryId, delivery.deliveryId), isNotNull(webhookInbox.processedAt)),
  );
  return existing ? "duplicate" : "claimed";
}

export async function markDeliveryProcessed(db: Database, source: string, deliveryId: string): Promise<void> {
  await db.update(webhookInbox)
    .set({ processedAt: sql`now()` })
    .where(and(eq(webhookInbox.source, source), eq(webhookInbox.deliveryId, deliveryId)));
}
