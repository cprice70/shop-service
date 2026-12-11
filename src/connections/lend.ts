import { createLwaTokenProvider } from "@cprice70/channel-connectors/amazon";
import { ETSY_WRITE_SCOPE, missingScopes, type EtsyTokenSet } from "@cprice70/channel-connectors/etsy";
import { createWalmartTokenProvider } from "@cprice70/channel-connectors/walmart";
import { eq } from "drizzle-orm";
import { parseWalmartCredentials } from "../channels/walmart.js";
import { open } from "../crypto/envelope.js";
import type { KeyRing } from "../crypto/keyring.js";
import type { Database } from "../db/client.js";
import { connections } from "../db/schema.js";
import { amazonStrategy, etsyStrategy, walmartStrategy } from "./strategies.js";
import { getLockedAccessToken } from "./token.js";


/** LWA tokens last an hour and Walmart's 15 minutes; report a little less so a borrower never uses one at the edge. */
const AMAZON_LENT_MS = 55 * 60 * 1000;
const WALMART_LENT_MS = 14 * 60 * 1000;

export type ConnectionRow = typeof connections.$inferSelect;

/** A short-lived access token for one connection. Never a refresh token, client secret or credential JSON. */
export type LentToken = { accessToken: string; expiresAt: string; extras: Record<string, string> };

export class MissingScopeError extends Error {
  constructor(readonly scope: string) {
    super(`The connection's grant is missing ${scope}; the seller needs to reconnect.`);
    this.name = "MissingScopeError";
  }
}

export type LendDeps = {
  db: Database;
  ring: KeyRing;
  amazon?: { clientId: string; clientSecret: string };
  etsy?: { clientId: string };
  fetch?: typeof fetch;
  now?: () => Date;
};

function storedEtsyTokens(deps: LendDeps, connection: ConnectionRow, raw: string): EtsyTokenSet {
  return etsyStrategy({ clientId: deps.etsy!.clientId }).parse(open(deps.ring, connection.merchantId, raw));
}

/** Whether the stored Etsy grant includes the write scope; false when no scope was recorded. */
export function etsyCanWrite(deps: Pick<LendDeps, "ring">, connection: ConnectionRow): boolean {
  const tokens = JSON.parse(open(deps.ring, connection.merchantId, connection.encryptedCredentials)) as Partial<EtsyTokenSet>;
  return missingScopes(tokens.scope ?? "", [ETSY_WRITE_SCOPE]).length === 0;
}

/**
 * Mints or reads a short-lived marketplace access token for a connection, so a
 * subscriber allowed to write can call the marketplace without holding the login.
 * Amazon and Walmart tokens are minted from the stored long-lived secret; Etsy's
 * access token is read (refreshed under the row lock when due).
 */
export async function lendAccessToken(deps: LendDeps, connection: ConnectionRow): Promise<LentToken> {
  const now = deps.now ?? (() => new Date());
  const fetchOption = deps.fetch ? { fetch: deps.fetch } : {};

  switch (connection.channel) {
    case "amazon": {
      if (!deps.amazon) throw new Error("Amazon is not configured");
      const refreshToken = await getLockedAccessToken(deps.db, deps.ring, connection.merchantId, connection.id, amazonStrategy());
      const accessToken = await createLwaTokenProvider({ refreshToken, clientId: deps.amazon.clientId, clientSecret: deps.amazon.clientSecret }, fetchOption).getAccessToken();
      return {
        accessToken,
        expiresAt: new Date(now().getTime() + AMAZON_LENT_MS).toISOString(),
        extras: { seller_id: connection.externalAccountId, marketplace_id: connection.marketplaceIds?.[0] ?? "" },
      };
    }
    case "etsy": {
      if (!deps.etsy) throw new Error("Etsy is not configured");
      if (!etsyCanWrite(deps, connection)) throw new MissingScopeError(ETSY_WRITE_SCOPE);
      const accessToken = await getLockedAccessToken(
        deps.db,
        deps.ring,
        connection.merchantId,
        connection.id,
        etsyStrategy({ clientId: deps.etsy.clientId, ...fetchOption }),
      );
      const [row] = await deps.db.select({ credentials: connections.encryptedCredentials }).from(connections).where(eq(connections.id, connection.id));
      return { accessToken, expiresAt: storedEtsyTokens(deps, connection, row!.credentials).accessTokenExpiresAt, extras: { shop_id: connection.externalAccountId } };
    }
    case "walmart": {
      const raw = await getLockedAccessToken(deps.db, deps.ring, connection.merchantId, connection.id, walmartStrategy());
      const credentials = parseWalmartCredentials(raw);
      const accessToken = await createWalmartTokenProvider(credentials, fetchOption).getAccessToken();
      return { accessToken, expiresAt: new Date(now().getTime() + WALMART_LENT_MS).toISOString(), extras: { environment: credentials.environment } };
    }
    default:
      throw new Error("not a writable channel");
  }
}
