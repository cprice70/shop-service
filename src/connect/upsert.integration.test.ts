import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { connections, events, merchants } from "../db/schema.js";
import { resetDatabase, withTestDatabase, TEST_MERCHANT_ID } from "../test/database.js";
import { parseKeyRing } from "../crypto/keyring.js";
import { open } from "../crypto/envelope.js";
import { upsertConnection } from "./upsert.js";

const ring = parseKeyRing(JSON.stringify({ k1: randomBytes(32).toString("base64") }), "k1");
const { db, close } = await withTestDatabase();
afterAll(() => close());
beforeEach(() => resetDatabase(db));

const input = {
  merchantId: TEST_MERCHANT_ID,
  channel: "etsy" as const,
  externalAccountId: "shop-1",
  displayName: "Shop One",
  credentials: { accessToken: "a", refreshToken: "r" },
  marketplaceIds: null,
};

describe("upsertConnection", () => {
  it("creates a connection with sealed credentials", async () => {
    const result = await upsertConnection(db, ring, input);
    expect(result.outcome).toBe("created");
    const [row] = await db.select().from(connections);
    expect(JSON.parse(open(ring, TEST_MERCHANT_ID, row!.encryptedCredentials))).toEqual(input.credentials);
    expect(row!.encryptedCredentials).not.toContain("refreshToken");
  });

  it("replaces credentials when the same account reconnects", async () => {
    await upsertConnection(db, ring, input);
    const result = await upsertConnection(db, ring, {
      ...input, credentials: { accessToken: "a2", refreshToken: "r2" },
    });
    expect(result.outcome).toBe("reconnected");
    expect(await db.select().from(connections)).toHaveLength(1);
  });

  it("clears an error status on reconnect and publishes a status event", async () => {
    await upsertConnection(db, ring, input);
    await db.update(connections).set({ status: "error", lastError: "revoked" });
    await upsertConnection(db, ring, input);
    const [row] = await db.select().from(connections);
    expect(row?.status).toBe("active");
    expect(row?.lastError).toBeNull();
    const statusEvents = (await db.select().from(events)).filter((event) => event.type === "connection.status_changed");
    expect(statusEvents.length).toBeGreaterThanOrEqual(1);
  });

  it("refuses a different account on a channel that is already connected", async () => {
    await upsertConnection(db, ring, input);
    const result = await upsertConnection(db, ring, { ...input, externalAccountId: "shop-2" });
    expect(result.outcome).toBe("other_account");
    expect(await db.select().from(connections)).toHaveLength(1);
  });

  it("refuses an account another merchant already holds, and leaves that connection alone", async () => {
    await upsertConnection(db, ring, input);
    await db.insert(merchants).values({ id: "merchant-two", name: "Second Merchant" });

    const result = await upsertConnection(db, ring, {
      ...input, merchantId: "merchant-two", credentials: { accessToken: "theirs", refreshToken: "theirs" },
    });

    expect(result).toEqual({ outcome: "other_account", connectionId: null });
    const rows = await db.select().from(connections);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.merchantId).toBe(TEST_MERCHANT_ID);
    expect(open(ring, TEST_MERCHANT_ID, rows[0]!.encryptedCredentials)).toContain('"accessToken":"a"');
  });
});
