import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { connections } from "../src/db/schema.js";
import { resetDatabase, withTestDatabase, TEST_MERCHANT_ID } from "../src/test/database.js";
import { parseKeyRing } from "../src/crypto/keyring.js";
import { open } from "../src/crypto/envelope.js";
import { connectWalmart } from "./connect-walmart.js";

const ring = parseKeyRing(JSON.stringify({ k1: randomBytes(32).toString("base64") }), "k1");
const { db, close } = await withTestDatabase();
afterAll(() => close());
beforeEach(() => resetDatabase(db));

const credentials = { clientId: "client-1", clientSecret: "secret-1", environment: "production" as const };
const input = { merchantId: TEST_MERCHANT_ID, partnerId: "10001234", credentials };

describe("connectWalmart", () => {
  it("verifies, then stores a walmart connection keyed by the Partner ID with sealed credentials", async () => {
    const verify = vi.fn(async () => undefined);

    const result = await connectWalmart(db, ring, input, verify);

    expect(result.outcome).toBe("created");
    expect(verify).toHaveBeenCalledWith(credentials);
    const [row] = await db.select().from(connections);
    expect(row).toMatchObject({ channel: "walmart", externalAccountId: "10001234", displayName: "Walmart", marketplaceIds: ["US"], status: "active" });
    expect(row!.encryptedCredentials).not.toContain("secret-1");
    expect(JSON.parse(open(ring, TEST_MERCHANT_ID, row!.encryptedCredentials))).toEqual(credentials);
  });

  it("stores nothing when Walmart rejects the credentials", async () => {
    const verify = vi.fn(async () => {
      throw new Error("Walmart rejected the client credentials.");
    });

    await expect(connectWalmart(db, ring, input, verify)).rejects.toThrow(/rejected/);
    expect(await db.select().from(connections)).toHaveLength(0);
  });

  it("updates the same connection after an API key reset", async () => {
    const verify = vi.fn(async () => undefined);
    await connectWalmart(db, ring, input, verify);

    const result = await connectWalmart(db, ring, { ...input, credentials: { ...credentials, clientId: "client-2", clientSecret: "secret-2" } }, verify);

    expect(result.outcome).toBe("reconnected");
    const rows = await db.select().from(connections);
    expect(rows).toHaveLength(1);
    expect(JSON.parse(open(ring, TEST_MERCHANT_ID, rows[0]!.encryptedCredentials)).clientId).toBe("client-2");
  });

  it("refuses a second Walmart account", async () => {
    const verify = vi.fn(async () => undefined);
    await connectWalmart(db, ring, input, verify);

    await expect(connectWalmart(db, ring, { ...input, partnerId: "99999999" }, verify)).rejects.toThrow(/already has a Walmart connection/);
  });
});
