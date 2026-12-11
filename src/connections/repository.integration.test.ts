import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { connections } from "../db/schema.js";
import { resetDatabase, withTestDatabase, TEST_MERCHANT_ID } from "../test/database.js";
import { listActiveConnections, markConnectionError, withLockedConnection } from "./repository.js";

const { db, close } = await withTestDatabase();
afterAll(() => close());

beforeEach(async () => {
  await resetDatabase(db);
  await db.insert(connections).values({
    id: "c1",
    merchantId: TEST_MERCHANT_ID,
    channel: "etsy",
    externalAccountId: "shop-1",
    displayName: "Shop One",
    encryptedCredentials: "v2:k1:a:b:c",
  });
});

describe("connection repository", () => {
  it("lists only active connections for a channel", async () => {
    await db.insert(connections).values({
      id: "c2",
      merchantId: TEST_MERCHANT_ID,
      channel: "etsy",
      externalAccountId: "shop-2",
      displayName: "Shop Two",
      encryptedCredentials: "v2:k1:a:b:c",
      status: "disconnected",
    });
    const active = await listActiveConnections(db, "etsy");
    expect(active.map((row) => row.id)).toEqual(["c1"]);
  });

  it("serializes two concurrent holders of the same connection", async () => {
    const order: string[] = [];
    const first = withLockedConnection(db, "c1", async () => {
      order.push("first-in");
      await new Promise((resolve) => setTimeout(resolve, 150));
      order.push("first-out");
      return 1;
    });
    const second = withLockedConnection(db, "c1", async () => {
      order.push("second-in");
      return 2;
    });
    await Promise.all([first, second]);
    expect(order).toEqual(["first-in", "first-out", "second-in"]);
  });

  it("records a definite failure as an error status", async () => {
    await markConnectionError(db, "c1", "Etsy rejected the stored grant.");
    const [row] = await db.select().from(connections);
    expect(row?.status).toBe("error");
    expect(row?.lastError).toBe("Etsy rejected the stored grant.");
  });
});
