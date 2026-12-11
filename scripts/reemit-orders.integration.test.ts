import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { asc, eq } from "drizzle-orm";
import { connections, events, merchants, orderLines, orders } from "../src/db/schema.js";
import { importOrders, type NormalizedOrder } from "../src/intake/orders.js";
import { resetDatabase, withTestDatabase, TEST_MERCHANT_ID } from "../src/test/database.js";
import { reemitOrders } from "./reemit-orders.js";

const { db, close } = await withTestDatabase();
afterAll(() => close());

let nextEventSeq = 1;

beforeEach(async () => {
  nextEventSeq = 1;
  await resetDatabase(db);
  await db.insert(connections).values({
    id: "c1", merchantId: TEST_MERCHANT_ID, channel: "etsy", externalAccountId: "shop-1",
    displayName: "Shop One", encryptedCredentials: "v2:k1:a:b:c",
  });
});

const ORDER_PAYLOAD_KEYS = [
  "cancelledAt", "currency", "externalOrderId", "financialStatus", "fulfillmentStatus",
  "lines", "orderNumber", "orderedAt", "shipBy", "totalPrice", "updatedAt",
];
const LINE_PAYLOAD_KEYS = [
  "action", "externalId", "externalVariantId", "fulfillment", "lineId", "price", "quantity", "sku", "title",
];

async function seedOrder(opts: { id: string; total: string | null; eventTotals: Array<string | null> }) {
  await db.insert(orders).values({
    id: opts.id, merchantId: TEST_MERCHANT_ID, connectionId: "c1", externalOrderId: `ext-${opts.id}`,
    orderNumber: `#${opts.id}`, financialStatus: "paid", fulfillmentStatus: null,
    totalPrice: opts.total, currency: opts.total === null ? null : "USD",
    orderedAt: new Date("2026-09-20T10:00:00.000Z"), updatedAt: new Date("2026-09-20T10:05:00.000Z"), cancelledAt: null,
  });
  await db.insert(orderLines).values([
    { id: `${opts.id}-b`, orderId: opts.id, lineId: "l2", sku: "SKU-2", externalId: "e2", externalVariantId: "v2",
      quantity: 1, price: opts.total === null ? null : "3.00", title: "Second", action: "sale", fulfillment: null },
    { id: `${opts.id}-a`, orderId: opts.id, lineId: "l1", sku: "SKU-1", externalId: "e1", externalVariantId: "v1",
      quantity: 2, price: opts.total === null ? null : "7.00", title: "First", action: "sale", fulfillment: null },
  ]);
  for (const eventTotal of opts.eventTotals) {
    await db.insert(events).values({
      id: `${opts.id}-e${nextEventSeq}`, merchantId: TEST_MERCHANT_ID, connectionId: "c1", channel: "etsy",
      type: "order.upserted", seq: nextEventSeq++, occurredAt: new Date("2026-09-20T10:05:00.000Z"),
      payload: { externalOrderId: `ext-${opts.id}`, totalPrice: eventTotal, currency: eventTotal === null ? null : "USD", lines: [] },
    });
  }
}

async function seedCancelledOrder(id: string) {
  await seedOrder({ id, total: "10.00", eventTotals: ["10.00"] });
  await db.update(orders)
    .set({ fulfillmentStatus: "CANCELLED", cancelledAt: new Date("2026-10-11T13:31:37.328Z") })
    .where(eq(orders.id, id));
  await db.update(orderLines).set({ price: null, action: "cancel" }).where(eq(orderLines.orderId, id));
}

async function published() {
  return db.select().from(events).where(eq(events.type, "order.upserted")).orderBy(asc(events.createdAt));
}

describe("reemitOrders", () => {
  it("finds an order whose row has money but whose latest event does not", async () => {
    await seedOrder({ id: "o1", total: "10.00", eventTotals: [null] });

    const result = await reemitOrders(db, { merchantId: TEST_MERCHANT_ID, confirm: false });

    expect(result.candidates.map((c) => c.externalOrderId)).toEqual(["ext-o1"]);
    expect(result.emitted).toBe(0);
  });

  it("writes nothing on a dry run", async () => {
    await seedOrder({ id: "o1", total: "10.00", eventTotals: [null] });
    const before = (await published()).length;

    await reemitOrders(db, { merchantId: TEST_MERCHANT_ID, confirm: false });

    expect(await published()).toHaveLength(before);
  });

  it("skips an order whose latest event already carries money", async () => {
    await seedOrder({ id: "o1", total: "10.00", eventTotals: [null, "10.00"] });

    const result = await reemitOrders(db, { merchantId: TEST_MERCHANT_ID, confirm: false });

    expect(result.candidates).toEqual([]);
  });

  it("judges by the LATEST event, not an older one", async () => {
    // Money first, then a newer event without it: the newest is what a subscriber sees.
    await seedOrder({ id: "o1", total: "10.00", eventTotals: ["10.00", null] });

    const result = await reemitOrders(db, { merchantId: TEST_MERCHANT_ID, confirm: false });

    expect(result.candidates.map((c) => c.externalOrderId)).toEqual(["ext-o1"]);
  });

  it("skips an order that has no money to publish", async () => {
    await seedOrder({ id: "o1", total: null, eventTotals: [null] });

    const result = await reemitOrders(db, { merchantId: TEST_MERCHANT_ID, confirm: false });

    expect(result.candidates).toEqual([]);
  });

  it("treats an order with no events at all as a candidate", async () => {
    await seedOrder({ id: "o1", total: "10.00", eventTotals: [] });

    const result = await reemitOrders(db, { merchantId: TEST_MERCHANT_ID, confirm: false });

    expect(result.candidates).toHaveLength(1);
  });

  it("publishes one event per candidate, with the exact wire shape importOrders emits", async () => {
    await seedOrder({ id: "o1", total: "10.00", eventTotals: [null] });
    const before = (await published()).length;

    const result = await reemitOrders(db, { merchantId: TEST_MERCHANT_ID, confirm: true });

    expect(result.emitted).toBe(1);
    const rows = await published();
    expect(rows).toHaveLength(before + 1);
    const event = rows.at(-1)!;
    expect(event.seq).toBeNull(); // the sequencer assigns it, as for any new event
    expect(event.channel).toBe("etsy");
    expect(event.connectionId).toBe("c1");

    const payload = event.payload as Record<string, unknown> & { lines: Array<Record<string, unknown>> };
    // The boundary: exactly these keys, so no field can ride along (buyer data included).
    expect(Object.keys(payload).sort()).toEqual(ORDER_PAYLOAD_KEYS);
    expect(payload).toMatchObject({
      externalOrderId: "ext-o1", orderNumber: "#o1", financialStatus: "paid", fulfillmentStatus: null,
      totalPrice: "10.00", currency: "USD", cancelledAt: null,
      orderedAt: "2026-09-20T10:00:00.000Z", updatedAt: "2026-09-20T10:05:00.000Z",
      shipBy: null, // no stored deadline: the key is present and null, never left out
    });
    expect(payload.lines.map((line) => line.lineId)).toEqual(["l1", "l2"]); // sorted, deterministic
    for (const line of payload.lines) expect(Object.keys(line).sort()).toEqual(LINE_PAYLOAD_KEYS);
    expect(payload.lines[0]).toMatchObject({ price: "7.00", quantity: 2, sku: "SKU-1", action: "sale" });
  });

  it("uses the order's own updatedAt as occurredAt, not the time of the re-emit", async () => {
    await seedOrder({ id: "o1", total: "10.00", eventTotals: [null] });

    await reemitOrders(db, { merchantId: TEST_MERCHANT_ID, confirm: true });

    const event = (await published()).at(-1)!;
    // The seeded event has the same occurredAt, so make sure this is the re-emitted one.
    expect(event.seq).toBeNull();
    expect(event.occurredAt.toISOString()).toBe("2026-09-20T10:05:00.000Z");
  });

  it("is idempotent: a second run finds nothing and emits nothing", async () => {
    await seedOrder({ id: "o1", total: "10.00", eventTotals: [null] });
    await reemitOrders(db, { merchantId: TEST_MERCHANT_ID, confirm: true });
    const after = (await published()).length;

    const second = await reemitOrders(db, { merchantId: TEST_MERCHANT_ID, confirm: true });

    // The first run's event is unsequenced (seq null), and an unsequenced event counts as the latest.
    expect(second.candidates).toEqual([]);
    expect(second.emitted).toBe(0);
    expect(await published()).toHaveLength(after);
  });

  it("emits all or none: a failure part-way leaves nothing published", async () => {
    await seedOrder({ id: "o1", total: "10.00", eventTotals: [null] });
    await seedOrder({ id: "o2", total: "12.00", eventTotals: [null] });
    const before = (await published()).length;

    await expect(
      reemitOrders(db, { merchantId: TEST_MERCHANT_ID, confirm: true, afterEachEmit: (n) => { if (n === 1) throw new Error("boom"); } }),
    ).rejects.toThrow("boom");

    expect(await published()).toHaveLength(before);
  });

  it("re-emits exactly the payload importOrders publishes for the same order", async () => {
    const order: NormalizedOrder = {
      externalOrderId: "ext-x", orderNumber: "#x", financialStatus: "paid", fulfillmentStatus: null,
      totalPrice: "10.00", currency: "USD",
      orderedAt: new Date("2026-09-20T10:00:00.000Z"), updatedAt: new Date("2026-09-20T10:05:00.000Z"), cancelledAt: null,
      shipBy: new Date("2026-09-22T21:00:00.000Z"),
      lines: [
        { lineId: "l1", sku: "SKU-1", externalId: "e1", externalVariantId: "v1", quantity: 2, price: "7.00",
          title: "First", action: "sale", fulfillment: null },
        { lineId: "l2", sku: "SKU-2", externalId: "e2", externalVariantId: "v2", quantity: 1, price: "3.00",
          title: "Second", action: "sale", fulfillment: "fba" },
      ],
    };
    const [connection] = await db.select().from(connections).where(eq(connections.id, "c1"));
    await importOrders(db, {
      connection: connection!, fetchOrders: async () => [order], now: new Date("2026-09-20T11:00:00.000Z"), reason: "poll",
    });
    const [imported] = await published();
    const importedPayload = imported!.payload as Record<string, unknown> & { lines: Array<Record<string, unknown>> };

    // Discard the event importOrders just published so the order becomes a candidate again,
    // leaving the stored order and its lines exactly as importOrders wrote them.
    await db.delete(events).where(eq(events.id, imported!.id));
    await reemitOrders(db, { merchantId: TEST_MERCHANT_ID, confirm: true });
    const [reemitted] = await published();
    const reemittedPayload = reemitted!.payload as Record<string, unknown> & { lines: Array<Record<string, unknown>> };

    // The hard-coded key lists used above must themselves match what importOrders really emits.
    expect(Object.keys(importedPayload).sort()).toEqual(ORDER_PAYLOAD_KEYS);
    for (const line of importedPayload.lines) expect(Object.keys(line).sort()).toEqual(LINE_PAYLOAD_KEYS);

    expect(Object.keys(reemittedPayload).sort()).toEqual(Object.keys(importedPayload).sort());
    expect(reemittedPayload.lines.map((line) => Object.keys(line).sort()))
      .toEqual(importedPayload.lines.map((line) => Object.keys(line).sort()));
    expect(reemittedPayload).toEqual(importedPayload);
    expect(reemittedPayload.shipBy).toBe("2026-09-22T21:00:00.000Z");
    expect(reemitted!.occurredAt).toEqual(imported!.occurredAt);
  });
});

describe("reemitOrders with cancelled: true", () => {
  it("picks every cancelled order, even one whose latest event already carries money", async () => {
    await seedCancelledOrder("o1");
    await seedOrder({ id: "o2", total: "12.00", eventTotals: ["12.00"] });

    const result = await reemitOrders(db, { merchantId: TEST_MERCHANT_ID, confirm: false, cancelled: true });

    expect(result.candidates.map((c) => c.externalOrderId)).toEqual(["ext-o1"]);
  });

  it("publishes the stored cancellation, null line prices included", async () => {
    await seedCancelledOrder("o1");

    const result = await reemitOrders(db, { merchantId: TEST_MERCHANT_ID, confirm: true, cancelled: true });

    expect(result.emitted).toBe(1);
    const payload = (await published()).at(-1)!.payload as Record<string, unknown> & { lines: Array<Record<string, unknown>> };
    expect(payload).toMatchObject({
      externalOrderId: "ext-o1", fulfillmentStatus: "CANCELLED", cancelledAt: "2026-10-11T13:31:37.328Z", totalPrice: "10.00",
    });
    expect(payload.lines.every((line) => line.price === null && line.action === "cancel")).toBe(true);
  });

  it("leaves the default mode unchanged: a cancelled order with money in its latest event is not a candidate", async () => {
    await seedCancelledOrder("o1");

    const result = await reemitOrders(db, { merchantId: TEST_MERCHANT_ID, confirm: false });

    expect(result.candidates).toEqual([]);
  });
});

describe("reemitOrders with shipBy: true", () => {
  // 5 PM Eastern on 2026-12-02: a Walmart-style cutoff, deliberately not the end of a day.
  const DEADLINE = new Date("2026-12-02T22:00:00.000Z");

  async function seedWithDeadline(id: string, set: Partial<typeof orders.$inferInsert> = {}) {
    await seedOrder({ id, total: "10.00", eventTotals: ["10.00"] });
    await db.update(orders).set({ shipBy: DEADLINE, ...set }).where(eq(orders.id, id));
  }

  it("selects exactly the open orders that have a deadline", async () => {
    await seedWithDeadline("open-null");
    await seedWithDeadline("open-amazon", { fulfillmentStatus: "UNSHIPPED" });
    await seedWithDeadline("open-pending", { fulfillmentStatus: "PENDING" });
    await seedWithDeadline("open-etsy", { fulfillmentStatus: "Paid" });
    await seedWithDeadline("open-walmart", { fulfillmentStatus: "acknowledged" });
    await seedWithDeadline("part-walmart", { fulfillmentStatus: "partially_fulfilled" });
    await seedWithDeadline("part-amazon", { fulfillmentStatus: "PARTIALLY_SHIPPED" });

    await seedWithDeadline("no-deadline", { shipBy: null });
    await seedWithDeadline("cancelled-at", { cancelledAt: new Date("2026-12-01T09:00:00.000Z") });
    await seedWithDeadline("cancelled-amazon", { fulfillmentStatus: "CANCELLED" });
    await seedWithDeadline("cancelled-etsy", { fulfillmentStatus: "Canceled" });
    await seedWithDeadline("shipped-amazon", { fulfillmentStatus: "SHIPPED" });
    await seedWithDeadline("shipped-walmart", { fulfillmentStatus: "fulfilled" });
    await seedWithDeadline("shipped-etsy", { fulfillmentStatus: " Completed " });
    await seedWithDeadline("delivered", { fulfillmentStatus: "Delivered" });

    const result = await reemitOrders(db, { merchantId: TEST_MERCHANT_ID, confirm: false, shipBy: true });

    expect(result.candidates.map((c) => c.externalOrderId).sort()).toEqual([
      "ext-open-amazon", "ext-open-etsy", "ext-open-null", "ext-open-pending", "ext-open-walmart",
      "ext-part-amazon", "ext-part-walmart",
    ]);
    expect(result.candidates.every((c) => c.shipBy?.getTime() === DEADLINE.getTime())).toBe(true);
    expect(result.emitted).toBe(0);
  });

  it("does not need money: an open order with a deadline and no total is selected", async () => {
    await seedOrder({ id: "o1", total: null, eventTotals: [null] });
    await db.update(orders).set({ shipBy: DEADLINE }).where(eq(orders.id, "o1"));

    const result = await reemitOrders(db, { merchantId: TEST_MERCHANT_ID, confirm: false, shipBy: true });

    expect(result.candidates.map((c) => c.externalOrderId)).toEqual(["ext-o1"]);
    expect(result.candidates[0]?.totalPrice).toBeNull();
  });

  it("leaves another merchant's orders alone", async () => {
    await db.insert(merchants).values({ id: "merchant-other", name: "Other" });
    await db.insert(connections).values({
      id: "c2", merchantId: "merchant-other", channel: "walmart", externalAccountId: "seller-2",
      displayName: "Other Shop", encryptedCredentials: "v2:k1:a:b:c",
    });
    await db.insert(orders).values({
      id: "other", merchantId: "merchant-other", connectionId: "c2", externalOrderId: "ext-other", orderNumber: "#other",
      financialStatus: "paid", fulfillmentStatus: null, totalPrice: "5.00", currency: "USD",
      orderedAt: new Date("2026-09-20T10:00:00.000Z"), updatedAt: new Date("2026-09-20T10:05:00.000Z"), cancelledAt: null,
      shipBy: DEADLINE,
    });
    await seedWithDeadline("mine");

    const result = await reemitOrders(db, { merchantId: TEST_MERCHANT_ID, confirm: false, shipBy: true });

    expect(result.candidates.map((c) => c.externalOrderId)).toEqual(["ext-mine"]);
  });

  it("writes nothing on a dry run", async () => {
    await seedWithDeadline("o1");
    const before = (await published()).length;

    await reemitOrders(db, { merchantId: TEST_MERCHANT_ID, confirm: false, shipBy: true });

    expect(await published()).toHaveLength(before);
  });

  it("publishes one event per open order, carrying the deadline as the same instant in ISO form", async () => {
    await seedWithDeadline("o1");
    await seedWithDeadline("o2", { fulfillmentStatus: "SHIPPED" });
    const before = (await published()).length;

    const result = await reemitOrders(db, { merchantId: TEST_MERCHANT_ID, confirm: true, shipBy: true });

    expect(result.emitted).toBe(1);
    const rows = await published();
    expect(rows).toHaveLength(before + 1);
    const event = rows.at(-1)!;
    expect(event.seq).toBeNull();
    expect(event.occurredAt.toISOString()).toBe("2026-09-20T10:05:00.000Z");
    const payload = event.payload as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(ORDER_PAYLOAD_KEYS);
    expect(payload).toMatchObject({ externalOrderId: "ext-o1", shipBy: "2026-12-02T22:00:00.000Z", totalPrice: "10.00" });
  });

  it("leaves the other modes unchanged: a deadline alone makes no order a candidate", async () => {
    await seedWithDeadline("o1");

    expect((await reemitOrders(db, { merchantId: TEST_MERCHANT_ID, confirm: false })).candidates).toEqual([]);
    expect((await reemitOrders(db, { merchantId: TEST_MERCHANT_ID, confirm: false, cancelled: true })).candidates).toEqual([]);
  });

  it("refuses to combine with cancelled: the two select opposite orders", async () => {
    await expect(reemitOrders(db, { merchantId: TEST_MERCHANT_ID, confirm: false, shipBy: true, cancelled: true }))
      .rejects.toThrow("only one of");
  });
});
