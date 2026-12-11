import { randomUUID, createDecipheriv } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Database } from "../src/db/client.js";
import { connections, merchants } from "../src/db/schema.js";
import { seal } from "../src/crypto/envelope.js";
import type { KeyRing } from "../src/crypto/keyring.js";

export type ShopSyncConnection = {
  id: string;
  organizationId: string;
  channel: "amazon" | "etsy" | "shopify";
  externalAccountId: string;
  displayName: string;
  marketplaceIds: string[] | null;
  status: string;
  intakeCursor: string | null;
  encryptedCredentials: string;
};

/** Opens a ShopSync v1 ciphertext: v1:<iv>:<tag>:<ciphertext>, organization id as AAD. */
function openShopSync(masterKey: Buffer, organizationId: string, sealed: string): string {
  const parts = sealed.split(":");
  if (parts.length !== 4 || parts[0] !== "v1") throw new Error("Malformed ShopSync ciphertext");
  const [, iv, tag, body] = parts as [string, string, string, string];
  const decipher = createDecipheriv("aes-256-gcm", masterKey, Buffer.from(iv, "base64"));
  decipher.setAAD(Buffer.from(organizationId, "utf8"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(body, "base64")), decipher.final()]).toString("utf8");
}

/**
 * The fields the service needs to actually use a credential, per channel.
 *
 * An import that stores something unusable fails later, in a worker log, as a
 * 403 from the marketplace. Checking here turns that into a refusal at the one
 * moment someone is watching.
 */
const REQUIRED_CREDENTIAL_FIELDS: Record<ShopSyncConnection["channel"], string[]> = {
  amazon: ["refreshToken"],
  etsy: ["accessToken", "accessTokenExpiresAt", "refreshToken"],
  shopify: ["accessToken"],
};

/**
 * Reshapes ShopSync's stored credential into what the service expects.
 *
 * ShopSync wraps Etsy's token set as { userId, tokens }, while the service
 * stores the EtsyTokenSet itself and reads accessToken straight off it. Copied
 * verbatim, every Etsy call goes out as "Bearer undefined". The userId is
 * dropped: the service identifies the shop by externalAccountId.
 */
export function normalizeCredentials(channel: ShopSyncConnection["channel"], plaintext: string): string {
  const parsed = JSON.parse(plaintext) as Record<string, unknown>;
  if (channel === "etsy" && parsed && typeof parsed.tokens === "object" && parsed.tokens !== null) {
    return JSON.stringify(parsed.tokens);
  }
  return plaintext;
}

function assertUsable(channel: ShopSyncConnection["channel"], externalAccountId: string, plaintext: string): void {
  const parsed = JSON.parse(plaintext) as Record<string, unknown>;
  const missing = REQUIRED_CREDENTIAL_FIELDS[channel].filter((field) => typeof parsed[field] !== "string");
  if (missing.length > 0) {
    throw new Error(
      `The ${channel} credential for ${externalAccountId} is missing ${missing.join(", ")} after reshaping. ` +
        `It has: ${Object.keys(parsed).sort().join(", ") || "(nothing)"}. Refusing to store a credential the service cannot use.`,
    );
  }
}

export type ImportOptions = {
  ring: KeyRing;
  merchantId: string;
  masterKey: Buffer;
  rows: ShopSyncConnection[];
  dryRun?: boolean;
  /** Creates the merchant row under this name when it is absent. Omit to require it up front. */
  createMerchantName?: string;
};

/**
 * Moves ShopSync's connections into the service, re-sealing each credential.
 *
 * The whole import runs in one transaction: a credential that cannot be decrypted
 * aborts everything rather than leaving a half-migrated set behind. ShopSync's own
 * rows are never touched, so rollback is simply restarting ShopSync's worker.
 */
export async function importConnections(db: Database, options: ImportOptions): Promise<{ imported: number }> {
  return db.transaction(async (tx) => {
    // Every connection carries a foreign key to merchants. On a freshly migrated
    // database that row does not exist yet, and the insert fails deep inside the
    // loop with a bare constraint violation. Check it here so the message names
    // the real problem, and require a name rather than conjuring a merchant from
    // a mistyped MERCHANT_ID.
    const [merchant] = await tx.select().from(merchants).where(eq(merchants.id, options.merchantId));
    if (!merchant) {
      if (!options.createMerchantName) {
        throw new Error(
          `Merchant "${options.merchantId}" does not exist in this database. ` +
            "Re-run with --create-merchant \"<display name>\" to create it, " +
            "or correct MERCHANT_ID if this is not the merchant you meant.",
        );
      }
      if (!options.dryRun) {
        await tx.insert(merchants).values({ id: options.merchantId, name: options.createMerchantName });
      }
    }

    let imported = 0;
    for (const row of options.rows) {
      const opened = openShopSync(options.masterKey, row.organizationId, row.encryptedCredentials);
      const plaintext = normalizeCredentials(row.channel, opened);
      assertUsable(row.channel, row.externalAccountId, plaintext);
      const values = {
        merchantId: options.merchantId,
        channel: row.channel,
        externalAccountId: row.externalAccountId,
        displayName: row.displayName,
        marketplaceIds: row.marketplaceIds,
        encryptedCredentials: seal(options.ring, options.merchantId, plaintext),
        status: row.status === "active" ? ("active" as const) : ("error" as const),
        intakeCursor: row.intakeCursor,
      };

      if (!options.dryRun) {
        const [existing] = await tx.select().from(connections).where(
          and(eq(connections.channel, row.channel), eq(connections.externalAccountId, row.externalAccountId)),
        );

        if (existing) {
          await tx.update(connections).set(values).where(eq(connections.id, existing.id));
        } else {
          await tx.insert(connections).values({ id: randomUUID(), ...values });
        }
      }
      imported += 1;
    }
    return { imported };
  });
}

const VALID_CHANNELS = new Set<ShopSyncConnection["channel"]>(["amazon", "etsy", "shopify"]);

function parseChannelFlag(): ShopSyncConnection["channel"][] {
  const index = process.argv.indexOf("--channel");
  if (index === -1) {
    console.error("Error: --channel is required.");
    console.error("");
    console.error("Usage: --channel <channel1[,channel2,...]>");
    console.error("");
    console.error("Valid channels: amazon, etsy, shopify");
    console.error("");
    console.error("Reason: Importing all channels at once is unsafe. Etsy and Shopify use rotating");
    console.error("refresh tokens that become invalid after a single use. If those credentials are");
    console.error("imported while ShopSync still holds them, ShopSync's worker will refresh them");
    console.error("on its next poll and invalidate this service's copies, breaking the running product.");
    console.error("");
    console.error("Amazon can be imported safely: its LWA refresh token does not rotate, so two");
    console.error("holders are harmless. Etsy and Shopify must be imported separately after their");
    console.error("workers in ShopSync have been stopped.");
    process.exit(1);
  }

  const channelArg = process.argv[index + 1];
  if (!channelArg || channelArg.startsWith("--")) {
    console.error("Error: --channel requires a value.");
    process.exit(1);
  }

  const channels = channelArg.split(",").map((c) => c.trim());
  const invalid = channels.filter((c) => !VALID_CHANNELS.has(c as any));
  if (invalid.length > 0) {
    console.error(`Error: invalid channel(s): ${invalid.join(", ")}`);
    console.error(`Valid channels: ${Array.from(VALID_CHANNELS).join(", ")}`);
    process.exit(1);
  }

  return channels as ShopSyncConnection["channel"][];
}

// CLI entry point
if (import.meta.url === `file://${process.argv[1]}`) {
  const shopsyncDatabaseUrl = process.env.SHOPSYNC_DATABASE_URL;
  const shopsyncMasterKeyEnv = process.env.SHOPSYNC_MASTER_KEY;
  const merchantId = process.env.MERCHANT_ID;
  const confirmFlag = process.argv.includes("--confirm");
  const dryRun = process.argv.includes("--dry-run");
  const selectedChannels = parseChannelFlag();
  const createMerchantIndex = process.argv.indexOf("--create-merchant");
  const createMerchantName = createMerchantIndex === -1 ? undefined : process.argv[createMerchantIndex + 1];
  if (createMerchantIndex !== -1 && (!createMerchantName || createMerchantName.startsWith("--"))) {
    console.error("Error: --create-merchant requires a display name.");
    process.exit(1);
  }

  if (!shopsyncDatabaseUrl || !shopsyncMasterKeyEnv || !merchantId) {
    console.error("Missing required environment variables: SHOPSYNC_DATABASE_URL, SHOPSYNC_MASTER_KEY, MERCHANT_ID");
    process.exit(1);
  }

  if (!confirmFlag && !dryRun) {
    console.error("Use --confirm to write, or --dry-run to preview");
    process.exit(1);
  }

  const masterKey = Buffer.from(shopsyncMasterKeyEnv, "base64");
  if (masterKey.length !== 32) {
    console.error("SHOPSYNC_MASTER_KEY must be 32 bytes base64-encoded");
    process.exit(1);
  }

  const { Pool } = await import("pg");
  const pool = new Pool({ connectionString: shopsyncDatabaseUrl });

  try {
    const result = await pool.query(
      // Aliases are quoted: Postgres folds unquoted identifiers to lower case, which
      // would hand back `externalaccountid` and leave every camelCase field undefined.
      `SELECT id,
              organization_id      AS "organizationId",
              channel,
              external_account_id  AS "externalAccountId",
              display_name         AS "displayName",
              marketplace_ids      AS "marketplaceIds",
              status,
              intake_cursor        AS "intakeCursor",
              encrypted_credentials AS "encryptedCredentials"
       FROM channel_connections WHERE channel = ANY($1)`,
      [selectedChannels],
    );
    const rows = result.rows as ShopSyncConnection[];

    for (const row of rows) {
      if (!row.organizationId || !row.externalAccountId || !row.encryptedCredentials) {
        throw new Error(
          `Row ${row.id ?? "(unknown)"} is missing required fields after query mapping. ` +
            "Refusing to import rather than writing incomplete credentials.",
        );
      }
    }

    console.log(`[${dryRun ? "DRY-RUN" : "IMPORT"}] Will import ${rows.length} connection(s) for channel(s): ${selectedChannels.join(", ")}`);
    for (const row of rows) {
      console.log(`  - ${row.channel} account ${row.externalAccountId} (${row.displayName})`);
    }

    if (!dryRun) {
      const { createDatabase } = await import("../src/db/client.js");
      const dbUrl = process.env.DATABASE_URL || "postgres://shop_service:shop_service@localhost:5434/shop_service";
      const { db, pool } = createDatabase(dbUrl, 1);
      try {
        const shopServiceKeys = process.env.SHOP_SERVICE_KEYS;
        const activeKeyId = process.env.SHOP_SERVICE_ACTIVE_KEY;

        if (!shopServiceKeys || !activeKeyId) {
          throw new Error(
            "Missing required environment variables: SHOP_SERVICE_KEYS and SHOP_SERVICE_ACTIVE_KEY. " +
            "These must be configured for this service and cannot be omitted or fall back to ShopSync's master key.",
          );
        }

        const { parseKeyRing } = await import("../src/crypto/keyring.js");
        const ring = parseKeyRing(shopServiceKeys, activeKeyId);
        const { imported } = await importConnections(db, {
          ring,
          merchantId,
          masterKey,
          rows,
          dryRun: false,
          ...(createMerchantName ? { createMerchantName } : {}),
        });
        console.log(`Successfully imported ${imported} connection(s)`);

        // Warn about rotating-token channels
        const rotatingChannels = selectedChannels.filter((c) => c === "etsy" || c === "shopify");
        if (rotatingChannels.length > 0) {
          console.log("");
          console.log("WARNING: You imported credentials for channel(s) with rotating refresh tokens:");
          for (const channel of rotatingChannels) {
            console.log(`  - ${channel}`);
          }
          console.log("");
          console.log("IMPORTANT: Ensure ShopSync's worker is stopped for these channels. If the worker");
          console.log("is still running, it will refresh these credentials on its next poll, invalidating");
          console.log("the copies you just imported and breaking this service's access to those accounts.");
        }
      } finally {
        await pool.end();
      }
    }
  } catch (error) {
    console.error("Error:", error instanceof Error ? error.message : error);
    process.exit(1);
  } finally {
    await pool.end();
  }
}
