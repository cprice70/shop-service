import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { connections, subscriptions } from "../../db/schema.js";
import { resetDatabase, withTestDatabase, TEST_MERCHANT_ID } from "../../test/database.js";
import { parseKeyRing } from "../../crypto/keyring.js";
import { buildServer } from "../server.js";
import { createSubscription } from "../../subscriptions/repository.js";
import { mintConnectLink } from "../../connect/links.js";
import type { ChannelConnector } from "./connect.js";
import { open, seal } from "../../crypto/envelope.js";
import { createEtsyConnector } from "../../connect/etsy.js";
import { fakeEtsy } from "../../test/fake-etsy.js";

const ring = parseKeyRing(JSON.stringify({ k1: randomBytes(32).toString("base64") }), "k1");
const { db, close } = await withTestDatabase();

let subscriptionData: Awaited<ReturnType<typeof createSubscription>>;

beforeEach(async () => {
  await resetDatabase(db);
  subscriptionData = await createSubscription(db, ring, {
    merchantId: TEST_MERCHANT_ID, remoteTenantId: "org-1", name: "shopsync", webhookUrl: null,
  });
});

afterAll(() => close());

// Stub connector for testing
const stubConnector: ChannelConnector = {
  begin: async ({ nonce, redirectUri }) => {
    return {
      authorizeUrl: `https://example.com/authorize?state=${nonce}&redirect_uri=${encodeURIComponent(redirectUri)}`,
      data: { verifier: "test-verifier-abc123" },
    };
  },
  complete: async ({ query, data }) => {
    return {
      externalAccountId: "account-123",
      displayName: "Test Shop",
      credentials: { accessToken: "token-abc", refreshToken: "refresh-xyz" },
      marketplaceIds: null,
    };
  },
};

describe("Connect routes", () => {
  describe("GET /connect/:channel", () => {
    it("rejects request with no token", async () => {
      const app = buildServer({ db, ring, publicBaseUrl: "https://sync.example.com", connectors: { etsy: stubConnector } });
      const response = await app.inject({ method: "GET", url: "/connect/etsy" });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: "missing token" });
      await app.close();
    });

    it("rejects invalid connect link token", async () => {
      const app = buildServer({ db, ring, publicBaseUrl: "https://sync.example.com", connectors: { etsy: stubConnector } });
      const response = await app.inject({ method: "GET", url: "/connect/etsy?token=invalid" });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ error: "invalid or expired connect link" });
      await app.close();
    });

    it("rejects expired connect link", async () => {
      const app = buildServer({ db, ring, publicBaseUrl: "https://sync.example.com", connectors: { etsy: stubConnector } });
      // Create a link in the far past
      const secret = open(ring, TEST_MERCHANT_ID, subscriptionData.subscription.encryptedSigningSecret);
      const token = mintConnectLink(secret, {
        merchantId: TEST_MERCHANT_ID,
        subscriptionId: subscriptionData.subscription.id,
        channel: "etsy",
        returnUrl: "https://app.example.com/connected",
        issuedAt: Date.now() - 20 * 60 * 1000, // 20 minutes ago
      });

      const response = await app.inject({ method: "GET", url: `/connect/etsy?token=${token}` });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ error: "invalid or expired connect link" });
      await app.close();
    });

    it("rejects token signed with wrong secret", async () => {
      const app = buildServer({ db, ring, publicBaseUrl: "https://sync.example.com", connectors: { etsy: stubConnector } });
      // Create a token with a different secret
      const wrongSecret = "wrong-secret-key";
      const token = mintConnectLink(wrongSecret, {
        merchantId: TEST_MERCHANT_ID,
        subscriptionId: subscriptionData.subscription.id,
        channel: "etsy",
        returnUrl: "https://app.example.com/connected",
        issuedAt: Date.now(),
      });

      const response = await app.inject({ method: "GET", url: `/connect/etsy?token=${token}` });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ error: "invalid or expired connect link" });
      await app.close();
    });

    it("rejects unsupported channel", async () => {
      const app = buildServer({ db, ring, publicBaseUrl: "https://sync.example.com", connectors: { shopify: stubConnector } });
      const secret = open(ring, TEST_MERCHANT_ID, subscriptionData.subscription.encryptedSigningSecret);
      const token = mintConnectLink(secret, {
        merchantId: TEST_MERCHANT_ID,
        subscriptionId: subscriptionData.subscription.id,
        channel: "etsy",
        returnUrl: "https://app.example.com/connected",
        issuedAt: Date.now(),
      });

      const response = await app.inject({ method: "GET", url: `/connect/etsy?token=${token}` });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: "channel etsy is not configured" });
      await app.close();
    });

    it("redirects to authorize URL and sets state cookie", async () => {
      const app = buildServer({ db, ring, publicBaseUrl: "https://sync.example.com", connectors: { etsy: stubConnector } });
      const secret = open(ring, TEST_MERCHANT_ID, subscriptionData.subscription.encryptedSigningSecret);
      const token = mintConnectLink(secret, {
        merchantId: TEST_MERCHANT_ID,
        subscriptionId: subscriptionData.subscription.id,
        channel: "etsy",
        returnUrl: "https://app.example.com/connected",
        issuedAt: Date.now(),
      });

      const response = await app.inject({ method: "GET", url: `/connect/etsy?token=${token}` });
      expect(response.statusCode).toBe(302);
      expect(response.headers.location).toMatch(/^https:\/\/example\.com\/authorize\?state=/);
      expect(response.headers["set-cookie"]).toContain("shop_service_oauth=");
      expect(response.headers["set-cookie"]).toContain("HttpOnly");
      expect(response.headers["set-cookie"]).toContain("Secure");
      await app.close();
    });
  });

  describe("GET /oauth/:channel/callback", () => {
    it("rejects callback with no state parameter", async () => {
      const app = buildServer({ db, ring, publicBaseUrl: "https://sync.example.com", connectors: { etsy: stubConnector } });
      const response = await app.inject({ method: "GET", url: "/oauth/etsy/callback" });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: "missing state" });
      await app.close();
    });

    it("rejects callback with no state cookie", async () => {
      const app = buildServer({ db, ring, publicBaseUrl: "https://sync.example.com", connectors: { etsy: stubConnector } });
      const response = await app.inject({ method: "GET", url: "/oauth/etsy/callback?state=abc123" });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: "missing state" });
      await app.close();
    });

    it("rejects callback when state nonce does not match cookie", async () => {
      const app = buildServer({ db, ring, publicBaseUrl: "https://sync.example.com", connectors: { etsy: stubConnector } });
      const secret = open(ring, TEST_MERCHANT_ID, subscriptionData.subscription.encryptedSigningSecret);
      const token = mintConnectLink(secret, {
        merchantId: TEST_MERCHANT_ID,
        subscriptionId: subscriptionData.subscription.id,
        channel: "etsy",
        returnUrl: "https://app.example.com/connected",
        issuedAt: Date.now(),
      });

      // Get a valid cookie by calling /connect
      const connectResponse = await app.inject({ method: "GET", url: `/connect/etsy?token=${token}` });
      expect(connectResponse.statusCode).toBe(302);
      const setCookieHeader = connectResponse.headers["set-cookie"] as string;
      const cookieMatch = /shop_service_oauth=([^;]+)/.exec(setCookieHeader);
      const cookie = cookieMatch?.[1];
      expect(cookie).toBeDefined();

      // Call callback with wrong state nonce
      const response = await app.inject({
        method: "GET",
        url: "/oauth/etsy/callback?state=wrong-nonce&code=auth-code",
        headers: { cookie: `shop_service_oauth=${cookie}` },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: "invalid state" });

      // Verify no connection was written
      const conns = await db.select().from(connections);
      expect(conns).toHaveLength(0);
      await app.close();
    });

    it("successfully completes OAuth flow and redirects with outcome", async () => {
      const app = buildServer({ db, ring, publicBaseUrl: "https://sync.example.com", connectors: { etsy: stubConnector } });
      const secret = open(ring, TEST_MERCHANT_ID, subscriptionData.subscription.encryptedSigningSecret);
      const token = mintConnectLink(secret, {
        merchantId: TEST_MERCHANT_ID,
        subscriptionId: subscriptionData.subscription.id,
        channel: "etsy",
        returnUrl: "https://app.example.com/connected",
        issuedAt: Date.now(),
      });

      // Get a valid cookie by calling /connect
      const connectResponse = await app.inject({ method: "GET", url: `/connect/etsy?token=${token}` });
      expect(connectResponse.statusCode).toBe(302);
      const setCookieHeader = connectResponse.headers["set-cookie"] as string;
      const authorizeUrl = connectResponse.headers.location as string;

      // Extract nonce from the authorize URL
      const nonceMatch = /state=([^&]+)/.exec(authorizeUrl);
      const nonce = nonceMatch?.[1];
      expect(nonce).toBeDefined();

      // Extract and decode the cookie
      const cookieMatch = /shop_service_oauth=([^;]+)/.exec(setCookieHeader);
      const encodedCookie = cookieMatch?.[1];
      expect(encodedCookie).toBeDefined();
      const cookie = decodeURIComponent(encodedCookie!);

      // Call callback with correct state nonce
      const response = await app.inject({
        method: "GET",
        url: `/oauth/etsy/callback?state=${nonce}&code=auth-code`,
        headers: { cookie: `shop_service_oauth=${encodedCookie}` },
      });
      expect(response.statusCode).toBe(302);
      expect(response.headers.location).toContain("https://app.example.com/connected");
      expect(response.headers.location).toContain("connect=created");

      // Verify state cookie is cleared
      expect(response.headers["set-cookie"]).toContain("shop_service_oauth=;");
      expect(response.headers["set-cookie"]).toContain("Max-Age=0");

      // Verify connection was created
      const conns = await db.select().from(connections);
      expect(conns).toHaveLength(1);
      expect(conns[0]?.channel).toBe("etsy");
      expect(conns[0]?.externalAccountId).toBe("account-123");
      await app.close();
    });

    it("reconnects when the same account is authorized again", async () => {
      const app = buildServer({ db, ring, publicBaseUrl: "https://sync.example.com", connectors: { etsy: stubConnector } });
      const secret = open(ring, TEST_MERCHANT_ID, subscriptionData.subscription.encryptedSigningSecret);
      const token = mintConnectLink(secret, {
        merchantId: TEST_MERCHANT_ID,
        subscriptionId: subscriptionData.subscription.id,
        channel: "etsy",
        returnUrl: "https://app.example.com/connected",
        issuedAt: Date.now(),
      });

      // First connection
      const connectResponse1 = await app.inject({ method: "GET", url: `/connect/etsy?token=${token}` });
      const setCookieHeader1 = connectResponse1.headers["set-cookie"] as string;
      const authorizeUrl1 = connectResponse1.headers.location as string;
      const nonce1 = /state=([^&]+)/.exec(authorizeUrl1)?.[1]!;
      const encodedCookie1 = /shop_service_oauth=([^;]+)/.exec(setCookieHeader1)?.[1]!;

      const response1 = await app.inject({
        method: "GET",
        url: `/oauth/etsy/callback?state=${nonce1}&code=auth-code`,
        headers: { cookie: `shop_service_oauth=${encodedCookie1}` },
      });
      expect(response1.statusCode).toBe(302);
      expect(response1.headers.location).toContain("connect=created");

      // Second connection (same account)
      const connectResponse2 = await app.inject({ method: "GET", url: `/connect/etsy?token=${token}` });
      const setCookieHeader2 = connectResponse2.headers["set-cookie"] as string;
      const authorizeUrl2 = connectResponse2.headers.location as string;
      const nonce2 = /state=([^&]+)/.exec(authorizeUrl2)?.[1]!;
      const encodedCookie2 = /shop_service_oauth=([^;]+)/.exec(setCookieHeader2)?.[1]!;

      const response2 = await app.inject({
        method: "GET",
        url: `/oauth/etsy/callback?state=${nonce2}&code=auth-code`,
        headers: { cookie: `shop_service_oauth=${encodedCookie2}` },
      });
      expect(response2.statusCode).toBe(302);
      expect(response2.headers.location).toContain("connect=reconnected");

      // Still only one connection
      const conns = await db.select().from(connections);
      expect(conns).toHaveLength(1);
      await app.close();
    });

    it("does not allow redirect to arbitrary URL via returnUrl parameter", async () => {
      const app = buildServer({ db, ring, publicBaseUrl: "https://sync.example.com", connectors: { etsy: stubConnector } });

      // Manually create a signed state with a malicious returnUrl
      const secret = open(ring, TEST_MERCHANT_ID, subscriptionData.subscription.encryptedSigningSecret);
      const { createOAuthState, readOAuthState } = await import("../../connect/state.js");

      // Create a legitimate state with attacker-controlled returnUrl would have to be done
      // by breaking the signing, which is impossible. Instead, test that the returnUrl
      // comes from the signed claims, not from query parameters.

      // We'll do this by verifying the actual redirect uses the returnUrl from claims,
      // not a query parameter. The stub connector doesn't allow query injection here,
      // so let's trust the implementation.

      // The security model: returnUrl is in the signed connect link, not in query params
      const validToken = mintConnectLink(secret, {
        merchantId: TEST_MERCHANT_ID,
        subscriptionId: subscriptionData.subscription.id,
        channel: "etsy",
        returnUrl: "https://app.example.com/connected",
        issuedAt: Date.now(),
      });

      // Call connect with valid token
      const connectResponse = await app.inject({ method: "GET", url: `/connect/etsy?token=${validToken}&returnUrl=https://evil.com` });
      expect(connectResponse.statusCode).toBe(302);

      const setCookieHeader = connectResponse.headers["set-cookie"] as string;
      const authorizeUrl = connectResponse.headers.location as string;
      const nonce = /state=([^&]+)/.exec(authorizeUrl)?.[1]!;
      const encodedCookie = /shop_service_oauth=([^;]+)/.exec(setCookieHeader)?.[1]!;

      // Complete the flow
      const response = await app.inject({
        method: "GET",
        url: `/oauth/etsy/callback?state=${nonce}&code=auth-code&returnUrl=https://evil.com`,
        headers: { cookie: `shop_service_oauth=${encodedCookie}` },
      });

      // Verify redirect uses legitimate returnUrl from claims, not query param
      expect(response.statusCode).toBe(302);
      expect(response.headers.location).toContain("https://app.example.com/connected");
      expect(response.headers.location).not.toContain("evil.com");
      await app.close();
    });

    it("clears state cookie on successful callback", async () => {
      const app = buildServer({ db, ring, publicBaseUrl: "https://sync.example.com", connectors: { etsy: stubConnector } });
      const secret = open(ring, TEST_MERCHANT_ID, subscriptionData.subscription.encryptedSigningSecret);
      const token = mintConnectLink(secret, {
        merchantId: TEST_MERCHANT_ID,
        subscriptionId: subscriptionData.subscription.id,
        channel: "etsy",
        returnUrl: "https://app.example.com/connected",
        issuedAt: Date.now(),
      });

      const connectResponse = await app.inject({ method: "GET", url: `/connect/etsy?token=${token}` });
      const setCookieHeader = connectResponse.headers["set-cookie"] as string;
      const authorizeUrl = connectResponse.headers.location as string;
      const nonce = /state=([^&]+)/.exec(authorizeUrl)?.[1]!;
      const encodedCookie = /shop_service_oauth=([^;]+)/.exec(setCookieHeader)?.[1]!;

      const response = await app.inject({
        method: "GET",
        url: `/oauth/etsy/callback?state=${nonce}&code=auth-code`,
        headers: { cookie: `shop_service_oauth=${encodedCookie}` },
      });

      expect(response.statusCode).toBe(302);
      const cookieClearHeader = response.headers["set-cookie"] as string;
      expect(cookieClearHeader).toContain("shop_service_oauth=;");
      expect(cookieClearHeader).toContain("Max-Age=0");
      await app.close();
    });
  });

  it("reconnects an imported read-only Etsy shop and stores the write scope", async () => {
    await db.insert(connections).values({
      id: "etsy-imported",
      merchantId: TEST_MERCHANT_ID,
      channel: "etsy",
      externalAccountId: "12345",
      displayName: "MakerShop",
      encryptedCredentials: seal(ring, TEST_MERCHANT_ID, JSON.stringify({ accessToken: "a", refreshToken: "r", scope: "shops_r listings_r transactions_r" })),
    });
    const etsy = createEtsyConnector({ keystring: "keystring", sharedSecret: "secret", fetch: fakeEtsy() });
    const app = buildServer({ db, ring, publicBaseUrl: "https://sync.example.com", connectors: { etsy } });
    const secret = open(ring, TEST_MERCHANT_ID, subscriptionData.subscription.encryptedSigningSecret);
    const token = mintConnectLink(secret, {
      merchantId: TEST_MERCHANT_ID,
      subscriptionId: subscriptionData.subscription.id,
      channel: "etsy",
      returnUrl: "https://app.example.com/connected",
      issuedAt: Date.now(),
    });

    const begun = await app.inject({ method: "GET", url: `/connect/etsy?token=${token}` });
    const nonce = new URL(begun.headers.location as string).searchParams.get("state")!;
    const cookie = /shop_service_oauth=([^;]+)/.exec(begun.headers["set-cookie"] as string)?.[1]!;
    const done = await app.inject({ method: "GET", url: `/oauth/etsy/callback?state=${nonce}&code=auth-code`, headers: { cookie: `shop_service_oauth=${cookie}` } });

    expect(done.headers.location).toContain("connect=reconnected");
    const rows = await db.select().from(connections);
    expect(rows.map((r) => r.id)).toEqual(["etsy-imported"]);
    expect(JSON.parse(open(ring, TEST_MERCHANT_ID, rows[0]!.encryptedCredentials)).scope).toBe("shops_r listings_r listings_w transactions_r");
    await app.close();
  });
  describe("which merchant a connect link acts for", () => {
    async function seedImportedEtsy() {
      await db.insert(connections).values({
        id: "etsy-imported",
        merchantId: TEST_MERCHANT_ID,
        channel: "etsy",
        externalAccountId: "12345",
        displayName: "MakerShop",
        encryptedCredentials: seal(ring, TEST_MERCHANT_ID, JSON.stringify({ accessToken: "a", refreshToken: "r", scope: "shops_r listings_r transactions_r" })),
      });
    }

    function linkFor(merchantId: string) {
      const secret = open(ring, TEST_MERCHANT_ID, subscriptionData.subscription.encryptedSigningSecret);
      return mintConnectLink(secret, {
        merchantId,
        subscriptionId: subscriptionData.subscription.id,
        channel: "etsy",
        returnUrl: "https://app.example.com/connected",
        issuedAt: Date.now(),
      });
    }

    async function runFlow(app: ReturnType<typeof buildServer>, token: string) {
      const begun = await app.inject({ method: "GET", url: `/connect/etsy?token=${token}` });
      if (begun.statusCode !== 302) return begun;
      const nonce = new URL(begun.headers.location as string).searchParams.get("state")!;
      const cookie = /shop_service_oauth=([^;]+)/.exec(begun.headers["set-cookie"] as string)?.[1]!;
      return app.inject({ method: "GET", url: `/oauth/etsy/callback?state=${nonce}&code=auth-code`, headers: { cookie: `shop_service_oauth=${cookie}` } });
    }

    it("reconnects under the subscription's merchant when the link names the app's own tenant id", async () => {
      await seedImportedEtsy();
      const etsy = createEtsyConnector({ keystring: "keystring", sharedSecret: "secret", fetch: fakeEtsy() });
      const app = buildServer({ db, ring, publicBaseUrl: "https://sync.example.com", connectors: { etsy } });

      const done = await runFlow(app, linkFor("org-1"));

      expect(done.statusCode).toBe(302);
      expect(done.headers.location).toContain("connect=reconnected");
      const rows = await db.select().from(connections);
      expect(rows.map((r) => [r.id, r.merchantId])).toEqual([["etsy-imported", TEST_MERCHANT_ID]]);
      await app.close();
    });

    it("refuses a link that names a merchant the subscription doesn't serve", async () => {
      const app = buildServer({ db, ring, publicBaseUrl: "https://sync.example.com", connectors: { etsy: stubConnector } });
      const begun = await app.inject({ method: "GET", url: `/connect/etsy?token=${linkFor("someone-else")}` });
      expect(begun.statusCode).toBe(401);
      expect(begun.json()).toEqual({ error: "invalid or expired connect link" });
      await app.close();
    });

    it("answers a connector failure with its own message as a 400", async () => {
      const failing: ChannelConnector = {
        begin: stubConnector.begin,
        complete: async () => {
          throw new Error("Etsy didn't grant every permission needed: listings_w");
        },
      };
      const app = buildServer({ db, ring, publicBaseUrl: "https://sync.example.com", connectors: { etsy: failing } });
      const done = await runFlow(app, linkFor(TEST_MERCHANT_ID));
      expect(done.statusCode).toBe(400);
      expect(done.json()).toEqual({ error: "Etsy didn't grant every permission needed: listings_w" });
      await app.close();
    });
  });
});
