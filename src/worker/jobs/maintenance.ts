import { sql } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import type { KeyRing } from "../../crypto/keyring.js";
import type { Config } from "../../config.js";
import type { Logger } from "../../logger.js";
import { systemStatus } from "../../db/schema.js";
import { sequencePendingEvents } from "../../feed/sequencer.js";
import { deliverPending } from "../../delivery/deliver.js";
import { listActiveConnections } from "../../connections/repository.js";
import { getLockedAccessToken } from "../../connections/token.js";
import { QUEUES } from "../queues.js";
import { strategyFor } from "../../channels/index.js";
import type PgBoss from "pg-boss";

const SEQUENCER_INTERVAL_MS = 3_000;
const startedAt = new Date().toISOString();

export type JobDeps = { boss: PgBoss; db: Database; ring: KeyRing; config: Config; log: Logger };

export async function registerMaintenanceJobs(deps: JobDeps): Promise<void> {
  const { boss, db, ring, config, log } = deps;

  // pg-boss schedules have one-minute granularity, which is far too coarse for feed
  // latency, so the sequencer re-arms itself on a short timer instead.
  let running = true;
  const pump = async () => {
    while (running) {
      try {
        const assigned = await sequencePendingEvents(db);
        if (assigned > 0) {
          await deliverPending(db, ring, { fetch, now: () => Date.now() });
        }
      } catch (error) {
        log.error({ err: error }, "sequencer pass failed");
      }
      await new Promise((resolve) => setTimeout(resolve, SEQUENCER_INTERVAL_MS));
    }
  };
  void pump();
  process.on("SIGTERM", () => { running = false; });
  process.on("SIGINT", () => { running = false; });

  await boss.work(QUEUES.heartbeat, async () => {
    await db.insert(systemStatus)
      .values({ key: "worker", value: { pid: process.pid, startedAt } })
      .onConflictDoUpdate({
        target: systemStatus.key,
        set: { value: { pid: process.pid, startedAt }, updatedAt: sql`now()` },
      });
  });

  // Etsy keep-alive: refresh tokens periodically to prevent expiration
  await boss.work(QUEUES.etsyKeepAlive, async () => {
    for (const connection of await listActiveConnections(db, "etsy")) {
      try {
        const strategy = strategyFor("etsy", config, connection.externalAccountId);
        // Always refresh, regardless of expiration time
        const alwaysRefreshStrategy = { ...strategy, needsRefresh: () => true };
        await getLockedAccessToken(db, ring, connection.merchantId, connection.id, alwaysRefreshStrategy);
        log.info({ connectionId: connection.id }, "etsy token refreshed");
      } catch (error) {
        log.warn({ connectionId: connection.id, err: error }, "etsy keep-alive refresh failed");
      }
    }
  });
}
