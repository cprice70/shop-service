import PgBoss from "pg-boss";
import { loadConfig } from "../config.js";
import { createLogger } from "../logger.js";
import { createDatabase } from "../db/client.js";
import { parseKeyRing } from "../crypto/keyring.js";
import { QUEUES, SCHEDULES, queuePolicy } from "./queues.js";
import { registerOrderJobs } from "./jobs/orders.js";
import { registerListingJobs } from "./jobs/listings.js";
import { registerMaintenanceJobs } from "./jobs/maintenance.js";

const config = loadConfig();
const log = createLogger(config.logLevel);
const { db, pool } = createDatabase(config.databaseUrl, {
  onPoolError: (error) => log.error({ err: error }, "idle database client error"),
});
const ring = parseKeyRing(config.keyRingJson, config.activeKeyId);

const boss = new PgBoss({ connectionString: config.databaseUrl, schema: "pgboss" });
boss.on("error", (error) => log.error({ err: error }, "pg-boss error"));

await boss.start();
for (const queue of Object.values(QUEUES)) {
  await boss.createQueue(queue, queuePolicy(queue) as never);
}

await registerOrderJobs({ boss, db, ring, config, log });
await registerListingJobs({ boss, db, ring, config, log });
await registerMaintenanceJobs({ boss, db, ring, config, log });

for (const schedule of SCHEDULES) {
  await boss.schedule(schedule.queue, schedule.cron);
}

log.info({ queues: Object.values(QUEUES).length }, "worker started");

async function shutdown(signal: string) {
  log.info({ signal }, "shutting down");
  await boss.stop({ graceful: true, timeout: 30_000 });
  await pool.end();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
