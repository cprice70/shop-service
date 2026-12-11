import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { etsyCanWrite, MissingScopeError } from "../../connections/lend.js";
import { RevokedGrantError } from "../../connections/token.js";
import { connections } from "../../db/schema.js";
import type { ServerDeps } from "../server.js";
import { authenticate } from "./feed.js";

const WRITABLE_CHANNELS = new Set(["amazon", "etsy", "walmart"]);

type ConnectionRow = typeof connections.$inferSelect;

/**
 * Whether this subscription may borrow the connection's token: it's the connection's
 * writer, the connection is active, and an Etsy grant includes the write scope.
 */
function canWrite(deps: ServerDeps, row: ConnectionRow, subscriptionId: string): boolean {
  if (row.writerSubscriptionId !== subscriptionId || row.status !== "active" || !WRITABLE_CHANNELS.has(row.channel)) return false;
  if (row.channel !== "etsy") return true;
  try {
    return etsyCanWrite(deps, row);
  } catch {
    return false;
  }
}

export function registerConnectionRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.get("/v1/connections", async (request, reply) => {
    const subscription = await authenticate(deps, request.headers.authorization);
    if (!subscription) return reply.code(401).send({ error: "unauthorized" });

    const rows = await deps.db.select().from(connections).where(eq(connections.merchantId, subscription.merchantId));

    return reply.send({
      connections: rows.map((row) => ({
        id: row.id,
        channel: row.channel,
        external_account_id: row.externalAccountId,
        display_name: row.displayName,
        status: row.status,
        last_error: row.lastError,
        last_synced_at: row.lastSyncedAt?.toISOString() ?? null,
        can_write: canWrite(deps, row, subscription.id),
      })),
    });
  });

  /**
   * Lends the connection's writer subscription a short-lived access token, so it can
   * change quantities on the marketplace without ever holding the login. Anything
   * else is a bare 403, so the answer reveals nothing about other accounts.
   */
  app.post("/v1/connections/access-token", async (request, reply) => {
    const subscription = await authenticate(deps, request.headers.authorization);
    if (!subscription) return reply.code(401).send({ error: "unauthorized" });

    const body = ((request.body as { parsed?: unknown } | undefined)?.parsed ?? {}) as { channel?: unknown; external_account_id?: unknown };
    if (typeof body.channel !== "string" || typeof body.external_account_id !== "string" || !deps.lendToken) {
      return reply.code(403).send({ error: "forbidden" });
    }

    const [row] = await deps.db
      .select()
      .from(connections)
      .where(and(eq(connections.merchantId, subscription.merchantId), eq(connections.externalAccountId, body.external_account_id)));
    const writable =
      row && row.channel === body.channel && row.status === "active" && row.writerSubscriptionId === subscription.id && WRITABLE_CHANNELS.has(row.channel);
    if (!writable) return reply.code(403).send({ error: "forbidden" });

    try {
      const lent = await deps.lendToken(row);
      deps.log?.info({ connectionId: row.id, subscriptionId: subscription.id, expiresAt: lent.expiresAt }, "lent access token");
      return reply.send({ access_token: lent.accessToken, expires_at: lent.expiresAt, extras: lent.extras });
    } catch (error) {
      if (error instanceof MissingScopeError) return reply.code(409).send({ error: "missing_scope" });
      if (error instanceof RevokedGrantError) return reply.code(409).send({ error: "grant_revoked" });
      // The reason stays in this service's log; the caller only learns to try again later.
      deps.log?.warn?.(
        { connectionId: row.id, error: error instanceof Error ? error.name : typeof error, reason: error instanceof Error ? error.message : String(error) },
        "couldn't lend access token",
      );
      return reply.code(502).send({ error: "marketplace_unavailable" });
    }
  });
}
