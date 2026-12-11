import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Database } from "../db/client.js";
import type { ConnectionRow } from "../connections/repository.js";
import { connections, orderLines, orders } from "../db/schema.js";
import { appendEvent } from "../feed/events.js";
import { deadlineOf } from "./ship-by.js";
import { orderWindow, type WindowReason } from "./window.js";

export type NormalizedOrderLine = {
  lineId: string;
  sku: string | null;
  externalId: string | null;
  externalVariantId: string | null;
  quantity: number;
  price: string | null;
  title: string | null;
  action: "sale" | "cancel" | "none";
  fulfillment: "mfn" | "fba" | null;
};

export type NormalizedOrder = {
  externalOrderId: string;
  orderNumber: string;
  financialStatus: string | null;
  fulfillmentStatus: string | null;
  totalPrice: string | null;
  currency: string | null;
  orderedAt: Date;
  updatedAt: Date;
  cancelledAt: Date | null;
  /**
   * The marketplace's own deadline for shipping the order, an instant (not a
   * calendar day). Null when the marketplace gave none; never computed.
   */
  shipBy: Date | null;
  lines: NormalizedOrderLine[];
};

export type ImportOrdersOptions = {
  connection: ConnectionRow;
  fetchOrders: (window: { start: Date; end: Date }) => Promise<NormalizedOrder[]>;
  now: Date;
  reason: WindowReason;
};

export type ImportOrdersResult = { fetched: number; changed: number; cursor: string };

/**
 * Reads a window of orders from the channel and stores them.
 *
 * The channel is read before any transaction opens, so a slow or failing API call
 * never holds a lock and a failure leaves the cursor untouched for the retry.
 */
export async function importOrders(db: Database, options: ImportOrdersOptions): Promise<ImportOrdersResult> {
  const { connection, now, reason } = options;
  const window = orderWindow(connection.intakeCursor, now, reason);

  const fetched = await options.fetchOrders({ start: window.start, end: window.end });

  let changed = 0;
  await db.transaction(async (tx) => {
    for (const order of fetched) {
      const [existing] = await tx.select().from(orders)
        .where(and(eq(orders.connectionId, connection.id), eq(orders.externalOrderId, order.externalOrderId)));

      const unchanged = existing && existing.updatedAt.getTime() === order.updatedAt.getTime();

      // Checked again here, whatever the reader did: an invalid Date would make
      // the insert and toISOString() throw, and a deadline must never cost the order.
      const shipBy = deadlineOf(order.shipBy);

      const id = existing?.id ?? randomUUID();
      const values = {
        merchantId: connection.merchantId,
        connectionId: connection.id,
        externalOrderId: order.externalOrderId,
        orderNumber: order.orderNumber,
        financialStatus: order.financialStatus,
        fulfillmentStatus: order.fulfillmentStatus,
        totalPrice: order.totalPrice,
        currency: order.currency,
        orderedAt: order.orderedAt,
        updatedAt: order.updatedAt,
        cancelledAt: order.cancelledAt,
        shipBy,
      };

      if (existing) {
        await tx.update(orders).set(values).where(eq(orders.id, id));
        await tx.delete(orderLines).where(eq(orderLines.orderId, id));
      } else {
        await tx.insert(orders).values({ id, ...values });
      }

      if (order.lines.length > 0) {
        await tx.insert(orderLines).values(order.lines.map((line) => ({ id: randomUUID(), orderId: id, ...line })));
      }

      if (!unchanged) {
        await appendEvent(tx as unknown as Database, {
          merchantId: connection.merchantId,
          connectionId: connection.id,
          channel: connection.channel,
          type: "order.upserted",
          occurredAt: order.updatedAt,
          payload: {
            ...order,
            orderedAt: order.orderedAt.toISOString(),
            updatedAt: order.updatedAt.toISOString(),
            cancelledAt: order.cancelledAt?.toISOString() ?? null,
            shipBy: shipBy?.toISOString() ?? null,
          },
        });
        changed += 1;
      }
    }

    await tx.update(connections)
      .set({ intakeCursor: window.nextCursor, ordersCheckedAt: now, lastSyncedAt: now })
      .where(eq(connections.id, connection.id));
  });

  return { fetched: fetched.length, changed, cursor: window.nextCursor };
}
