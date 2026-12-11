import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { connections } from "../db/schema.js";
import { resetDatabase, withTestDatabase, TEST_MERCHANT_ID } from "../test/database.js";
import { parseKeyRing } from "../crypto/keyring.js";
import { open, seal } from "../crypto/envelope.js";
import { RevokedGrantError } from "./token.js";
import { lendAccessToken, MissingScopeError } from "./lend.js";

const ring = parseKeyRing(JSON.stringify({ k1: randomBytes(32).toString("base64") }), "k1");
const { db, close } = await withTestDatabase();
afterAll(() => close());
beforeEach(() => resetDatabase(db));

const NOW = new Date("2026-11-20T10:00:00.000Z");
const SECRETS = { amazonRefresh: "Atzr|refresh-secret", amazonClientSecret: "amzn-client-secret", walmartSecret: "wm-client-secret", etsyRefresh: "etsy-refresh-secret" };

type Handler = (body: string) => Response;
function fakeFetch(routes: Record<string, Handler>): typeof fetch & { hits: string[] } {
  const hits: string[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    hits.push(url);
    const route = Object.keys(routes).find((prefix) => url.startsWith(prefix));
    if (!route) throw new Error(`unexpected ${url}`);
    return routes[route]!(String(init?.body ?? ""));
  }) as typeof fetch & { hits: string[] };
  fn.hits = hits;
  return fn;
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function seed(channel: "amazon" | "etsy" | "walmart", credentials: unknown, externalAccountId = `${channel}-acct`) {
  const [row] = await db
    .insert(connections)
    .values({
      id: `${channel}-1`,
      merchantId: TEST_MERCHANT_ID,
      channel,
      externalAccountId,
      displayName: channel,
      marketplaceIds: channel === "amazon" ? ["ATVPDKIKX0DER"] : null,
      encryptedCredentials: seal(ring, TEST_MERCHANT_ID, JSON.stringify(credentials)),
    })
    .returning();
  return row!;
}

const allValues = (value: unknown): string[] => (typeof value === "object" && value !== null ? Object.values(value).flatMap(allValues) : [String(value)]);

describe("lendAccessToken", () => {
  it("lends Amazon a minted LWA token and never the refresh token or client secret", async () => {
    const connection = await seed("amazon", { refreshToken: SECRETS.amazonRefresh, sellerId: "A2SELLER" }, "A2SELLER");
    const fetch = fakeFetch({ "https://api.amazon.com/auth/o2/token": () => json(200, { access_token: "Atza|minted", expires_in: 3600 }) });

    const lent = await lendAccessToken({ db, ring, amazon: { clientId: "amzn-client", clientSecret: SECRETS.amazonClientSecret }, fetch, now: () => NOW }, connection);

    expect(lent).toEqual({
      accessToken: "Atza|minted",
      expiresAt: "2026-11-20T10:55:00.000Z",
      extras: { seller_id: "A2SELLER", marketplace_id: "ATVPDKIKX0DER" },
    });
    for (const secret of Object.values(SECRETS)) expect(allValues(lent)).not.toContain(secret);
  });

  it("lends Walmart a minted token and never the client secret", async () => {
    const connection = await seed("walmart", { clientId: "wm-client", clientSecret: SECRETS.walmartSecret, environment: "production" });
    const fetch = fakeFetch({ "https://marketplace.walmartapis.com/v3/token": () => json(200, { access_token: "wm-minted", expires_in: 900 }) });

    const lent = await lendAccessToken({ db, ring, fetch, now: () => NOW }, connection);

    expect(lent).toEqual({ accessToken: "wm-minted", expiresAt: "2026-11-20T10:14:00.000Z", extras: { environment: "production" } });
    expect(allValues(lent)).not.toContain(SECRETS.walmartSecret);
  });

  const etsyTokens = (overrides: Record<string, unknown> = {}) => ({
    accessToken: "etsy-access",
    accessTokenExpiresAt: "2999-01-01T00:00:00.000Z",
    refreshToken: SECRETS.etsyRefresh,
    refreshTokenExpiresAt: "2999-01-01T00:00:00.000Z",
    scope: "shops_r listings_r listings_w transactions_r",
    ...overrides,
  });

  it("lends Etsy its access token with the shop id", async () => {
    const connection = await seed("etsy", etsyTokens(), "12345");
    const lent = await lendAccessToken({ db, ring, etsy: { clientId: "keystring" }, now: () => NOW }, connection);
    expect(lent).toEqual({ accessToken: "etsy-access", expiresAt: "2999-01-01T00:00:00.000Z", extras: { shop_id: "12345" } });
    expect(allValues(lent)).not.toContain(SECRETS.etsyRefresh);
  });

  it("refreshes a stale Etsy token under the row lock and keeps its scope", async () => {
    const connection = await seed("etsy", etsyTokens({ accessTokenExpiresAt: "2000-01-01T00:00:00.000Z" }), "12345");
    const fetch = fakeFetch({ "https://api.etsy.com/v3/public/oauth/token": () => json(200, { access_token: "etsy-new", refresh_token: "etsy-refresh-2", expires_in: 3600 }) });

    const lent = await lendAccessToken({ db, ring, etsy: { clientId: "keystring" }, fetch, now: () => NOW }, connection);

    expect(lent.accessToken).toBe("etsy-new");
    const [row] = await db.select().from(connections).where(eq(connections.id, connection.id));
    const stored = JSON.parse(open(ring, TEST_MERCHANT_ID, row!.encryptedCredentials)) as { refreshToken: string; scope: string };
    expect(stored.refreshToken).toBe("etsy-refresh-2");
    expect(stored.scope).toBe("shops_r listings_r listings_w transactions_r");
  });

  it("refuses Etsy without listings_w, including a token with no recorded scope", async () => {
    const readOnly = await seed("etsy", etsyTokens({ scope: "shops_r listings_r transactions_r" }), "12345");
    await expect(lendAccessToken({ db, ring, etsy: { clientId: "keystring" } }, readOnly)).rejects.toBeInstanceOf(MissingScopeError);

    await resetDatabase(db);
    const { scope: _scope, ...noScope } = etsyTokens();
    const unknown = await seed("etsy", noScope, "12345");
    await expect(lendAccessToken({ db, ring, etsy: { clientId: "keystring" } }, unknown)).rejects.toBeInstanceOf(MissingScopeError);
  });

  it("marks a revoked Etsy grant", async () => {
    const connection = await seed("etsy", etsyTokens({ accessTokenExpiresAt: "2000-01-01T00:00:00.000Z" }), "12345");
    const fetch = fakeFetch({ "https://api.etsy.com/v3/public/oauth/token": () => json(400, { error: "invalid_grant", error_description: "revoked" }) });

    await expect(lendAccessToken({ db, ring, etsy: { clientId: "keystring" }, fetch }, connection)).rejects.toBeInstanceOf(RevokedGrantError);
    const [row] = await db.select().from(connections).where(eq(connections.id, connection.id));
    expect(row!.status).toBe("error");
  });
});
