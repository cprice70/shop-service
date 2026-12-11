import { migrate } from "drizzle-orm/node-postgres/migrator";
import { createDatabase, type Database } from "../db/client.js";
import { merchants } from "../db/schema.js";

const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://shop_service:shop_service@localhost:5434/shop_service";

export const TEST_MERCHANT_ID = "merchant-test";

/** Opens the test database, applies migrations once, and truncates between tests. */
export async function withTestDatabase(): Promise<{ db: Database; close: () => Promise<void> }> {
  const { db, pool } = createDatabase(TEST_DATABASE_URL, 5);
  await migrate(db, { migrationsFolder: "./drizzle" });
  return { db, close: () => pool.end() };
}

export async function resetDatabase(db: Database): Promise<void> {
  await db.execute(
    `truncate table events, order_lines, orders, listings, connection_issues,
     webhook_inbox, subscriptions, connections, merchants, system_status restart identity cascade`,
  );
  await db.insert(merchants).values({ id: TEST_MERCHANT_ID, name: "Test Merchant" });
}
