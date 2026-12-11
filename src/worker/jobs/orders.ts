import type PgBoss from "pg-boss";
import { eq } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import type { KeyRing } from "../../crypto/keyring.js";
import type { Config } from "../../config.js";
import type { Logger } from "../../logger.js";
import { connections, channelEnum } from "../../db/schema.js";
import { listActiveConnections } from "../../connections/repository.js";
import { getLockedAccessToken, RevokedGrantError } from "../../connections/token.js";
import { openIssue, resolveIssue } from "../../connections/issues.js";
import { importOrders } from "../../intake/orders.js";
import { createSweepGate } from "../../intake/window.js";
import { QUEUES, type ImportJobPayload } from "../queues.js";
import { channelReaders, strategyFor } from "../../channels/index.js";

export type JobDeps = { boss: PgBoss; db: Database; ring: KeyRing; config: Config; log: Logger };

export async function registerOrderJobs(deps: JobDeps): Promise<void> {
  const { boss, db, ring, config, log } = deps;

  // One gate per connection, never one shared gate. A single global gate would let
  // the first connection to sweep consume the hour's only slot, leaving every other
  // connection permanently un-swept.
  const gates = new Map<string, ReturnType<typeof createSweepGate>>();
  const gateFor = (connectionId: string) => {
    const existing = gates.get(connectionId);
    if (existing) return existing;
    const created = createSweepGate();
    gates.set(connectionId, created);
    return created;
  };

  await boss.work<ImportJobPayload>(QUEUES.ordersImport, async (jobs) => {
    const job = jobs[0];
    if (!job) return;
    const { connectionId, reason } = job.data;
    const [connection] = await db.select().from(connections).where(eq(connections.id, connectionId));
    if (!connection) return;

    const readers = channelReaders(config);
    const reader = readers[connection.channel as keyof typeof readers];
    if (!reader) {
      log.warn({ channel: connection.channel }, "channel is not configured; skipping");
      return;
    }

    try {
      const strategy = strategyFor(connection.channel, config, connection.externalAccountId);
      const accessToken = await getLockedAccessToken(db, ring, connection.merchantId, connection.id, strategy);
      const result = await importOrders(db, {
        connection,
        now: new Date(),
        reason,
        fetchOrders: (window) => reader.fetchOrders({ connection, accessToken, ...window }),
      });
      await resolveIssue(db, connection.id, "auth");
      log.info({ connectionId, ...result }, "orders imported");
    } catch (error) {
      if (error instanceof RevokedGrantError) {
        // A dead grant will not fix itself, so stop retrying and tell the apps.
        log.warn({ connectionId, err: error }, "grant revoked");
        await openIssue(db, {
          connectionId, kind: "auth",
          detail: "The marketplace rejected the stored grant. Reconnect this account.",
          raw: String(error),
        });
        return;
      }
      log.error({ connectionId, err: error }, "order import failed");
      throw error;
    }
  });

  await boss.work(QUEUES.ordersDispatch, async () => {
    const now = new Date();

    for (const channel of channelEnum.enumValues) {
      for (const connection of await listActiveConnections(db, channel)) {
        const gate = gateFor(connection.id);
        const sweeping = gate.shouldSweep(now);

        const jobId = await boss.send(
          QUEUES.ordersImport,
          { connectionId: connection.id, reason: sweeping ? "sweep" : "poll" } satisfies ImportJobPayload,
          { singletonKey: connection.id },
        );

        // A deduplicated send returns null. The sweep only counts once a job really
        // exists, otherwise this hour's wider window would be silently skipped.
        if (sweeping && jobId) gate.commit(now);
      }
    }
  });
}
