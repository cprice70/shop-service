import { and, asc, eq, gt, inArray, isNotNull } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { connections, events } from "../db/schema.js";

export const MAX_FEED_LIMIT = 500;
export const DEFAULT_FEED_LIMIT = 100;

export type FeedQuery = {
  merchantId: string;
  cursor: number;
  limit?: number;
  channels?: string[] | null;
  eventTypes?: string[] | null;
};

export type FeedEvent = {
  seq: number;
  type: string;
  channel: string | null;
  connectionId: string | null;
  /**
   * The marketplace account the event belongs to, e.g. an Amazon seller id.
   *
   * connectionId is this service's own primary key and means nothing to a
   * subscriber. Subscribers key their connections on (channel, account), so
   * without this they cannot tell which of their connections an event is for.
   */
  externalAccountId: string | null;
  occurredAt: string;
  payload: unknown;
};

export type FeedPage = { events: FeedEvent[]; nextCursor: number; limit: number };

export async function readFeed(db: Database, query: FeedQuery): Promise<FeedPage> {
  const limit = Math.min(Math.max(query.limit ?? DEFAULT_FEED_LIMIT, 1), MAX_FEED_LIMIT);

  const filters = [
    eq(events.merchantId, query.merchantId),
    isNotNull(events.seq),
    gt(events.seq, query.cursor),
  ];
  if (query.channels?.length) {
    filters.push(inArray(events.channel, query.channels as never));
  }
  if (query.eventTypes?.length) {
    filters.push(inArray(events.type, query.eventTypes));
  }

  const rows = await db
    .select({ event: events, externalAccountId: connections.externalAccountId })
    .from(events)
    .leftJoin(connections, eq(events.connectionId, connections.id))
    .where(and(...filters))
    .orderBy(asc(events.seq))
    .limit(limit);

  return {
    limit,
    nextCursor: rows.at(-1)?.event.seq ?? query.cursor,
    events: rows.map(({ event, externalAccountId }) => ({
      seq: event.seq as number,
      type: event.type,
      channel: event.channel,
      connectionId: event.connectionId,
      externalAccountId,
      occurredAt: event.occurredAt.toISOString(),
      payload: event.payload,
    })),
  };
}
