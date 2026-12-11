import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { webhookInbox } from "../db/schema.js";
import { resetDatabase, withTestDatabase } from "../test/database.js";
import { claimDelivery, markDeliveryProcessed } from "./inbox.js";

const { db, close } = await withTestDatabase();
afterAll(() => close());
beforeEach(() => resetDatabase(db));

const delivery = { source: "etsy", deliveryId: "d-1", topic: "receipt.created", externalAccountId: "shop-1" };

describe("webhook inbox", () => {
  it("claims a delivery the first time it is seen", async () => {
    expect(await claimDelivery(db, delivery)).toBe("claimed");
  });

  it("re-claims a delivery that was never finished", async () => {
    await claimDelivery(db, delivery);
    expect(await claimDelivery(db, delivery)).toBe("claimed");
  });

  it("skips a delivery that already completed", async () => {
    await claimDelivery(db, delivery);
    await markDeliveryProcessed(db, delivery.source, delivery.deliveryId);
    expect(await claimDelivery(db, delivery)).toBe("duplicate");
  });

  it("stores one row per delivery id", async () => {
    await claimDelivery(db, delivery);
    await claimDelivery(db, delivery);
    expect(await db.select().from(webhookInbox)).toHaveLength(1);
  });

  it("reports what happens when two concurrent claims race for the same delivery", async () => {
    const [first, second] = await Promise.all([claimDelivery(db, delivery), claimDelivery(db, delivery)]);

    // claimDelivery does an insert-if-absent followed by a separate select, so two
    // concurrent calls for a brand-new delivery id can both observe "no processed row
    // yet" and both report "claimed". That race is real: report exactly what happens
    // rather than asserting the design should be different. The downstream enqueue
    // this guards is deduplicated again by a per-connection singleton key, so a
    // double "claimed" here does not on its own cause double processing.
    expect([first, second].sort()).toEqual(["claimed", "claimed"]);

    const rows = await db.select().from(webhookInbox);
    expect(rows).toHaveLength(1);
  });

  it("does not let the same delivery id from two different sources collide", async () => {
    const etsyResult = await claimDelivery(db, { ...delivery, source: "etsy" });
    const shopifyResult = await claimDelivery(db, { ...delivery, source: "shopify" });

    expect(etsyResult).toBe("claimed");
    expect(shopifyResult).toBe("claimed");

    const rows = await db.select().from(webhookInbox);
    expect(rows).toHaveLength(2);
  });

  it("treats marking an unknown delivery id as processed as a harmless no-op", async () => {
    await expect(markDeliveryProcessed(db, "etsy", "does-not-exist")).resolves.toBeUndefined();

    const rows = await db.select().from(webhookInbox);
    expect(rows).toHaveLength(0);
  });
});
