import { randomUUID } from "node:crypto";
import type { Database } from "../db/client.js";
import { events } from "../db/schema.js";
import type { Channel } from "../db/schema.js";

export type EventType =
  | "order.upserted"
  | "listing.upserted"
  | "listing.removed"
  | "connection.status_changed"
  | "connection.issue_opened"
  | "connection.issue_resolved";

export type NewEvent = {
  merchantId: string;
  type: EventType | string;
  payload: unknown;
  occurredAt: Date;
  channel?: Channel;
  connectionId?: string;
};

/**
 * Appends an event with no sequence number.
 * Always called inside the transaction that writes the data it describes,
 * so nothing is ever published that is not durably stored.
 */
export async function appendEvent(tx: Database, event: NewEvent): Promise<void> {
  await tx.insert(events).values({
    id: randomUUID(),
    merchantId: event.merchantId,
    type: event.type,
    payload: event.payload as object,
    occurredAt: event.occurredAt,
    channel: event.channel ?? null,
    connectionId: event.connectionId ?? null,
    seq: null,
  });
}
