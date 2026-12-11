import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { connections, events } from "../db/schema.js";
import { resetDatabase, withTestDatabase, TEST_MERCHANT_ID } from "../test/database.js";
import { readFeed, MAX_FEED_LIMIT } from "./reader.js";

const { db, close } = await withTestDatabase();
afterAll(() => close());
beforeEach(() => resetDatabase(db));

async function seed(rows: { seq: number; type: string; channel?: "etsy" | "amazon" }[]) {
  await db.insert(events).values(rows.map((row) => ({
    id: randomUUID(),
    merchantId: TEST_MERCHANT_ID,
    seq: row.seq,
    type: row.type,
    channel: row.channel ?? null,
    payload: { seq: row.seq },
    occurredAt: new Date(),
  })));
}

describe("readFeed", () => {
  it("returns events after the cursor in sequence order", async () => {
    await seed([{ seq: 1, type: "a" }, { seq: 2, type: "b" }, { seq: 3, type: "c" }]);
    const page = await readFeed(db, { merchantId: TEST_MERCHANT_ID, cursor: 1, limit: 10 });
    expect(page.events.map((event) => event.seq)).toEqual([2, 3]);
    expect(page.nextCursor).toBe(3);
  });

  it("never returns unsequenced events", async () => {
    await seed([{ seq: 1, type: "a" }]);
    await db.insert(events).values({
      id: randomUUID(), merchantId: TEST_MERCHANT_ID, seq: null, type: "pending",
      payload: {}, occurredAt: new Date(),
    });
    const page = await readFeed(db, { merchantId: TEST_MERCHANT_ID, cursor: 0, limit: 10 });
    expect(page.events).toHaveLength(1);
  });

  it("filters by channel and event type when asked", async () => {
    await seed([
      { seq: 1, type: "order.upserted", channel: "etsy" },
      { seq: 2, type: "order.upserted", channel: "amazon" },
      { seq: 3, type: "listing.upserted", channel: "etsy" },
    ]);
    const page = await readFeed(db, {
      merchantId: TEST_MERCHANT_ID, cursor: 0, limit: 10,
      channels: ["etsy"], eventTypes: ["order.upserted"],
    });
    expect(page.events.map((event) => event.seq)).toEqual([1]);
  });

  it("keeps the cursor unchanged when the page is empty", async () => {
    await seed([{ seq: 1, type: "a" }]);
    const page = await readFeed(db, { merchantId: TEST_MERCHANT_ID, cursor: 1, limit: 10 });
    expect(page.events).toEqual([]);
    expect(page.nextCursor).toBe(1);
  });

  it("caps an oversized limit", async () => {
    await seed(Array.from({ length: 5 }, (_, index) => ({ seq: index + 1, type: "a" })));
    const page = await readFeed(db, { merchantId: TEST_MERCHANT_ID, cursor: 0, limit: 10_000 });
    expect(page.limit).toBe(MAX_FEED_LIMIT);
  });
  it("names the connection by its external account id, not only the service's own id", async () => {
    const connectionId = randomUUID();
    await db.insert(connections).values({
      id: connectionId,
      merchantId: TEST_MERCHANT_ID,
      channel: "amazon",
      externalAccountId: "A3QEN87AGWZBZI",
      displayName: "Amazon US",
      marketplaceIds: ["ATVPDKIKX0DER"],
      encryptedCredentials: "v2:k1:x:y:z",
      status: "active",
    });
    await db.insert(events).values({
      id: randomUUID(), merchantId: TEST_MERCHANT_ID, seq: 1, type: "listing.upserted",
      channel: "amazon", connectionId, payload: {}, occurredAt: new Date(),
    });

    const page = await readFeed(db, { merchantId: TEST_MERCHANT_ID, cursor: 0, limit: 10 });
    expect(page.events[0]?.externalAccountId).toBe("A3QEN87AGWZBZI");
  });

  it("leaves the external account id null for an event with no connection", async () => {
    await seed([{ seq: 1, type: "system.note" }]);
    const page = await readFeed(db, { merchantId: TEST_MERCHANT_ID, cursor: 0, limit: 10 });
    expect(page.events[0]?.externalAccountId).toBeNull();
  });
});
