import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { resetDatabase, withTestDatabase, TEST_MERCHANT_ID } from "../test/database.js";
import { parseKeyRing } from "../crypto/keyring.js";
import { createSubscription, findSubscriptionByToken } from "./repository.js";

const ring = parseKeyRing(JSON.stringify({ k1: randomBytes(32).toString("base64") }), "k1");
const { db, close } = await withTestDatabase();
afterAll(() => close());
beforeEach(() => resetDatabase(db));

describe("subscription lookup", () => {
  it("finds a subscription by its pull token and never stores the token", async () => {
    const created = await createSubscription(db, ring, {
      merchantId: TEST_MERCHANT_ID, remoteTenantId: "org-shopsync", name: "shopsync",
      webhookUrl: "https://shopsync.example.com/api/webhooks/sync",
    });
    const found = await findSubscriptionByToken(db, created.pullToken);
    expect(found?.id).toBe(created.subscription.id);
    expect(found?.remoteTenantId).toBe("org-shopsync");
    expect(JSON.stringify(found)).not.toContain(created.pullToken);
  });

  it("returns null for an unknown token", async () => {
    expect(await findSubscriptionByToken(db, "nope")).toBeNull();
  });

  it("seals the signing secret at rest", async () => {
    const created = await createSubscription(db, ring, {
      merchantId: TEST_MERCHANT_ID, remoteTenantId: "org-1", name: "app", webhookUrl: null,
    });
    expect(created.subscription.encryptedSigningSecret.startsWith("v2:k1:")).toBe(true);
    expect(created.subscription.encryptedSigningSecret).not.toContain(created.signingSecret);
  });
});

describe("security: secrets in storage", () => {
  it("never stores raw pull token or signing secret anywhere in the row", async () => {
    const created = await createSubscription(db, ring, {
      merchantId: TEST_MERCHANT_ID, remoteTenantId: "org-1", name: "app", webhookUrl: null,
    });
    const row = created.subscription;
    const serialized = JSON.stringify(row);

    // Verify raw token is not in any field
    expect(row.pullTokenHash).not.toBe(created.pullToken);
    expect(serialized).not.toContain(created.pullToken);

    // Verify raw signing secret is not in any field
    expect(row.encryptedSigningSecret).not.toContain(created.signingSecret);
    expect(serialized).not.toContain(created.signingSecret);

    // Verify the hash is deterministic but different from token
    expect(row.pullTokenHash).toHaveLength(64); // SHA-256 hex is 64 chars
  });
});

describe("security: token prefix/suffix attacks", () => {
  it("rejects prefix, suffix, and empty string tokens", async () => {
    const created = await createSubscription(db, ring, {
      merchantId: TEST_MERCHANT_ID, remoteTenantId: "org-1", name: "app", webhookUrl: null,
    });

    // Should not find with prefix
    const prefix = created.pullToken.substring(0, 32);
    expect(await findSubscriptionByToken(db, prefix)).toBeNull();

    // Should not find with suffix
    const suffix = created.pullToken.substring(32);
    expect(await findSubscriptionByToken(db, suffix)).toBeNull();

    // Should not find with empty string
    expect(await findSubscriptionByToken(db, "")).toBeNull();
  });
});

describe("security: multiple subscriptions", () => {
  it("allows two subscriptions for the same merchant with different tokens", async () => {
    const sub1 = await createSubscription(db, ring, {
      merchantId: TEST_MERCHANT_ID, remoteTenantId: "org-1", name: "app-1", webhookUrl: null,
    });
    const sub2 = await createSubscription(db, ring, {
      merchantId: TEST_MERCHANT_ID, remoteTenantId: "org-2", name: "app-2", webhookUrl: null,
    });

    // Verify each token resolves to its correct subscription
    const found1 = await findSubscriptionByToken(db, sub1.pullToken);
    expect(found1?.id).toBe(sub1.subscription.id);
    expect(found1?.remoteTenantId).toBe("org-1");

    const found2 = await findSubscriptionByToken(db, sub2.pullToken);
    expect(found2?.id).toBe(sub2.subscription.id);
    expect(found2?.remoteTenantId).toBe("org-2");

    // Verify tokens are different
    expect(sub1.pullToken).not.toBe(sub2.pullToken);
  });

  it("creates new rows with different tokens when called twice with identical input", async () => {
    const input = {
      merchantId: TEST_MERCHANT_ID, remoteTenantId: "org-1", name: "app", webhookUrl: null,
    };

    const sub1 = await createSubscription(db, ring, input);
    const sub2 = await createSubscription(db, ring, input);

    // Both should exist and have different IDs and tokens
    expect(sub1.subscription.id).not.toBe(sub2.subscription.id);
    expect(sub1.pullToken).not.toBe(sub2.pullToken);

    // Both should be independently findable
    const found1 = await findSubscriptionByToken(db, sub1.pullToken);
    expect(found1?.id).toBe(sub1.subscription.id);

    const found2 = await findSubscriptionByToken(db, sub2.pullToken);
    expect(found2?.id).toBe(sub2.subscription.id);
  });
});
