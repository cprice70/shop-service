import { loadConfig } from "../config.js";
import { createLogger } from "../logger.js";
import { createDatabase } from "../db/client.js";
import { parseKeyRing } from "../crypto/keyring.js";
import { buildServer } from "./server.js";
import { lendAccessToken } from "../connections/lend.js";
import { createEtsyConnector } from "../connect/etsy.js";

const config = loadConfig();
const log = createLogger(config.logLevel);
const { db, pool } = createDatabase(config.databaseUrl, {
  onPoolError: (error) => log.error({ err: error }, "idle database client error"),
});
const ring = parseKeyRing(config.keyRingJson, config.activeKeyId);

const amazon = config.amazon?.clientId && config.amazon.clientSecret ? { clientId: config.amazon.clientId, clientSecret: config.amazon.clientSecret } : undefined;
const etsy = config.etsy ? { clientId: config.etsy.keystring } : undefined;

const app = buildServer({
  db,
  ring,
  publicBaseUrl: config.publicBaseUrl,
  ...(config.etsy && { connectors: { etsy: createEtsyConnector({ keystring: config.etsy.keystring, sharedSecret: config.etsy.sharedSecret }) } }),
  lendToken: (connection) => lendAccessToken({ db, ring, ...(amazon && { amazon }), ...(etsy && { etsy }) }, connection),
  log: {
    info: (fields, message) => log.info(fields, message),
    warn: (fields, message) => log.warn(fields, message),
    error: (fields, message) => log.error(fields, message),
  },
});

try {
  // Binding 0.0.0.0 matters: a container listening only on localhost is unreachable.
  await app.listen({ port: config.port, host: "0.0.0.0" });
  log.info({ port: config.port }, "web server started");
} catch (error) {
  log.error({ err: error }, "failed to start web server");
  process.exit(1);
}

async function shutdown(signal: string) {
  log.info({ signal }, "shutting down");
  await app.close();
  await pool.end();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
