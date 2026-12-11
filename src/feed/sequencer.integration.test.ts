import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { asc, eq, isNull } from "drizzle-orm";
import { events, merchants } from "../db/schema.js";
import { resetDatabase, withTestDatabase, TEST_MERCHANT_ID } from "../test/database.js";
import { appendEvent } from "./events.js";
import { sequencePendingEvents } from "./sequencer.js";

const { db, close } = await withTestDatabase();
afterAll(() => close());
beforeEach(() => resetDatabase(db));

async function append(type: string) {
  await db.transaction(async (tx) => {
    await appendEvent(tx as never, {
      merchantId: TEST_MERCHANT_ID, type, payload: { type }, occurredAt: new Date(),
    });
  });
}

describe("sequencer", () => {
  it("assigns gap-free sequence numbers in insertion order", async () => {
    await append("a"); await append("b"); await append("c");
    const assigned = await sequencePendingEvents(db);
    expect(assigned).toBe(3);
    const rows = await db.select().from(events).orderBy(asc(events.seq));
    expect(rows.map((row) => row.seq)).toEqual([1, 2, 3]);
    expect(rows.map((row) => row.type)).toEqual(["a", "b", "c"]);
  });

  it("continues from the highest existing sequence", async () => {
    await append("a");
    await sequencePendingEvents(db);
    await append("b");
    await sequencePendingEvents(db);
    const rows = await db.select().from(events).orderBy(asc(events.seq));
    expect(rows.map((row) => row.seq)).toEqual([1, 2]);
  });

  it("is a no-op when nothing is pending", async () => {
    expect(await sequencePendingEvents(db)).toBe(0);
  });

  it("leaves nothing unsequenced after a concurrent run", async () => {
    await Promise.all(["a", "b", "c", "d", "e"].map((type) => append(type)));
    await Promise.all([sequencePendingEvents(db), sequencePendingEvents(db)]);
    const pending = await db.select().from(events).where(isNull(events.seq));
    expect(pending).toHaveLength(0);
    const rows = await db.select().from(events).orderBy(asc(events.seq));
    expect(rows.map((row) => row.seq)).toEqual([1, 2, 3, 4, 5]);
  });

  it("leaves nothing unsequenced with many concurrent runs", async () => {
    // Stress test: more events and more concurrent runs to expose races
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => append(`event_${i}`))
    );
    // Run 4 concurrent sequencer passes to increase contention
    await Promise.all([
      sequencePendingEvents(db),
      sequencePendingEvents(db),
      sequencePendingEvents(db),
      sequencePendingEvents(db),
    ]);
    const pending = await db.select().from(events).where(isNull(events.seq));
    expect(pending).toHaveLength(0);
    const rows = await db.select().from(events).orderBy(asc(events.seq));
    expect(rows.map((row) => row.seq)).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 1)
    );
    // Verify no duplicates
    const seqs = rows.map((row) => row.seq);
    const uniqueSeqs = new Set(seqs);
    expect(uniqueSeqs.size).toBe(seqs.length);
  });

  it("assigns gap-free sequences per merchant independently", async () => {
    const merchant2 = "test-merchant-2";

    // Insert second merchant
    await db.insert(merchants).values({ id: merchant2, name: "Test Merchant 2" });

    // Append events for both merchants in order
    await db.transaction(async (tx) => {
      await appendEvent(tx as never, {
        merchantId: TEST_MERCHANT_ID,
        type: "m1_a",
        payload: { type: "m1_a" },
        occurredAt: new Date(1),
      });
    });
    await db.transaction(async (tx) => {
      await appendEvent(tx as never, {
        merchantId: merchant2,
        type: "m2_a",
        payload: { type: "m2_a" },
        occurredAt: new Date(2),
      });
    });
    await db.transaction(async (tx) => {
      await appendEvent(tx as never, {
        merchantId: TEST_MERCHANT_ID,
        type: "m1_b",
        payload: { type: "m1_b" },
        occurredAt: new Date(3),
      });
    });
    await db.transaction(async (tx) => {
      await appendEvent(tx as never, {
        merchantId: merchant2,
        type: "m2_b",
        payload: { type: "m2_b" },
        occurredAt: new Date(4),
      });
    });

    // Sequence in concurrent passes
    await Promise.all([
      sequencePendingEvents(db),
      sequencePendingEvents(db),
    ]);

    // Verify both merchants have gap-free sequences starting at 1
    const m1Rows = await db
      .select()
      .from(events)
      .where(eq(events.merchantId, TEST_MERCHANT_ID))
      .orderBy(asc(events.seq));
    const m2Rows = await db
      .select()
      .from(events)
      .where(eq(events.merchantId, merchant2))
      .orderBy(asc(events.seq));

    expect(m1Rows.map((row) => row.seq)).toEqual([1, 2]);
    expect(m2Rows.map((row) => row.seq)).toEqual([1, 2]);
    expect(m1Rows.map((row) => row.type)).toEqual(["m1_a", "m1_b"]);
    expect(m2Rows.map((row) => row.type)).toEqual(["m2_a", "m2_b"]);
  });
});
