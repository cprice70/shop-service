import { eq } from "drizzle-orm";
import type { Database } from "../src/db/client.js";
import { connections, subscriptions } from "../src/db/schema.js";

export type SetWriterResult = { ok: true } | { ok: false; error: "connection_not_found" | "subscription_not_found" | "different_merchant" };

/**
 * Marks which subscription may borrow a connection's access token to change
 * quantities on the marketplace, or clears it so nobody may. The subscription
 * must belong to the connection's own merchant.
 */
export async function setWriter(db: Database, input: { connectionId: string; subscriptionId: string | null }): Promise<SetWriterResult> {
  const [connection] = await db.select({ merchantId: connections.merchantId }).from(connections).where(eq(connections.id, input.connectionId));
  if (!connection) return { ok: false, error: "connection_not_found" };

  if (input.subscriptionId !== null) {
    const [subscription] = await db
      .select({ merchantId: subscriptions.merchantId })
      .from(subscriptions)
      .where(eq(subscriptions.id, input.subscriptionId));
    if (!subscription) return { ok: false, error: "subscription_not_found" };
    if (subscription.merchantId !== connection.merchantId) return { ok: false, error: "different_merchant" };
  }

  await db
    .update(connections)
    .set({ writerSubscriptionId: input.subscriptionId, updatedAt: new Date() })
    .where(eq(connections.id, input.connectionId));
  return { ok: true };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [connectionId, target] = process.argv.slice(2);
  const databaseUrl = process.env.DATABASE_URL;
  if (!connectionId || !target) {
    console.error("Usage: set:writer <connectionId> <subscriptionId|--clear>");
    process.exit(1);
  }
  if (!databaseUrl) {
    console.error("DATABASE_URL is not set.");
    process.exit(1);
  }

  const { createDatabase } = await import("../src/db/client.js");
  const { db, pool } = createDatabase(databaseUrl, 1);
  const subscriptionId = target === "--clear" ? null : target;
  try {
    const result = await setWriter(db, { connectionId, subscriptionId });
    if (result.ok) {
      console.log(subscriptionId ? `Subscription ${subscriptionId} may now write to connection ${connectionId}.` : `Nobody may write to connection ${connectionId}.`);
    } else {
      console.error(`Refused: ${result.error}`);
      process.exitCode = 1;
    }
  } finally {
    await pool.end();
  }
}
