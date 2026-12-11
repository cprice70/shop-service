import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { events, subscriptions } from "../db/schema.js";
import { resetDatabase, withTestDatabase, TEST_MERCHANT_ID } from "../test/database.js";
import { parseKeyRing } from "../crypto/keyring.js";
import { createSubscription } from "../subscriptions/repository.js";
import { deliverPending, MAX_FAILURES_BEFORE_DEGRADED } from "./deliver.js";
import { verifySignature, signPayload, SIGNATURE_HEADER, TIMESTAMP_HEADER } from "./signing.js";

const ring = parseKeyRing(JSON.stringify({ k1: randomBytes(32).toString("base64") }), "k1");
const { db, close } = await withTestDatabase();
afterAll(() => close());

let secret = "";
// Delivery refuses a host that does not resolve to a public address; these hosts are not real.
const resolve = async () => ["93.184.216.34"];

beforeEach(async () => {
  await resetDatabase(db);
  const created = await createSubscription(db, ring, {
    merchantId: TEST_MERCHANT_ID, remoteTenantId: "org-1", name: "shopkeep",
    webhookUrl: "https://shopkeep.example.com/api/webhooks/sync",
  });
  secret = created.signingSecret;
  await db.insert(events).values({
    id: randomUUID(), merchantId: TEST_MERCHANT_ID, seq: 1, type: "order.upserted",
    payload: { seq: 1 }, occurredAt: new Date(),
  });
});

describe("deliverPending", () => {
  it("posts a signed body the subscriber can verify", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 200 }));
    await deliverPending(db, ring, { resolve, fetch: fetchImpl as unknown as typeof fetch, now: () => 1_770_000_000_000 });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(verifySignature({
      secret, body: init.body as string, signature: headers[SIGNATURE_HEADER]!,
      timestamp: Number(headers[TIMESTAMP_HEADER]), now: 1_770_000_000_000,
    })).toBe(true);
  });

  it("degrades the subscription after repeated failures", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 500 }));
    for (let attempt = 0; attempt < MAX_FAILURES_BEFORE_DEGRADED; attempt += 1) {
      await deliverPending(db, ring, { resolve, fetch: fetchImpl as unknown as typeof fetch, now: () => Date.now() });
    }
    const [row] = await db.select().from(subscriptions);
    expect(row?.deliveryStatus).toBe("degraded");
  });

  it("skips a subscription with no webhook url", async () => {
    await db.update(subscriptions).set({ webhookUrl: null });
    const fetchImpl = vi.fn();
    await deliverPending(db, ring, { resolve, fetch: fetchImpl as unknown as typeof fetch, now: () => Date.now() });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("does not advance the cursor when delivery fails", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 500 }));
    await deliverPending(db, ring, { resolve, fetch: fetchImpl as unknown as typeof fetch, now: () => Date.now() });
    const [row] = await db.select().from(subscriptions);
    expect(row?.cursor).toBe(0);
  });

  it("counts a thrown network error as delivery failure", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("Network timeout");
    });
    await deliverPending(db, ring, { resolve, fetch: fetchImpl as unknown as typeof fetch, now: () => Date.now() });
    const [row] = await db.select().from(subscriptions);
    expect(row?.failedDeliveries).toBe(1);
    expect(row?.cursor).toBe(0);
  });

  it("respects subscription filters when delivering", async () => {
    // Create a second subscription with a filter
    const created2 = await createSubscription(db, ring, {
      merchantId: TEST_MERCHANT_ID, remoteTenantId: "org-2", name: "filtered",
      webhookUrl: "https://filtered.example.com/api/webhooks/sync",
      channels: ["amazon"],
      eventTypes: ["order.cancelled"],
    });

    // Insert multiple events with different channels and types
    await db.insert(events).values([
      {
        id: randomUUID(), merchantId: TEST_MERCHANT_ID, seq: 2, type: "order.upserted", channel: "etsy",
        payload: { seq: 2 }, occurredAt: new Date(),
      },
      {
        id: randomUUID(), merchantId: TEST_MERCHANT_ID, seq: 3, type: "order.cancelled", channel: "amazon",
        payload: { seq: 3 }, occurredAt: new Date(),
      },
    ]);

    let filteredBodyReceived = "";
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      if (url === "https://filtered.example.com/api/webhooks/sync") {
        filteredBodyReceived = init.body as string;
      }
      return new Response(null, { status: 200 });
    });

    await deliverPending(db, ring, { resolve, fetch: fetchImpl as unknown as typeof fetch, now: () => Date.now() });

    // The filtered subscription should only receive the event matching its filters
    const filteredPayload = JSON.parse(filteredBodyReceived);
    expect(filteredPayload.events).toHaveLength(1);
    expect(filteredPayload.events[0]?.seq).toBe(3);
    expect(filteredPayload.events[0]?.type).toBe("order.cancelled");
    expect(filteredPayload.events[0]?.channel).toBe("amazon");
  });

  it("verifies that the signed body exactly matches the body sent", async () => {
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      const body = init.body as string;
      const headers = init.headers as Record<string, string>;
      // Verify that re-signing the sent body with the same timestamp produces the same signature
      const reverifySignature = signPayload(secret, body, Number(headers[TIMESTAMP_HEADER]));
      expect(reverifySignature).toBe(headers[SIGNATURE_HEADER]);
      return new Response(null, { status: 200 });
    });

    await deliverPending(db, ring, { resolve, fetch: fetchImpl as unknown as typeof fetch, now: () => 1_770_000_000_000 });
    expect(fetchImpl).toHaveBeenCalled();
  });

  it("skips an already-degraded subscription without making a request", async () => {
    // Mark the subscription as degraded
    await db.update(subscriptions).set({ deliveryStatus: "degraded" });

    const fetchImpl = vi.fn();
    await deliverPending(db, ring, { resolve, fetch: fetchImpl as unknown as typeof fetch, now: () => Date.now() });

    expect(fetchImpl).not.toHaveBeenCalled();
    const [row] = await db.select().from(subscriptions);
    expect(row?.deliveryStatus).toBe("degraded");
  });

  it("resets failed deliveries counter on successful delivery after failures", async () => {
    // First, fail a delivery
    let fetchImpl = vi.fn(async () => new Response(null, { status: 500 }));
    await deliverPending(db, ring, { resolve, fetch: fetchImpl as unknown as typeof fetch, now: () => Date.now() });
    let [row] = await db.select().from(subscriptions);
    expect(row?.failedDeliveries).toBe(1);

    // Now succeed
    fetchImpl = vi.fn(async () => new Response(null, { status: 200 }));
    await deliverPending(db, ring, { resolve, fetch: fetchImpl as unknown as typeof fetch, now: () => Date.now() });

    [row] = await db.select().from(subscriptions);
    expect(row?.failedDeliveries).toBe(0);
  });

  it("binds the timestamp into the signature to prevent replay attacks", async () => {
    const now = 1_770_000_000_000;
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      const body = init.body as string;

      // A signature produced at this timestamp should fail verification at a different timestamp
      expect(verifySignature({
        secret, body, signature: headers[SIGNATURE_HEADER]!,
        timestamp: now + 1, // Different timestamp
        now,
      })).toBe(false);

      return new Response(null, { status: 200 });
    });

    await deliverPending(db, ring, { resolve, fetch: fetchImpl as unknown as typeof fetch, now: () => now });
    expect(fetchImpl).toHaveBeenCalled();
  });

  it("sends nothing to a host that resolves to a private address, and counts it as a failure", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 200 }));
    await deliverPending(db, ring, {
      resolve: async () => ["10.0.0.5"], fetch: fetchImpl as unknown as typeof fetch, now: () => Date.now(),
    });

    expect(fetchImpl).not.toHaveBeenCalled();
    const [row] = await db.select().from(subscriptions);
    expect(row?.failedDeliveries).toBe(1);
    expect(row?.cursor).toBe(0);
  });

  it("sends nothing to a webhook URL that is not https", async () => {
    await db.update(subscriptions).set({ webhookUrl: "http://shopkeep.example.com/api/webhooks/sync" });
    const fetchImpl = vi.fn(async () => new Response(null, { status: 200 }));
    await deliverPending(db, ring, { resolve, fetch: fetchImpl as unknown as typeof fetch, now: () => Date.now() });

    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses redirects and sets a time limit on the request", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 200 }));
    await deliverPending(db, ring, { resolve, fetch: fetchImpl as unknown as typeof fetch, now: () => Date.now() });

    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.redirect).toBe("error");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });
});
