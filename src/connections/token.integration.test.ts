import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { connections } from "../db/schema.js";
import { resetDatabase, withTestDatabase, TEST_MERCHANT_ID } from "../test/database.js";
import { parseKeyRing } from "../crypto/keyring.js";
import { seal, open } from "../crypto/envelope.js";
import { getLockedAccessToken, RevokedGrantError, type TokenStrategy } from "./token.js";

const ring = parseKeyRing(JSON.stringify({ k1: randomBytes(32).toString("base64") }), "k1");
const { db, close } = await withTestDatabase();
afterAll(() => close());

type Tokens = { accessToken: string; refreshToken: string; expiresAt: string };

async function seedConnection(tokens: Tokens) {
  await db.insert(connections).values({
    id: "c1",
    merchantId: TEST_MERCHANT_ID,
    channel: "etsy",
    externalAccountId: "shop-1",
    displayName: "Shop One",
    encryptedCredentials: seal(ring, TEST_MERCHANT_ID, JSON.stringify(tokens)),
  });
}

const fresh: Tokens = { accessToken: "a-1", refreshToken: "r-1", expiresAt: "2999-01-01T00:00:00.000Z" };
const stale: Tokens = { accessToken: "a-1", refreshToken: "r-1", expiresAt: "2000-01-01T00:00:00.000Z" };

function strategy(refresh: (t: Tokens) => Promise<Tokens>): TokenStrategy<Tokens> {
  return {
    parse: (raw) => JSON.parse(raw) as Tokens,
    accessToken: (t) => t.accessToken,
    needsRefresh: (t) => new Date(t.expiresAt).getTime() < Date.now(),
    refresh,
    isRevoked: (error) => error instanceof Error && error.message === "invalid_grant",
  };
}

beforeEach(() => resetDatabase(db));

describe("getLockedAccessToken", () => {
  it("returns the stored token without refreshing when it is still valid", async () => {
    await seedConnection(fresh);
    const refresh = vi.fn();
    const token = await getLockedAccessToken(db, ring, TEST_MERCHANT_ID, "c1", strategy(refresh as never));
    expect(token).toBe("a-1");
    expect(refresh).not.toHaveBeenCalled();
  });

  it("persists the whole rotated token set, not just the access token", async () => {
    await seedConnection(stale);
    const token = await getLockedAccessToken(db, ring, TEST_MERCHANT_ID, "c1",
      strategy(async () => ({ accessToken: "a-2", refreshToken: "r-2", expiresAt: "2999-01-01T00:00:00.000Z" })));
    expect(token).toBe("a-2");
    const [row] = await db.select().from(connections);
    const stored = JSON.parse(open(ring, TEST_MERCHANT_ID, row!.encryptedCredentials)) as Tokens;
    expect(stored).toMatchObject({ accessToken: "a-2", refreshToken: "r-2" });
  });

  it("refreshes once when two callers arrive together", async () => {
    await seedConnection(stale);
    let calls = 0;
    const strat = strategy(async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 100));
      return { accessToken: `a-${calls + 1}`, refreshToken: `r-${calls + 1}`, expiresAt: "2999-01-01T00:00:00.000Z" };
    });
    const [first, second] = await Promise.all([
      getLockedAccessToken(db, ring, TEST_MERCHANT_ID, "c1", strat),
      getLockedAccessToken(db, ring, TEST_MERCHANT_ID, "c1", strat),
    ]);
    expect(calls).toBe(1);
    expect(first).toBe(second);
  });

  it("marks the connection as errored when the grant is revoked", async () => {
    await seedConnection(stale);
    const strat = strategy(async () => { throw new Error("invalid_grant"); });
    await expect(getLockedAccessToken(db, ring, TEST_MERCHANT_ID, "c1", strat)).rejects.toThrow(RevokedGrantError);
    const [row] = await db.select().from(connections);
    expect(row?.status).toBe("error");
  });
});
