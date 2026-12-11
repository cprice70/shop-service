import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { connections, events, listings } from "../db/schema.js";
import { resetDatabase, withTestDatabase, TEST_MERCHANT_ID } from "../test/database.js";
import { importListings, type NormalizedListing } from "./listings.js";

const { db, close } = await withTestDatabase();
afterAll(() => close());

const baseNow = new Date("2026-09-20T12:00:00.000Z");
const one: NormalizedListing = {
  externalSku: "SKU-1", externalVariantId: "v1", externalId: "e1", title: "Widget",
  barcode: null, status: "active", quantity: 4, fulfillmentType: null,
};
const two: NormalizedListing = { ...one, externalSku: "SKU-2", externalVariantId: "v2", externalId: "e2" };

let runCount = 0;

beforeEach(async () => {
  runCount = 0;
  await resetDatabase(db);
  await db.insert(connections).values({
    id: "c1", merchantId: TEST_MERCHANT_ID, channel: "etsy", externalAccountId: "shop-1",
    displayName: "Shop One", encryptedCredentials: "v2:k1:a:b:c",
  });
});

async function run(rows: NormalizedListing[], complete = true, now = new Date(baseNow.getTime() + runCount++ * 1000)) {
  const [connection] = await db.select().from(connections).where(eq(connections.id, "c1"));
  return importListings(db, { connection: connection!, fetchListings: async () => ({ listings: rows, complete }), now });
}

describe("importListings", () => {
  it("stores listings and publishes one event each", async () => {
    await run([one, two]);
    expect(await db.select().from(listings)).toHaveLength(2);
    const published = await db.select().from(events);
    expect(published.filter((event) => event.type === "listing.upserted")).toHaveLength(2);
  });

  it("marks a listing removed when a complete run no longer sees it", async () => {
    await run([one, two]);
    await run([one]);
    const rows = await db.select().from(listings);
    const gone = rows.find((row) => row.externalSku === "SKU-2");
    expect(gone?.removedAt).not.toBeNull();
    const removals = (await db.select().from(events)).filter((event) => event.type === "listing.removed");
    expect(removals).toHaveLength(1);
  });

  it("never removes anything after a partial run", async () => {
    await run([one, two]);
    await run([one], false);
    const rows = await db.select().from(listings);
    expect(rows.every((row) => row.removedAt === null)).toBe(true);
  });

  it("republishes an event only when the listing actually changed", async () => {
    await run([one]);
    const before = (await db.select().from(events)).length;
    await run([one]);
    expect((await db.select().from(events)).length).toBe(before);
    await run([{ ...one, quantity: 9 }]);
    expect((await db.select().from(events)).length).toBe(before + 1);
  });

  it("does not remove listings when two complete runs happen with the same now, even with duplicates", async () => {
    const sharedNow = new Date("2026-09-20T13:00:00.000Z");
    await run([one, two], true, sharedNow);
    // Second run with same now but including a duplicate
    await run([one, one, two], true, sharedNow);
    const rows = await db.select().from(listings);
    expect(rows.every((row) => row.removedAt === null)).toBe(true);
  });

  it("clears removedAt and publishes event when a removed listing is relisted", async () => {
    await run([one, two]);
    await run([one]);
    let gone = (await db.select().from(listings)).find((row) => row.externalSku === "SKU-2");
    expect(gone?.removedAt).not.toBeNull();

    await run([one, two]);
    gone = (await db.select().from(listings)).find((row) => row.externalSku === "SKU-2");
    expect(gone?.removedAt).toBeNull();

    const upsertedEvents = (await db.select().from(events)).filter((event) => event.type === "listing.upserted" && (event.payload as any).externalSku === "SKU-2");
    expect(upsertedEvents.length).toBeGreaterThan(1);
  });

  it("handles listings with empty variant id correctly", async () => {
    const noVariant: NormalizedListing = {
      externalSku: "SKU-3", externalVariantId: "", externalId: "e3", title: "NoVariant",
      barcode: null, status: "active", quantity: 5, fulfillmentType: null,
    };
    await run([noVariant]);
    const rows = await db.select().from(listings);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.externalVariantId).toBe("");

    // Re-import the same listing and ensure it doesn't create a duplicate
    await run([noVariant]);
    expect(await db.select().from(listings)).toHaveLength(1);
  });

  it("removes all listings when a complete empty run happens", async () => {
    await run([one, two]);
    expect(await db.select().from(listings)).toHaveLength(2);

    await run([]);
    const rows = await db.select().from(listings);
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.removedAt !== null)).toBe(true);

    const removals = (await db.select().from(events)).filter((event) => event.type === "listing.removed");
    expect(removals).toHaveLength(2);
  });
});
