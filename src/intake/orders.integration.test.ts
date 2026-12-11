import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { asc, eq } from "drizzle-orm";
import { connections, events, orderLines, orders } from "../db/schema.js";
import { resetDatabase, withTestDatabase, TEST_MERCHANT_ID } from "../test/database.js";
import { importOrders, type NormalizedOrder } from "./orders.js";

const { db, close } = await withTestDatabase();
afterAll(() => close());

const now = new Date("2026-09-20T12:00:00.000Z");

const sample: NormalizedOrder = {
  externalOrderId: "1001",
  orderNumber: "#1001",
  financialStatus: "paid",
  fulfillmentStatus: null,
  totalPrice: "24.50",
  currency: "USD",
  orderedAt: new Date("2026-09-20T10:00:00.000Z"),
  updatedAt: new Date("2026-09-20T10:05:00.000Z"),
  cancelledAt: null,
  shipBy: null,
  lines: [
    { lineId: "l1", sku: "SKU-1", externalId: "e1", externalVariantId: "v1",
      quantity: 2, price: "12.25", title: "Widget", action: "sale", fulfillment: null },
  ],
};

beforeEach(async () => {
  await resetDatabase(db);
  await db.insert(connections).values({
    id: "c1", merchantId: TEST_MERCHANT_ID, channel: "etsy", externalAccountId: "shop-1",
    displayName: "Shop One", encryptedCredentials: "v2:k1:a:b:c",
  });
});

async function run(fetchOrders: () => Promise<NormalizedOrder[]>, reason: "poll" | "sweep" = "poll") {
  const [connection] = await db.select().from(connections).where(eq(connections.id, "c1"));
  return importOrders(db, { connection: connection!, fetchOrders, now, reason });
}

describe("importOrders", () => {
  it("stores an order with its lines and publishes one event", async () => {
    await run(async () => [sample]);
    const [order] = await db.select().from(orders);
    expect(order).toMatchObject({ externalOrderId: "1001", totalPrice: "24.50", currency: "USD" });
    expect(await db.select().from(orderLines)).toHaveLength(1);
    const published = await db.select().from(events);
    expect(published).toHaveLength(1);
    expect(published[0]?.type).toBe("order.upserted");
  });

  it("replaces the line set on a second import rather than appending", async () => {
    await run(async () => [sample]);
    await run(async () => [{ ...sample, lines: [{ ...sample.lines[0]!, lineId: "l2", quantity: 5 }] }]);
    const lines = await db.select().from(orderLines);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ lineId: "l2", quantity: 5 });
  });

  it("advances the cursor only after a successful read", async () => {
    await run(async () => [sample]);
    const [after] = await db.select().from(connections);
    expect(after?.intakeCursor).not.toBeNull();

    const cursorAfterSuccess = after?.intakeCursor;
    await expect(run(async () => { throw new Error("Etsy is down"); })).rejects.toThrow("Etsy is down");
    const [afterFailure] = await db.select().from(connections);
    expect(afterFailure?.intakeCursor).toBe(cursorAfterSuccess);
  });

  it("writes nothing new when the same window is replayed", async () => {
    await run(async () => [sample]);
    const before = await db.select().from(events);
    await run(async () => [sample]);
    const after = await db.select().from(events);
    expect(after).toHaveLength(before.length);
  });

  it("reads the channel before opening a transaction", async () => {
    const seen: string[] = [];
    await run(async () => {
      const [row] = await db.select().from(orders);
      seen.push(row ? "order-present" : "no-order");
      return [sample];
    });
    expect(seen).toEqual(["no-order"]);
  });

  it("handles orders with zero lines without crashing", async () => {
    const zeroLineOrder: NormalizedOrder = {
      ...sample,
      externalOrderId: "1002",
      lines: [],
    };
    await run(async () => [zeroLineOrder]);
    const [order] = await db.select().from(orders).where(eq(orders.externalOrderId, "1002"));
    expect(order).toBeDefined();
    const lines = await db.select().from(orderLines).where(eq(orderLines.orderId, order!.id));
    expect(lines).toHaveLength(0);
    const published = await db.select().from(events);
    expect(published).toHaveLength(1);
    expect(published[0]?.type).toBe("order.upserted");
  });

  it("preserves millisecond precision through timestamptz round-trip", async () => {
    const preciseTime = new Date("2026-09-20T10:05:00.123Z");
    const preciseOrder: NormalizedOrder = {
      ...sample,
      externalOrderId: "1003",
      updatedAt: preciseTime,
    };
    await run(async () => [preciseOrder]);
    const [order] = await db.select().from(orders).where(eq(orders.externalOrderId, "1003"));
    expect(order?.updatedAt.getTime()).toBe(preciseTime.getTime());
  });

  it("persists null totalPrice and currency from mapper output", async () => {
    const mapperOutput: NormalizedOrder = {
      externalOrderId: "1004",
      orderNumber: "#1004",
      financialStatus: null,
      fulfillmentStatus: null,
      totalPrice: null, // Etsy/Amazon mappers return null since the package doesn't expose totals
      currency: null,
      orderedAt: new Date("2026-09-20T10:00:00.000Z"),
      updatedAt: new Date("2026-09-20T10:05:00.000Z"),
      cancelledAt: null,
      shipBy: null,
      lines: [],
    };
    await run(async () => [mapperOutput]);
    const [order] = await db.select().from(orders).where(eq(orders.externalOrderId, "1004"));
    expect(order).toBeDefined();
    expect(order?.totalPrice).toBeNull();
    expect(order?.currency).toBeNull();
  });
});

describe("importOrders and the ship-by deadline", () => {
  // 5 PM Eastern on 2026-12-02: a Walmart-style cutoff, deliberately not the end of a day.
  const DEADLINE = new Date("2026-12-02T22:00:00.000Z");
  const withDeadline: NormalizedOrder = { ...sample, shipBy: DEADLINE };

  async function payloads() {
    const rows = await db.select().from(events).where(eq(events.type, "order.upserted")).orderBy(asc(events.createdAt));
    return rows.map((row) => row.payload as Record<string, unknown>);
  }

  it("stores the deadline as the same instant and publishes it as an ISO string", async () => {
    await run(async () => [withDeadline]);

    const [order] = await db.select().from(orders);
    expect(order?.shipBy?.getTime()).toBe(DEADLINE.getTime());
    const [payload] = await payloads();
    expect(payload?.shipBy).toBe("2026-12-02T22:00:00.000Z");
  });

  it("publishes a null deadline as null, with the key present", async () => {
    await run(async () => [sample]);

    const [order] = await db.select().from(orders);
    expect(order?.shipBy).toBeNull();
    const [payload] = await payloads();
    expect(payload).toHaveProperty("shipBy", null);
  });

  it("emits nothing new when the same window is replayed", async () => {
    await run(async () => [withDeadline]);
    await run(async () => [withDeadline]);

    expect(await payloads()).toHaveLength(1);
  });

  it("fills the stored deadline on an unchanged order without publishing an event", async () => {
    // The order as it was stored before deadlines were read, then the next sweep.
    await run(async () => [sample]);
    await run(async () => [withDeadline], "sweep");

    const [order] = await db.select().from(orders);
    expect(order?.shipBy?.getTime()).toBe(DEADLINE.getTime());
    expect(await payloads()).toHaveLength(1);
  });

  it("clears a deadline the marketplace withdrew and says so on the next event", async () => {
    await run(async () => [withDeadline]);
    await run(async () => [{ ...sample, updatedAt: new Date("2026-09-20T11:00:00.000Z"), shipBy: null }]);

    const [order] = await db.select().from(orders);
    expect(order?.shipBy).toBeNull();
    const published = await payloads();
    expect(published).toHaveLength(2);
    expect(published[1]).toHaveProperty("shipBy", null);
  });

  it.each([
    ["an invalid date", new Date(NaN)],
    ["a year subscribers cannot read", new Date(8.64e15)],
  ])("imports the order with no deadline when it is %s", async (_name, bad) => {
    const result = await run(async () => [{ ...sample, shipBy: bad }, { ...withDeadline, externalOrderId: "1002" }]);

    expect(result).toMatchObject({ fetched: 2, changed: 2 });
    const [broken] = await db.select().from(orders).where(eq(orders.externalOrderId, "1001"));
    expect(broken?.shipBy).toBeNull();
    const published = await payloads();
    expect(published.find((payload) => payload.externalOrderId === "1001")).toHaveProperty("shipBy", null);
    expect(published.find((payload) => payload.externalOrderId === "1002")?.shipBy).toBe("2026-12-02T22:00:00.000Z");
  });

  it("never leaves a Date object in the payload", async () => {
    await run(async () => [withDeadline]);

    const [payload] = await payloads();
    for (const key of ["orderedAt", "updatedAt", "shipBy"]) expect(typeof payload?.[key]).toBe("string");
  });
});
