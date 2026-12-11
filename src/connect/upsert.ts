import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { connections } from "../db/schema.js";
import type { Channel } from "../db/schema.js";
import { seal } from "../crypto/envelope.js";
import type { KeyRing } from "../crypto/keyring.js";
import { appendEvent } from "../feed/events.js";

export type UpsertConnectionInput = {
  merchantId: string;
  channel: Channel;
  externalAccountId: string;
  displayName: string;
  credentials: unknown;
  marketplaceIds: string[] | null;
};

export type UpsertOutcome = "created" | "reconnected" | "other_account";

/**
 * Stores a freshly authorized connection.
 *
 * One account per channel: reconnecting the same account replaces its credentials,
 * while a different account is refused rather than silently displacing the first.
 */
export async function upsertConnection(
  db: Database, ring: KeyRing, input: UpsertConnectionInput,
): Promise<{ outcome: UpsertOutcome; connectionId: string | null }> {
  return db.transaction(async (tx) => {
    // A marketplace account belongs to one merchant. Without this check the insert
    // below would fail on the unique index and surface as a server error.
    const [heldElsewhere] = await tx.select({ merchantId: connections.merchantId }).from(connections).where(
      and(eq(connections.channel, input.channel), eq(connections.externalAccountId, input.externalAccountId)),
    );
    if (heldElsewhere && heldElsewhere.merchantId !== input.merchantId) {
      return { outcome: "other_account" as const, connectionId: null };
    }

    const existing = await tx.select().from(connections).where(
      and(eq(connections.merchantId, input.merchantId), eq(connections.channel, input.channel)),
    );

    const sameAccount = existing.find((row) => row.externalAccountId === input.externalAccountId);
    if (!sameAccount && existing.length > 0) {
      return { outcome: "other_account" as const, connectionId: null };
    }

    const encryptedCredentials = seal(ring, input.merchantId, JSON.stringify(input.credentials));
    const now = new Date();

    if (sameAccount) {
      await tx.update(connections).set({
        encryptedCredentials,
        displayName: input.displayName,
        marketplaceIds: input.marketplaceIds,
        status: "active",
        lastError: null,
        lastVerifiedAt: now,
        updatedAt: sql`now()`,
      }).where(eq(connections.id, sameAccount.id));

      if (sameAccount.status !== "active") {
        await appendEvent(tx as unknown as Database, {
          merchantId: input.merchantId, connectionId: sameAccount.id, channel: input.channel,
          type: "connection.status_changed", occurredAt: now,
          payload: { status: "active", previous_status: sameAccount.status },
        });
      }
      return { outcome: "reconnected" as const, connectionId: sameAccount.id };
    }

    const id = randomUUID();
    await tx.insert(connections).values({
      id,
      merchantId: input.merchantId,
      channel: input.channel,
      externalAccountId: input.externalAccountId,
      displayName: input.displayName,
      marketplaceIds: input.marketplaceIds,
      encryptedCredentials,
      status: "active",
      lastVerifiedAt: now,
    });
    await appendEvent(tx as unknown as Database, {
      merchantId: input.merchantId, connectionId: id, channel: input.channel,
      type: "connection.status_changed", occurredAt: now,
      payload: { status: "active", previous_status: null },
    });
    return { outcome: "created" as const, connectionId: id };
  });
}
