import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { merchants } from "../src/db/schema.js";
import { resetDatabase, withTestDatabase, TEST_MERCHANT_ID } from "../src/test/database.js";
import { createMerchant } from "./create-merchant.js";

const { db, close } = await withTestDatabase();
afterAll(() => close());
beforeEach(() => resetDatabase(db));

describe("createMerchant", () => {
  it("creates the merchant with the given id and name", async () => {
    await createMerchant(db, { id: "second-seller", name: "Second Seller" });

    const [row] = await db.select().from(merchants).where(eq(merchants.id, "second-seller"));
    expect(row?.name).toBe("Second Seller");
  });

  it("refuses an id that already exists and leaves that merchant as it was", async () => {
    await expect(createMerchant(db, { id: TEST_MERCHANT_ID, name: "Impostor" })).rejects.toThrow(/already exists/);

    const [row] = await db.select().from(merchants).where(eq(merchants.id, TEST_MERCHANT_ID));
    expect(row?.name).toBe("Test Merchant");
  });
});
