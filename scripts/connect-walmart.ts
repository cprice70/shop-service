import {
  createWalmartClient, createWalmartTokenProvider, verifyWalmartConnection, type WalmartCredentials,
} from "@cprice70/channel-connectors/walmart";
import type { Database } from "../src/db/client.js";
import type { KeyRing } from "../src/crypto/keyring.js";
import { upsertConnection, type UpsertOutcome } from "../src/connect/upsert.js";

export type ConnectWalmartInput = {
  merchantId: string;
  /** Seller Center Partner ID. It survives API key resets, unlike the client ID. */
  partnerId: string;
  credentials: WalmartCredentials;
};

async function verifyWithWalmart(credentials: WalmartCredentials): Promise<void> {
  const tokens = createWalmartTokenProvider(credentials);
  await verifyWalmartConnection(createWalmartClient({ tokens, environment: credentials.environment }));
}

/**
 * Connects the merchant's own Walmart seller account. Verifies the credentials
 * against Walmart before storing anything, then stores them sealed under the
 * Partner ID, so re-running after a key reset updates the same connection.
 */
export async function connectWalmart(
  db: Database,
  ring: KeyRing,
  input: ConnectWalmartInput,
  verify: (credentials: WalmartCredentials) => Promise<void> = verifyWithWalmart,
): Promise<{ outcome: UpsertOutcome; connectionId: string }> {
  await verify(input.credentials);

  const result = await upsertConnection(db, ring, {
    merchantId: input.merchantId,
    channel: "walmart",
    externalAccountId: input.partnerId,
    displayName: input.credentials.environment === "sandbox" ? "Walmart (sandbox)" : "Walmart",
    credentials: input.credentials,
    marketplaceIds: ["US"],
  });

  if (result.outcome === "other_account" || result.connectionId === null) {
    throw new Error("This merchant already has a Walmart connection for a different Partner ID. Disconnect it first.");
  }
  return { outcome: result.outcome, connectionId: result.connectionId };
}

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) {
    console.error(`Error: --${name} requires a value.`);
    process.exit(1);
  }
  return value;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8").trim();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const merchantId = process.env.MERCHANT_ID;
  const shopServiceKeys = process.env.SHOP_SERVICE_KEYS;
  const activeKeyId = process.env.SHOP_SERVICE_ACTIVE_KEY;
  const databaseUrl = process.env.DATABASE_URL;

  if (!merchantId || !shopServiceKeys || !activeKeyId || !databaseUrl) {
    console.error("Missing required environment variables: MERCHANT_ID, SHOP_SERVICE_KEYS, SHOP_SERVICE_ACTIVE_KEY, DATABASE_URL");
    process.exit(1);
  }

  const partnerId = flag("partner-id");
  const clientId = flag("client-id");
  const environment = process.argv.includes("--sandbox") ? "sandbox" : "production";
  if (!partnerId || !clientId) {
    console.error("Usage: pbpaste | pnpm connect:walmart --partner-id <Seller Center Partner ID> --client-id <id> [--sandbox]");
    console.error("The client secret is read from stdin so it never lands in shell history.");
    process.exit(1);
  }

  const clientSecret = await readStdin();
  if (!clientSecret) {
    console.error("No client secret on stdin.");
    process.exit(1);
  }

  const { parseKeyRing } = await import("../src/crypto/keyring.js");
  const { createDatabase } = await import("../src/db/client.js");
  const ring = parseKeyRing(shopServiceKeys, activeKeyId);
  const { db, pool } = createDatabase(databaseUrl, 1);

  try {
    const { outcome, connectionId } = await connectWalmart(db, ring, {
      merchantId, partnerId, credentials: { clientId, clientSecret, environment },
    });
    console.log(`Walmart ${environment} connection ${connectionId}: ${outcome}. The next dispatcher tick imports it.`);
  } catch (error) {
    console.error("Error:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
