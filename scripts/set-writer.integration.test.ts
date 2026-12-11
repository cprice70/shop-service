import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { connections, merchants, subscriptions } from "../src/db/schema.js";
import { resetDatabase, withTestDatabase, TEST_MERCHANT_ID } from "../src/test/database.js";
import { setWriter } from "./set-writer.js";

const { db, close } = await withTestDatabase();
afterAll(() => close());

async function subscription(id: string, merchantId = TEST_MERCHANT_ID) {
  await db.insert(subscriptions).values({
    id,
    merchantId,
    remoteTenantId: `tenant-${id}`,
    name: id,
    encryptedSigningSecret: "sealed",
    pullTokenHash: `hash-${id}`,
  });
}

beforeEach(async () => {
  await resetDatabase(db);
  await db.insert(connections).values({
    id: "conn-1",
    merchantId: TEST_MERCHANT_ID,
    channel: "amazon",
    externalAccountId: "A2SELLER",
    displayName: "Amazon",
    encryptedCredentials: "sealed",
  });
  await subscription("sub-1");
});

const writerOf = async (id: string) =>
  (await db.select({ writer: connections.writerSubscriptionId }).from(connections).where(eq(connections.id, id)))[0]?.writer;

describe("setWriter", () => {
  it("sets the writer", async () => {
    expect(await setWriter(db, { connectionId: "conn-1", subscriptionId: "sub-1" })).toEqual({ ok: true });
    expect(await writerOf("conn-1")).toBe("sub-1");
  });

  it("clears the writer", async () => {
    await setWriter(db, { connectionId: "conn-1", subscriptionId: "sub-1" });
    expect(await setWriter(db, { connectionId: "conn-1", subscriptionId: null })).toEqual({ ok: true });
    expect(await writerOf("conn-1")).toBeNull();
  });

  it("refuses another merchant's subscription", async () => {
    await db.insert(merchants).values({ id: "merchant-other", name: "Other" });
    await subscription("sub-other", "merchant-other");
    expect(await setWriter(db, { connectionId: "conn-1", subscriptionId: "sub-other" })).toEqual({ ok: false, error: "different_merchant" });
    expect(await writerOf("conn-1")).toBeNull();
  });

  it("refuses unknown ids", async () => {
    expect(await setWriter(db, { connectionId: "nope", subscriptionId: "sub-1" })).toEqual({ ok: false, error: "connection_not_found" });
    expect(await setWriter(db, { connectionId: "conn-1", subscriptionId: "nope" })).toEqual({ ok: false, error: "subscription_not_found" });
  });

  it("forgets the writer when its subscription is deleted", async () => {
    await setWriter(db, { connectionId: "conn-1", subscriptionId: "sub-1" });
    await db.delete(subscriptions).where(eq(subscriptions.id, "sub-1"));
    expect(await writerOf("conn-1")).toBeNull();
  });
});
