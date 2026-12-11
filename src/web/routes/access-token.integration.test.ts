import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { connections, merchants } from "../../db/schema.js";
import { resetDatabase, withTestDatabase, TEST_MERCHANT_ID } from "../../test/database.js";
import { parseKeyRing } from "../../crypto/keyring.js";
import { seal } from "../../crypto/envelope.js";
import { createSubscription } from "../../subscriptions/repository.js";
import { MissingScopeError, type ConnectionRow, type LentToken } from "../../connections/lend.js";
import { RevokedGrantError } from "../../connections/token.js";
import { buildServer } from "../server.js";

const ring = parseKeyRing(JSON.stringify({ k1: randomBytes(32).toString("base64") }), "k1");
const { db, close } = await withTestDatabase();

let lend: (connection: ConnectionRow) => Promise<LentToken> = async () => ({ accessToken: "lent-token", expiresAt: "2026-11-20T11:00:00.000Z", extras: {} });
const logged: unknown[] = [];
const warned: unknown[] = [];
const app = buildServer({
  db,
  ring,
  publicBaseUrl: "https://sync.example.com",
  lendToken: (connection) => lend(connection),
  log: { info: (fields: unknown) => logged.push(fields), warn: (fields: unknown) => warned.push(fields) },
});
afterAll(async () => {
  await app.close();
  await close();
});

let writerToken = "";
let otherToken = "";
let writerId = "";

const etsyScope = (scope: string) => seal(ring, TEST_MERCHANT_ID, JSON.stringify({ accessToken: "a", refreshToken: "r", accessTokenExpiresAt: "2999-01-01T00:00:00Z", scope }));

beforeEach(async () => {
  await resetDatabase(db);
  lend = async () => ({ accessToken: "lent-token", expiresAt: "2026-11-20T11:00:00.000Z", extras: { seller_id: "A2SELLER" } });
  logged.length = 0;
  warned.length = 0;
  const writer = await createSubscription(db, ring, { merchantId: TEST_MERCHANT_ID, remoteTenantId: "org-1", name: "shopsync", webhookUrl: null });
  const other = await createSubscription(db, ring, { merchantId: TEST_MERCHANT_ID, remoteTenantId: "org-2", name: "reader", webhookUrl: null });
  writerToken = writer.pullToken;
  otherToken = other.pullToken;
  writerId = writer.subscription.id;

  await db.insert(merchants).values({ id: "merchant-other", name: "Other" });
  await db.insert(connections).values([
    { id: "amz", merchantId: TEST_MERCHANT_ID, channel: "amazon", externalAccountId: "A2SELLER", displayName: "Amazon", encryptedCredentials: "x", writerSubscriptionId: writerId },
    { id: "etsy-w", merchantId: TEST_MERCHANT_ID, channel: "etsy", externalAccountId: "111", displayName: "Etsy", encryptedCredentials: etsyScope("shops_r listings_r listings_w transactions_r"), writerSubscriptionId: writerId },
    { id: "wm", merchantId: TEST_MERCHANT_ID, channel: "walmart", externalAccountId: "WM1", displayName: "Walmart", encryptedCredentials: "x", writerSubscriptionId: writerId, status: "error" },
    { id: "shop", merchantId: TEST_MERCHANT_ID, channel: "shopify", externalAccountId: "s.myshopify.com", displayName: "Shop", encryptedCredentials: "x", writerSubscriptionId: writerId },
    { id: "foreign", merchantId: "merchant-other", channel: "amazon", externalAccountId: "A2FOREIGN", displayName: "Foreign", encryptedCredentials: "x" },
  ]);
});

const ask = (token: string | null, channel: string, account: string) =>
  app.inject({
    method: "POST",
    url: "/v1/connections/access-token",
    headers: token ? { authorization: `Bearer ${token}` } : {},
    payload: { channel, external_account_id: account },
  });

describe("POST /v1/connections/access-token", () => {
  it("lends the writer a token with exactly access_token, expires_at and extras", async () => {
    for (const [channel, account] of [["amazon", "A2SELLER"], ["etsy", "111"]] as const) {
      const response = await ask(writerToken, channel, account);
      expect(response.statusCode).toBe(200);
      expect(Object.keys(response.json()).sort()).toEqual(["access_token", "expires_at", "extras"]);
    }
    expect((await ask(writerToken, "amazon", "A2SELLER")).json()).toEqual({
      access_token: "lent-token",
      expires_at: "2026-11-20T11:00:00.000Z",
      extras: { seller_id: "A2SELLER" },
    });
  });

  it("logs who borrowed what, never the token", async () => {
    await ask(writerToken, "amazon", "A2SELLER");
    expect(logged).toEqual([{ connectionId: "amz", subscriptionId: writerId, expiresAt: "2026-11-20T11:00:00.000Z" }]);
    expect(JSON.stringify(logged)).not.toContain("lent-token");
  });

  it("refuses without a valid bearer", async () => {
    expect((await ask(null, "amazon", "A2SELLER")).statusCode).toBe(401);
    expect((await ask("nope", "amazon", "A2SELLER")).statusCode).toBe(401);
  });

  it("refuses a non-writer, another merchant's account, an inactive or unknown connection, and Shopify", async () => {
    const forbidden = { error: "forbidden" };
    expect((await ask(otherToken, "amazon", "A2SELLER")).json()).toEqual(forbidden);
    expect((await ask(writerToken, "amazon", "A2FOREIGN")).statusCode).toBe(403);
    expect((await ask(writerToken, "walmart", "WM1")).statusCode).toBe(403);
    expect((await ask(writerToken, "amazon", "NOPE")).statusCode).toBe(403);
    expect((await ask(writerToken, "shopify", "s.myshopify.com")).statusCode).toBe(403);
  });

  it("answers 409 for a missing scope or a revoked grant, and 502 otherwise", async () => {
    lend = async () => {
      throw new MissingScopeError("listings_w");
    };
    expect((await ask(writerToken, "etsy", "111")).json()).toEqual({ error: "missing_scope" });
    lend = async (connection) => {
      throw new RevokedGrantError(connection.id);
    };
    const revoked = await ask(writerToken, "etsy", "111");
    expect(revoked.statusCode).toBe(409);
    expect(revoked.json()).toEqual({ error: "grant_revoked" });
    lend = async () => {
      throw new Error("Amazon is down with secret-ish details");
    };
    const down = await ask(writerToken, "amazon", "A2SELLER");
    expect(down.statusCode).toBe(502);
    expect(down.json()).toEqual({ error: "marketplace_unavailable" });
    expect(warned).toEqual([{ connectionId: "amz", error: "Error", reason: "Amazon is down with secret-ish details" }]);
  });
});

describe("GET /v1/connections can_write", () => {
  it("is true only for active connections this subscription writes to, and needs listings_w on Etsy", async () => {
    await db.insert(connections).values({
      id: "etsy-r",
      merchantId: TEST_MERCHANT_ID,
      channel: "etsy",
      externalAccountId: "222",
      displayName: "Etsy RO",
      encryptedCredentials: etsyScope("shops_r listings_r transactions_r"),
      writerSubscriptionId: writerId,
    });
    const rows = (await app.inject({ method: "GET", url: "/v1/connections", headers: { authorization: `Bearer ${writerToken}` } })).json() as {
      connections: { id: string; external_account_id: string; can_write: boolean }[];
    };
    const canWrite = Object.fromEntries(rows.connections.map((c) => [c.id, c.can_write]));
    expect(canWrite).toEqual({ amz: true, "etsy-w": true, "etsy-r": false, wm: false, shop: false });
    expect(rows.connections.find((c) => c.id === "amz")!.external_account_id).toBe("A2SELLER");

    const other = (await app.inject({ method: "GET", url: "/v1/connections", headers: { authorization: `Bearer ${otherToken}` } })).json() as {
      connections: { can_write: boolean }[];
    };
    expect(other.connections.every((c) => c.can_write === false)).toBe(true);
  });
});
