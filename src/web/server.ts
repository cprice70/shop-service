import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import type { Database } from "../db/client.js";
import type { Channel } from "../db/schema.js";
import type { KeyRing } from "../crypto/keyring.js";
import type { ConnectionRow, LentToken } from "../connections/lend.js";
import { registerHealthRoutes } from "./routes/health.js";
import { registerFeedRoutes } from "./routes/feed.js";
import { registerConnectionRoutes } from "./routes/connections.js";
import { registerConnectRoutes, type ChannelConnector } from "./routes/connect.js";
import { registerWebhookRoutes, type WebhookDeps } from "./routes/webhooks.js";

export type ServerDeps = {
  db: Database;
  ring: KeyRing;
  publicBaseUrl: string;
  connectors?: Partial<Record<Channel, ChannelConnector>>;
  webhooks?: WebhookDeps;
  /** Lends a writer subscription a short-lived marketplace token; unset means no subscription may write. */
  lendToken?: (connection: ConnectionRow) => Promise<LentToken>;
  /** Records each lent token (who and until when, never the token). */
  log?: {
    info: (fields: Record<string, unknown>, message?: string) => void;
    warn?: (fields: Record<string, unknown>, message?: string) => void;
    error?: (fields: Record<string, unknown>, message?: string) => void;
  };
};

export function buildServer(deps: ServerDeps): FastifyInstance {
  const app = Fastify({ logger: false });

  // Marketplace webhooks are HMAC-verified over the exact bytes received,
  // so the raw body must survive JSON parsing.
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, done) => {
    const raw = body as Buffer;
    try {
      done(null, { parsed: raw.length === 0 ? {} : JSON.parse(raw.toString("utf8")), raw });
    } catch {
      // A malformed body is the caller's mistake, not a server failure. The parser's own
      // message quotes the body, so it is replaced rather than passed on.
      done(Object.assign(new Error("Request body is not valid JSON"), { statusCode: 400 }), undefined);
    }
  });

  // An unexpected failure can carry SQL, parameters or ciphertext in its message:
  // log it, and answer with nothing but the status.
  app.setErrorHandler<FastifyError>((error, request, reply) => {
    const status = error.statusCode ?? 500;
    if (status < 500) return reply.code(status).send({ statusCode: status, error: error.name, message: error.message });
    deps.log?.error?.({ method: request.method, url: request.routeOptions.url ?? request.url, error: error.name, reason: error.message }, "request failed");
    return reply.code(status).send({ error: "Internal Server Error" });
  });

  registerHealthRoutes(app, deps);
  registerFeedRoutes(app, deps);
  registerConnectionRoutes(app, deps);

  if (deps.connectors) {
    registerConnectRoutes(app, { ...deps, connectors: deps.connectors });
  }

  if (deps.webhooks) {
    registerWebhookRoutes(app, { ...deps, webhooks: deps.webhooks });
  }

  return app;
}
