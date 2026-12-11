import { randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { connectionIssues, connections } from "../db/schema.js";
import { appendEvent } from "../feed/events.js";

export type OpenIssueInput = {
  connectionId: string;
  kind: string;
  /** A fixed, user-safe message. Never interpolate a marketplace response into this. */
  detail: string;
  /** Raw channel error text. Logged by the caller, never stored or published. */
  raw?: string;
};

export async function openIssue(db: Database, input: OpenIssueInput): Promise<void> {
  await db.transaction(async (tx) => {
    const [connection] = await tx.select().from(connections).where(eq(connections.id, input.connectionId));
    if (!connection) throw new Error(`Connection ${input.connectionId} not found`);

    const inserted = await tx.insert(connectionIssues)
      .values({ id: randomUUID(), connectionId: input.connectionId, kind: input.kind, detail: input.detail })
      .onConflictDoNothing()
      .returning({ id: connectionIssues.id });
    if (inserted.length === 0) return;

    await appendEvent(tx as unknown as Database, {
      merchantId: connection.merchantId,
      connectionId: connection.id,
      channel: connection.channel,
      type: "connection.issue_opened",
      occurredAt: new Date(),
      payload: { kind: input.kind, detail: input.detail },
    });
  });
}

export async function resolveIssue(db: Database, connectionId: string, kind: string): Promise<void> {
  await db.transaction(async (tx) => {
    const [connection] = await tx.select().from(connections).where(eq(connections.id, connectionId));
    if (!connection) return;

    const resolved = await tx.update(connectionIssues)
      .set({ resolvedAt: sql`now()` })
      .where(and(
        eq(connectionIssues.connectionId, connectionId),
        eq(connectionIssues.kind, kind),
        isNull(connectionIssues.resolvedAt),
      ))
      .returning({ id: connectionIssues.id });
    if (resolved.length === 0) return;

    await appendEvent(tx as unknown as Database, {
      merchantId: connection.merchantId,
      connectionId,
      channel: connection.channel,
      type: "connection.issue_resolved",
      occurredAt: new Date(),
      payload: { kind },
    });
  });
}
