import { and, eq } from "drizzle-orm";
import type { Database } from "../src/db/client.js";
import { merchants, subscriptions } from "../src/db/schema.js";
import { createSubscription, type SubscriptionRow } from "../src/subscriptions/repository.js";
import type { KeyRing } from "../src/crypto/keyring.js";
import { webhookUrlProblem } from "../src/delivery/target.js";

export type ProvisionInput = {
  merchantId: string;
  remoteTenantId: string;
  name: string;
  webhookUrl: string | null;
  /** Permits a second subscription for a tenant that already has one. */
  force?: boolean;
};

/**
 * Creates a subscription, guarding the two mistakes that are expensive after the fact.
 *
 * The merchant must exist, because the foreign key would otherwise fail with a bare
 * constraint violation. And a tenant that already has a subscription is refused: the
 * secrets are shown once and never recoverable, so a duplicate usually means someone
 * lost the first pair and is about to leave an orphaned subscription behind that still
 * counts as a delivery target.
 */
export async function provisionSubscription(
  db: Database, ring: KeyRing, input: ProvisionInput,
): Promise<{ subscription: SubscriptionRow; pullToken: string; signingSecret: string }> {
  if (input.webhookUrl !== null) {
    const problem = webhookUrlProblem(input.webhookUrl);
    if (problem) throw new Error(`Webhook URL ${problem}.`);
  }

  const [merchant] = await db.select().from(merchants).where(eq(merchants.id, input.merchantId));
  if (!merchant) {
    throw new Error(`Merchant "${input.merchantId}" does not exist. Create it first with create:merchant.`);
  }

  if (!input.force) {
    const [existing] = await db.select().from(subscriptions).where(
      and(eq(subscriptions.merchantId, input.merchantId), eq(subscriptions.remoteTenantId, input.remoteTenantId)),
    );
    if (existing) {
      throw new Error(
        `Tenant "${input.remoteTenantId}" already has a subscription (${existing.id}), currently at cursor ` +
          `${existing.cursor}. Its secrets cannot be shown again. Re-run with --force to add a second one ` +
          "deliberately, or delete the existing row if it was a mistake.",
      );
    }
  }

  return createSubscription(db, ring, {
    merchantId: input.merchantId,
    remoteTenantId: input.remoteTenantId,
    name: input.name,
    webhookUrl: input.webhookUrl,
  });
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

if (import.meta.url === `file://${process.argv[1]}`) {
  const merchantId = process.env.MERCHANT_ID;
  const shopServiceKeys = process.env.SHOP_SERVICE_KEYS;
  const activeKeyId = process.env.SHOP_SERVICE_ACTIVE_KEY;
  const databaseUrl = process.env.DATABASE_URL;

  if (!merchantId || !shopServiceKeys || !activeKeyId) {
    console.error("Missing required environment variables: MERCHANT_ID, SHOP_SERVICE_KEYS, SHOP_SERVICE_ACTIVE_KEY");
    process.exit(1);
  }
  if (!databaseUrl) {
    console.error("DATABASE_URL is not set. Refusing to fall back to a local database for a one-time secret.");
    process.exit(1);
  }

  const remoteTenantId = flag("remote-tenant");
  const name = flag("name");
  const webhookUrl = flag("webhook-url") ?? null;
  const force = process.argv.includes("--force");

  if (!remoteTenantId || !name) {
    console.error('Usage: --remote-tenant <id> --name "<label>" [--webhook-url <url>] [--force]');
    console.error("");
    console.error("--remote-tenant is the subscriber's own tenant identifier, e.g. its organization id.");
    console.error("Omit --webhook-url for a pull-only subscriber.");
    process.exit(1);
  }

  const { parseKeyRing } = await import("../src/crypto/keyring.js");
  const { createDatabase } = await import("../src/db/client.js");
  const ring = parseKeyRing(shopServiceKeys, activeKeyId);
  const { db, pool } = createDatabase(databaseUrl, 1);

  try {
    const { subscription, pullToken, signingSecret } = await provisionSubscription(db, ring, {
      merchantId, remoteTenantId, name, webhookUrl, force,
    });

    console.log("");
    console.log(`Created subscription ${subscription.id} for tenant ${subscription.remoteTenantId}, cursor ${subscription.cursor}.`);
    console.log("");
    console.log("These two secrets are shown once and cannot be recovered. Copy them now:");
    console.log("");
    console.log(`SYNC_SERVICE_SUBSCRIPTION_ID=${subscription.id}`);
    console.log(`SYNC_SERVICE_PULL_TOKEN=${pullToken}`);
    console.log(`SYNC_SERVICE_SIGNING_SECRET=${signingSecret}`);
    console.log("");
    console.log("Do not paste this output into a chat, an issue, or a commit.");
  } catch (error) {
    console.error("Error:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
