import type { FastifyInstance } from "fastify";
import { readFeed } from "../../feed/reader.js";
import { readBearer } from "../../subscriptions/auth.js";
import { findSubscriptionByToken, recordCursor, type SubscriptionRow } from "../../subscriptions/repository.js";
import type { ServerDeps } from "../server.js";

export async function authenticate(deps: ServerDeps, header: string | undefined): Promise<SubscriptionRow | null> {
  const token = readBearer(header);
  if (!token) return null;
  return findSubscriptionByToken(deps.db, token);
}

export function registerFeedRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.get("/v1/feed", async (request, reply) => {
    const subscription = await authenticate(deps, request.headers.authorization);
    if (!subscription) return reply.code(401).send({ error: "unauthorized" });

    const query = request.query as { cursor?: string; limit?: string };
    const cursor = Number(query.cursor ?? "0");
    const limitNum = query.limit === undefined ? undefined : Number(query.limit);
    if (!Number.isInteger(cursor) || cursor < 0 || (limitNum !== undefined && !Number.isInteger(limitNum))) {
      return reply.code(400).send({ error: "cursor and limit must be integers" });
    }

    const feedQuery = {
      merchantId: subscription.merchantId,
      cursor,
      channels: subscription.channels,
      eventTypes: subscription.eventTypes,
      ...(limitNum !== undefined && { limit: limitNum }),
    };
    const page = await readFeed(deps.db, feedQuery);

    if (page.nextCursor > subscription.cursor) {
      await recordCursor(deps.db, subscription.id, page.nextCursor);
    }

    return reply.send({
      remote_tenant_id: subscription.remoteTenantId,
      events: page.events,
      next_cursor: page.nextCursor,
    });
  });
}
