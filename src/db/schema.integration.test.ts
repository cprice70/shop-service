import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { events, connections } from "./schema.js";
import { resetDatabase, withTestDatabase, TEST_MERCHANT_ID } from "../test/database.js";

const { db, close } = await withTestDatabase();
afterAll(() => close());
beforeEach(() => resetDatabase(db));

describe("schema", () => {
  it("rejects two connections for the same marketplace account", async () => {
    const row = {
      merchantId: TEST_MERCHANT_ID,
      channel: "etsy" as const,
      externalAccountId: "shop-1",
      displayName: "Shop One",
      encryptedCredentials: "v2:k1:a:b:c",
    };
    await db.insert(connections).values({ id: "c1", ...row });
    await expect(db.insert(connections).values({ id: "c2", ...row })).rejects.toThrow();
  });

  it("allows many unsequenced events but only one of each sequence number", async () => {
    const base = { merchantId: TEST_MERCHANT_ID, type: "order.upserted", payload: {}, occurredAt: new Date() };
    await db.insert(events).values([{ id: "e1", ...base }, { id: "e2", ...base }]);
    await db.insert(events).values({ id: "e3", ...base, seq: 1 });
    await expect(db.insert(events).values({ id: "e4", ...base, seq: 1 })).rejects.toThrow();
  });
});
