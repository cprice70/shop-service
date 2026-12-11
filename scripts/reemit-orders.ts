import { and, asc, eq, isNotNull, isNull, notInArray, sql } from "drizzle-orm";
import type { Database } from "../src/db/client.js";
import { connections, events, orderLines, orders, type Channel } from "../src/db/schema.js";
import { appendEvent } from "../src/feed/events.js";

export type Candidate = {
  orderId: string;
  connectionId: string;
  channel: Channel;
  externalOrderId: string;
  totalPrice: string | null;
  currency: string | null;
  shipBy: Date | null;
};

export type ReemitMode = "money" | "cancelled" | "shipBy";

/**
 * Every wording a channel uses for an order that is cancelled or fully shipped,
 * lower-cased: the same words a subscriber (ShopKeep) reads that way. Partly
 * shipped orders are not here, since something is still owed on them.
 */
const CLOSED_STATUSES = ["cancelled", "canceled", "fulfilled", "shipped", "delivered", "completed"];

export type ReemitResult = { candidates: Candidate[]; emitted: number };

/**
 * True when the payload a subscriber would see is missing money the stored order has.
 * Only the order total is compared: a total that is present while a line price is
 * missing does not occur in the data this script exists for, and a partial re-emit
 * check would hide a different bug.
 */
function lacksMoney(payload: unknown): boolean {
  if (typeof payload !== "object" || payload === null) return true;
  return (payload as { totalPrice?: unknown }).totalPrice == null;
}

function candidateOf(order: typeof orders.$inferSelect, channel: Channel): Candidate {
  return {
    orderId: order.id,
    connectionId: order.connectionId,
    channel,
    externalOrderId: order.externalOrderId,
    totalPrice: order.totalPrice,
    currency: order.currency,
    shipBy: order.shipBy,
  };
}

/**
 * Orders with a stored deadline that still have something to ship: not cancelled
 * and not fully shipped. Money is not required, unlike the other modes: the
 * deadline matters whether or not the channel gave a total.
 */
async function openWithDeadline(db: Database, merchantId: string): Promise<Candidate[]> {
  const rows = await db
    .select({ order: orders, channel: connections.channel })
    .from(orders)
    .innerJoin(connections, eq(connections.id, orders.connectionId))
    .where(and(
      eq(orders.merchantId, merchantId),
      isNotNull(orders.shipBy),
      isNull(orders.cancelledAt),
      notInArray(sql`lower(trim(coalesce(${orders.fulfillmentStatus}, '')))`, CLOSED_STATUSES),
    ))
    .orderBy(asc(orders.orderedAt));
  return rows.map(({ order, channel }) => candidateOf(order, channel));
}

async function candidatesFor(db: Database, merchantId: string, mode: ReemitMode): Promise<Candidate[]> {
  if (mode === "shipBy") return openWithDeadline(db, merchantId);

  const rows = await db
    .select({ order: orders, channel: connections.channel })
    .from(orders)
    .innerJoin(connections, eq(connections.id, orders.connectionId))
    .where(eq(orders.merchantId, merchantId))
    .orderBy(asc(orders.orderedAt));

  const found: Candidate[] = [];
  for (const { order, channel } of rows) {
    if (order.totalPrice === null) continue;

    if (mode === "cancelled") {
      if (order.cancelledAt === null) continue;
      found.push(candidateOf(order, channel));
      continue;
    }

    // Newest first, with not-yet-sequenced events (seq null) counting as newest:
    // they are what the next subscriber pull will see.
    const [latest] = await db
      .select({ payload: events.payload })
      .from(events)
      .where(and(
        eq(events.merchantId, merchantId),
        eq(events.type, "order.upserted"),
        eq(events.connectionId, order.connectionId),
        sql`${events.payload}->>'externalOrderId' = ${order.externalOrderId}`,
      ))
      .orderBy(sql`${events.seq} desc nulls first`)
      .limit(1);

    if (latest === undefined || lacksMoney(latest.payload)) found.push(candidateOf(order, channel));
  }
  return found;
}

export type ReemitOptions = {
  merchantId: string;
  confirm: boolean;
  /**
   * Re-emit every cancelled order instead of orders missing money. A subscriber
   * that rejected cancel events (ShopKeep skipped Amazon cancels, whose line
   * prices Amazon nulls) is past them in the feed; this puts the stored
   * cancellation back at the end of the feed. Not idempotent: each run
   * re-emits every cancelled order, which subscribers apply as an upsert.
   */
  cancelled?: boolean;
  /**
   * Re-emit every open order that has a stored ship-by deadline: not cancelled and
   * not fully shipped. importOrders publishes an event only when the channel's
   * updatedAt changes, so a deadline that reached the stored row on an unchanged
   * order was never published; this publishes it. Not idempotent, like cancelled.
   * Cannot be combined with cancelled.
   */
  shipBy?: boolean;
  /** Test seam: called after each event is appended, inside the transaction. */
  afterEachEmit?: (emittedSoFar: number) => void;
};

/**
 * Rebuilds the payload `importOrders` publishes (src/intake/orders.ts): the
 * normalized order with its dates as ISO strings and its lines inline. Built from
 * the stored rows, so a subscriber sees the same lines and quantities it already
 * processed, now with money. Lines are sorted by lineId because the table keeps
 * no order.
 */
async function payloadFor(db: Database, candidate: Candidate): Promise<{ payload: object; updatedAt: Date }> {
  const [order] = await db.select().from(orders).where(eq(orders.id, candidate.orderId));
  const lines = await db.select().from(orderLines).where(eq(orderLines.orderId, candidate.orderId)).orderBy(asc(orderLines.lineId));
  const payload = {
    externalOrderId: order!.externalOrderId,
    orderNumber: order!.orderNumber,
    financialStatus: order!.financialStatus,
    fulfillmentStatus: order!.fulfillmentStatus,
    totalPrice: order!.totalPrice,
    currency: order!.currency,
    orderedAt: order!.orderedAt.toISOString(),
    updatedAt: order!.updatedAt.toISOString(),
    cancelledAt: order!.cancelledAt?.toISOString() ?? null,
    shipBy: order!.shipBy?.toISOString() ?? null,
    lines: lines.map((line) => ({
      lineId: line.lineId,
      sku: line.sku,
      externalId: line.externalId,
      externalVariantId: line.externalVariantId,
      quantity: line.quantity,
      price: line.price,
      title: line.title,
      action: line.action,
      fulfillment: line.fulfillment,
    })),
  };
  return { payload, updatedAt: order!.updatedAt };
}

export async function reemitOrders(db: Database, options: ReemitOptions): Promise<ReemitResult> {
  if (options.cancelled && options.shipBy) throw new Error("Choose only one of cancelled and shipBy.");
  const mode: ReemitMode = options.shipBy ? "shipBy" : options.cancelled ? "cancelled" : "money";
  const candidates = await candidatesFor(db, options.merchantId, mode);
  if (!options.confirm || candidates.length === 0) return { candidates, emitted: 0 };

  let emitted = 0;
  // One transaction: a failure part-way must not leave some orders re-emitted and
  // others not, because the next run would then have to reason about a half-done state.
  await db.transaction(async (tx) => {
    for (const candidate of candidates) {
      const { payload, updatedAt } = await payloadFor(tx as unknown as Database, candidate);
      await appendEvent(tx as unknown as Database, {
        merchantId: options.merchantId,
        connectionId: candidate.connectionId,
        channel: candidate.channel,
        type: "order.upserted",
        // The order's own last-change time, as importOrders uses: the event describes
        // that state, and the sequencer stamps when it was published.
        occurredAt: updatedAt,
        payload,
      });
      emitted += 1;
      options.afterEachEmit?.(emitted);
    }
  });

  return { candidates, emitted };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const merchantId = process.env.MERCHANT_ID;
  const databaseUrl = process.env.DATABASE_URL;
  const confirm = process.argv.includes("--confirm");
  const cancelled = process.argv.includes("--cancelled");
  const shipBy = process.argv.includes("--ship-by");

  if (!merchantId) {
    console.error("MERCHANT_ID is not set.");
    process.exit(1);
  }
  if (cancelled && shipBy) {
    console.error("Choose only one of --cancelled and --ship-by.");
    process.exit(1);
  }
  if (!databaseUrl) {
    console.error("DATABASE_URL is not set. Refusing to fall back to a local database.");
    process.exit(1);
  }

  const { createDatabase } = await import("../src/db/client.js");
  const { db, pool } = createDatabase(databaseUrl, 1);

  try {
    const result = await reemitOrders(db, { merchantId, confirm, cancelled, shipBy });
    console.log("");
    console.log(shipBy
      ? `${result.candidates.length} open order(s) with a ship-by deadline:`
      : cancelled
        ? `${result.candidates.length} cancelled order(s):`
        : `${result.candidates.length} order(s) whose latest event has no money:`);
    for (const c of result.candidates) {
      const detail = shipBy ? `ship by ${c.shipBy?.toISOString() ?? "-"}` : `${c.totalPrice ?? "-"} ${c.currency ?? ""}`;
      console.log(`  ${c.channel.padEnd(7)} ...${c.externalOrderId.slice(-4)}  ${detail}`);
    }
    console.log("");
    console.log(confirm ? `Published ${result.emitted} event(s).` : "Dry run. Nothing was written. Re-run with --confirm to publish.");
  } catch (error) {
    console.error("Error:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
