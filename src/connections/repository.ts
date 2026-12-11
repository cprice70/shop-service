import { and, eq } from "drizzle-orm";
import { sql } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { connections } from "../db/schema.js";

export type ConnectionRow = typeof connections.$inferSelect;

export async function listActiveConnections(db: Database, channel: ConnectionRow["channel"]): Promise<ConnectionRow[]> {
  return db.select().from(connections).where(and(eq(connections.channel, channel), eq(connections.status, "active")));
}

/**
 * Runs `work` inside a transaction holding a row lock on the connection.
 * A second caller for the same connection blocks until the first commits,
 * which is what makes a rotating refresh token safe to update.
 */
export async function withLockedConnection<T>(
  db: Database,
  connectionId: string,
  work: (row: ConnectionRow, tx: Database) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(connections).where(eq(connections.id, connectionId)).for("update");
    if (!row) throw new Error(`Connection ${connectionId} not found`);
    return work(row, tx as unknown as Database);
  });
}

export async function updateConnectionCredentials(
  db: Database, connectionId: string, encryptedCredentials: string,
): Promise<void> {
  await db.update(connections)
    .set({ encryptedCredentials, status: "active", lastError: null, updatedAt: sql`now()` })
    .where(eq(connections.id, connectionId));
}

export async function markConnectionError(db: Database, connectionId: string, message: string): Promise<void> {
  await db.update(connections)
    .set({ status: "error", lastError: message, updatedAt: sql`now()` })
    .where(eq(connections.id, connectionId));
}

export async function advanceCursor(
  db: Database, connectionId: string, cursor: string, checkedAt: Date,
): Promise<void> {
  await db.update(connections)
    .set({ intakeCursor: cursor, ordersCheckedAt: checkedAt, updatedAt: sql`now()` })
    .where(eq(connections.id, connectionId));
}
