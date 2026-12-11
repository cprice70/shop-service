import { eq } from "drizzle-orm";
import type { Database } from "../src/db/client.js";
import { merchants } from "../src/db/schema.js";

/**
 * Creates a merchant: the tenant that connections, orders, listings and
 * subscriptions all belong to. Refuses an id that is already taken, because
 * every other script trusts MERCHANT_ID to name exactly one seller.
 */
export async function createMerchant(db: Database, input: { id: string; name: string }): Promise<void> {
  const [existing] = await db.select().from(merchants).where(eq(merchants.id, input.id));
  if (existing) {
    throw new Error(`Merchant "${input.id}" already exists (${existing.name}).`);
  }
  await db.insert(merchants).values({ id: input.id, name: input.name });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const merchantId = process.env.MERCHANT_ID;
  const databaseUrl = process.env.DATABASE_URL;
  const nameIndex = process.argv.indexOf("--name");
  const name = nameIndex === -1 ? undefined : process.argv[nameIndex + 1];

  if (!merchantId || !databaseUrl) {
    console.error("Missing required environment variables: MERCHANT_ID, DATABASE_URL");
    process.exit(1);
  }
  if (!name || name.startsWith("--")) {
    console.error('Usage: MERCHANT_ID=<id> pnpm create:merchant --name "<display name>"');
    process.exit(1);
  }

  const { createDatabase } = await import("../src/db/client.js");
  const { db, pool } = createDatabase(databaseUrl, 1);

  try {
    await createMerchant(db, { id: merchantId, name });
    console.log(`Created merchant ${merchantId} (${name}).`);
  } catch (error) {
    console.error("Error:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
