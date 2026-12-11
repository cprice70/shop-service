import { sql } from "drizzle-orm";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { systemStatus } from "../../db/schema.js";
import type { ServerDeps } from "../server.js";

const HEARTBEAT_STALE_MS = 5 * 60 * 1000;

async function databaseReachable(deps: ServerDeps): Promise<boolean> {
  try {
    await deps.db.execute(sql`select 1`);
    return true;
  } catch {
    return false;
  }
}

export function registerHealthRoutes(app: FastifyInstance, deps: ServerDeps): void {
  /**
   * Liveness: can this process serve requests?
   *
   * The platform health check uses this, deliberately rather than /health.
   * /health also requires a fresh worker heartbeat, which on a first deploy the
   * worker cannot provide — it is not created until the web machine passes its
   * check. Gating web on worker freshness deadlocks the deploy: web waits for
   * worker, worker waits for web.
   */
  app.get("/live", async (_request, reply) => {
    const database = await databaseReachable(deps);
    return reply.code(database ? 200 : 503).send({ database });
  });

  /**
   * Readiness: is the whole service actually working?
   *
   * Reports the worker heartbeat as well, so a worker that has died is visible
   * to monitoring even while the web process keeps serving. Not used to gate
   * deploys, for the reason above.
   */
  app.get("/health", async (_request, reply) => {
    const database = await databaseReachable(deps);

    let workerFresh = false;
    if (database) {
      const [row] = await deps.db.select().from(systemStatus).where(eq(systemStatus.key, "worker"));
      workerFresh = row ? Date.now() - row.updatedAt.getTime() < HEARTBEAT_STALE_MS : false;
    }

    const healthy = database && workerFresh;
    return reply.code(healthy ? 200 : 503).send({ database, worker: workerFresh });
  });
}
