import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { subscriptions } from "../../db/schema.js";
import type { Channel } from "../../db/schema.js";
import { open } from "../../crypto/envelope.js";
import { verifyConnectLink } from "../../connect/links.js";
import { createOAuthState, readOAuthState, STATE_COOKIE } from "../../connect/state.js";
import { upsertConnection } from "../../connect/upsert.js";
import type { ServerDeps } from "../server.js";
import { randomBytes } from "node:crypto";

export type ChannelConnector = {
  /** Builds the provider authorize URL and any per-attempt secrets to keep server-side. */
  begin: (input: { nonce: string; redirectUri: string }) => Promise<{ authorizeUrl: string; data: Record<string, string> }>;
  /** Exchanges the callback code for credentials and identifies the account. */
  complete: (input: { query: Record<string, string>; data: Record<string, string>; redirectUri: string }) => Promise<{
    externalAccountId: string;
    displayName: string;
    credentials: unknown;
    marketplaceIds: string[] | null;
  }>;
};

export type ConnectDeps = ServerDeps & { connectors: Partial<Record<Channel, ChannelConnector>> };

/** Parse a cookie value from the request Cookie header */
function parseCookie(cookieHeader: string, name: string): string | null {
  if (!cookieHeader) return null;
  const cookies = cookieHeader.split(";");
  for (const cookie of cookies) {
    const [cookieName, ...valueParts] = cookie.trim().split("=");
    if (cookieName === name && valueParts.length > 0) {
      const value = valueParts.join("=");
      try {
        return decodeURIComponent(value);
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function registerConnectRoutes(app: FastifyInstance, deps: ConnectDeps): void {
  app.get("/connect/:channel", async (request, reply) => {
    const { channel } = request.params as { channel: Channel };
    const { token } = request.query as { token?: string };
    if (!token) return reply.code(400).send({ error: "missing token" });

    const rows = await deps.db.select().from(subscriptions);
    let claims: ReturnType<typeof verifyConnectLink> = null;
    let matched: typeof rows[number] | undefined;
    for (const row of rows) {
      const secret = open(deps.ring, row.merchantId, row.encryptedSigningSecret);
      const candidate = verifyConnectLink(secret, token, Date.now());
      // A subscription acts only for its own merchant; the link may name that
      // merchant or the app's own tenant id (ShopSync sends its organization id).
      const forThisMerchant = candidate && (candidate.merchantId === row.merchantId || candidate.merchantId === row.remoteTenantId);
      if (candidate && candidate.subscriptionId === row.id && forThisMerchant) {
        claims = candidate;
        matched = row;
        break;
      }
    }
    if (!claims || !matched) return reply.code(401).send({ error: "invalid or expired connect link" });
    // The link is signed for one channel; the path must not redirect it to another.
    if (claims.channel !== channel) return reply.code(400).send({ error: "connect link is for a different channel" });

    const connector = deps.connectors[channel];
    if (!connector) return reply.code(400).send({ error: `channel ${channel} is not configured` });

    const redirectUri = `${deps.publicBaseUrl}/oauth/${channel}/callback`;

    // Generate nonce once, pass to connector.begin, then build final state with same nonce
    const nonce = randomBytes(16).toString("hex");
    const begun = await connector.begin({ nonce, redirectUri });

    const secret = open(deps.ring, matched.merchantId, matched.encryptedSigningSecret);
    const { cookieValue } = createOAuthState(secret, {
      merchantId: matched.merchantId,
      channel,
      returnUrl: claims.returnUrl,
      data: begun.data,
      issuedAt: Date.now(),
      nonce,
    });

    return reply
      .header("set-cookie", `${STATE_COOKIE}=${encodeURIComponent(cookieValue)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600`)
      .redirect(begun.authorizeUrl, 302);
  });

  app.get("/oauth/:channel/callback", async (request, reply) => {
    const { channel } = request.params as { channel: Channel };
    const query = request.query as Record<string, string>;
    const cookieHeader = request.headers.cookie ?? "";
    const cookieValue = parseCookie(cookieHeader, STATE_COOKIE);
    if (!cookieValue || !query.state) return reply.code(400).send({ error: "missing state" });

    const rows = await deps.db.select().from(subscriptions);
    let state: ReturnType<typeof readOAuthState> = null;
    for (const row of rows) {
      const secret = open(deps.ring, row.merchantId, row.encryptedSigningSecret);
      state = readOAuthState(secret, cookieValue, query.state, Date.now());
      if (state) break;
    }
    if (!state || state.channel !== channel) return reply.code(400).send({ error: "invalid state" });

    const connector = deps.connectors[channel];
    if (!connector) return reply.code(400).send({ error: `channel ${channel} is not configured` });

    let account: Awaited<ReturnType<ChannelConnector["complete"]>>;
    try {
      account = await connector.complete({
        query, data: state.data, redirectUri: `${deps.publicBaseUrl}/oauth/${channel}/callback`,
      });
    } catch (error) {
      // Connector errors are written for the owner (declined, missing permission, wrong account).
      return reply.code(400).send({ error: error instanceof Error ? error.message : "The connection couldn't be completed" });
    }

    const result = await upsertConnection(deps.db, deps.ring, {
      merchantId: state.merchantId,
      channel,
      externalAccountId: account.externalAccountId,
      displayName: account.displayName,
      credentials: account.credentials,
      marketplaceIds: account.marketplaceIds,
    });

    const separator = state.returnUrl.includes("?") ? "&" : "?";
    return reply
      .header("set-cookie", `${STATE_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`)
      .redirect(`${state.returnUrl}${separator}connect=${result.outcome}`, 302);
  });
}
