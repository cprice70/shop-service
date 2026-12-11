import { eq, sql } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { connections } from "../db/schema.js";
import { open, seal } from "../crypto/envelope.js";
import type { KeyRing } from "../crypto/keyring.js";

export class RevokedGrantError extends Error {
  constructor(public readonly connectionId: string) {
    super("The marketplace rejected the stored grant.");
    this.name = "RevokedGrantError";
  }
}

export type TokenStrategy<T> = {
  parse: (raw: string) => T;
  accessToken: (tokens: T) => string;
  needsRefresh: (tokens: T) => boolean;
  refresh: (tokens: T) => Promise<T>;
  isRevoked: (error: unknown) => boolean;
};

/**
 * Returns a usable access token, refreshing under a row lock when needed.
 * The refreshed token set is re-sealed and written in the same transaction,
 * so a rotating refresh token can never be half-persisted.
 */
export async function getLockedAccessToken<T>(
  db: Database,
  ring: KeyRing,
  merchantId: string,
  connectionId: string,
  strategy: TokenStrategy<T>,
): Promise<string> {
  let revoked = false;
  try {
    return await db.transaction(async (tx) => {
      const [row] = await tx.select().from(connections).where(eq(connections.id, connectionId)).for("update");
      if (!row) throw new Error(`Connection ${connectionId} not found`);

      const tokens = strategy.parse(open(ring, merchantId, row.encryptedCredentials));
      if (!strategy.needsRefresh(tokens)) {
        return strategy.accessToken(tokens);
      }

      let refreshed: T;
      try {
        refreshed = await strategy.refresh(tokens);
      } catch (error) {
        if (strategy.isRevoked(error)) {
          revoked = true;
        }
        throw error;
      }

      await tx.update(connections)
        .set({
          encryptedCredentials: seal(ring, merchantId, JSON.stringify(refreshed)),
          status: "active",
          lastError: null,
          lastVerifiedAt: sql`now()`,
          updatedAt: sql`now()`,
        })
        .where(eq(connections.id, connectionId));

      return strategy.accessToken(refreshed);
    });
  } catch (error) {
    if (revoked) {
      await db.update(connections)
        .set({ status: "error", lastError: "The marketplace rejected the stored grant.", updatedAt: sql`now()` })
        .where(eq(connections.id, connectionId));
      throw new RevokedGrantError(connectionId);
    }
    throw error;
  }
}
