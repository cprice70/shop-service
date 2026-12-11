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
import { importListings } from "../../intake/listings.js";
import { QUEUES, type ImportJobPayload } from "../queues.js";
import { channelReaders, strategyFor } from "../../channels/index.js";

export type JobDeps = { boss: PgBoss; db: Database; ring: KeyRing; config: Config; log: Logger };

export async function registerListingJobs(deps: JobDeps): Promise<void> {
  const { boss, db, ring, config, log } = deps;

  await boss.work<ImportJobPayload>(QUEUES.listingsImport, async (jobs) => {
    const job = jobs[0];
    if (!job) return;
    const { connectionId } = job.data;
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
      const result = await importListings(db, {
        connection,
        now: new Date(),
        fetchListings: () => reader.fetchListings({ connection, accessToken }),
      });
      await resolveIssue(db, connection.id, "auth");
      log.info({ connectionId, ...result }, "listings imported");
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
      log.error({ connectionId, err: error }, "listing import failed");
      throw error;
    }
  });

  await boss.work(QUEUES.listingsDispatch, async () => {
    for (const channel of channelEnum.enumValues) {
      for (const connection of await listActiveConnections(db, channel)) {
        await boss.send(
          QUEUES.listingsImport,
          { connectionId: connection.id, reason: "poll" } satisfies ImportJobPayload,
          { singletonKey: connection.id },
        );
      }
    }
  });
}
