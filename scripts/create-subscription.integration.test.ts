import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { subscriptions } from "../src/db/schema.js";
import { resetDatabase, withTestDatabase, TEST_MERCHANT_ID } from "../src/test/database.js";
import { parseKeyRing } from "../src/crypto/keyring.js";
import { open } from "../src/crypto/envelope.js";
import { findSubscriptionByToken } from "../src/subscriptions/repository.js";
import { provisionSubscription } from "./create-subscription.js";

const ring = parseKeyRing(JSON.stringify({ k1: randomBytes(32).toString("base64") }), "k1");
const { db, close } = await withTestDatabase();
afterAll(() => close());
beforeEach(() => resetDatabase(db));

const input = {
  merchantId: TEST_MERCHANT_ID,
  remoteTenantId: "org-1",
  name: "ShopSync",
  webhookUrl: null,
};

describe("provisionSubscription", () => {
  it("returns a token that authenticates against the stored hash", async () => {
    const { pullToken } = await provisionSubscription(db, ring, input);
    const found = await findSubscriptionByToken(db, pullToken);
    expect(found?.remoteTenantId).toBe("org-1");
  });

  it("stores the signing secret sealed, not in the clear", async () => {
    const { signingSecret } = await provisionSubscription(db, ring, input);
    const [row] = await db.select().from(subscriptions);
    expect(row?.encryptedSigningSecret).not.toContain(signingSecret);
    expect(open(ring, TEST_MERCHANT_ID, row!.encryptedSigningSecret)).toBe(signingSecret);
  });

  it("starts at cursor zero so the subscriber replays history", async () => {
    await provisionSubscription(db, ring, input);
    const [row] = await db.select().from(subscriptions);
    expect(row?.cursor).toBe(0);
  });

  it("refuses a second subscription for the same tenant unless forced", async () => {
    await provisionSubscription(db, ring, input);
    await expect(provisionSubscription(db, ring, input)).rejects.toThrow(/already has a subscription/);
    expect(await db.select().from(subscriptions)).toHaveLength(1);
  });

  it("allows a deliberate second subscription when forced", async () => {
    await provisionSubscription(db, ring, input);
    await provisionSubscription(db, ring, { ...input, force: true });
    expect(await db.select().from(subscriptions)).toHaveLength(2);
  });

  it("refuses a webhook URL that is not https or points at a private address", async () => {
    for (const webhookUrl of ["http://app.example.com/hook", "https://169.254.169.254/hook", "https://localhost/hook"]) {
      await expect(provisionSubscription(db, ring, { ...input, webhookUrl })).rejects.toThrow(/Webhook URL/);
    }
    expect(await db.select().from(subscriptions)).toHaveLength(0);
  });
});
