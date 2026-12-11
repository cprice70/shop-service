import { migrate } from "drizzle-orm/node-postgres/migrator";
import { createDatabase } from "./db/client.js";

/**
 * Applies pending migrations, then exits. Run as Fly's release command, before
 * either process starts.
 *
 * This deliberately does not use drizzle-kit: that is a devDependency and the
 * runtime image installs production dependencies only, so a drizzle-kit release
 * command fails on every deploy. drizzle-orm's migrator ships in the runtime.
 *
 * It also reads DATABASE_URL directly rather than through loadConfig, so a
 * migration never depends on unrelated configuration being present.
 */
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL is required to run migrations.");
  process.exit(1);
}

const { db, pool } = createDatabase(databaseUrl, 1);
try {
  await migrate(db, { migrationsFolder: "./drizzle" });
  console.log("Migrations applied.");
} finally {
  await pool.end();
}
