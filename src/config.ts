import { z } from "zod";

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  SHOP_SERVICE_KEYS: z.string().min(1),
  SHOP_SERVICE_ACTIVE_KEY: z.string().min(1),
  PUBLIC_BASE_URL: z.url(),
  PORT: z.coerce.number().int().positive().default(8080),
  LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error"]).default("info"),
  AMAZON_SP_API_ENDPOINT: z.url().optional(),
  AMAZON_CLIENT_ID: z.string().optional(),
  AMAZON_CLIENT_SECRET: z.string().optional(),
  ETSY_KEYSTRING: z.string().optional(),
  ETSY_SHARED_SECRET: z.string().optional(),
  ETSY_WEBHOOK_SECRET: z.string().optional(),
  SHOPIFY_CLIENT_ID: z.string().optional(),
  SHOPIFY_CLIENT_SECRET: z.string().optional(),
});

export type Config = {
  databaseUrl: string;
  keyRingJson: string;
  activeKeyId: string;
  publicBaseUrl: string;
  port: number;
  logLevel: "trace" | "debug" | "info" | "warn" | "error";
  amazon: { endpoint: string | undefined; clientId: string | undefined; clientSecret: string | undefined } | undefined;
  etsy: { keystring: string; sharedSecret: string; webhookSecret: string | undefined } | undefined;
  shopify: { clientId: string; clientSecret: string } | undefined;
};

/** Reads and validates the environment. Throws naming the offending variable. */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const names = parsed.error.issues.map((issue) => issue.path.join(".")).join(", ");
    throw new Error(`Invalid environment: ${names}`);
  }
  const value = parsed.data;

  let ring: Record<string, unknown>;
  try {
    ring = JSON.parse(value.SHOP_SERVICE_KEYS) as Record<string, unknown>;
  } catch {
    throw new Error("Invalid environment: SHOP_SERVICE_KEYS is not valid JSON");
  }
  if (!(value.SHOP_SERVICE_ACTIVE_KEY in ring)) {
    throw new Error("Invalid environment: SHOP_SERVICE_ACTIVE_KEY is not present in SHOP_SERVICE_KEYS");
  }

  return {
    databaseUrl: value.DATABASE_URL,
    keyRingJson: value.SHOP_SERVICE_KEYS,
    activeKeyId: value.SHOP_SERVICE_ACTIVE_KEY,
    publicBaseUrl: value.PUBLIC_BASE_URL,
    port: value.PORT,
    logLevel: value.LOG_LEVEL,
    amazon:
      value.AMAZON_CLIENT_ID && value.AMAZON_CLIENT_SECRET
        ? {
            endpoint: value.AMAZON_SP_API_ENDPOINT,
            clientId: value.AMAZON_CLIENT_ID,
            clientSecret: value.AMAZON_CLIENT_SECRET,
          }
        : undefined,
    etsy:
      value.ETSY_KEYSTRING && value.ETSY_SHARED_SECRET
        ? {
            keystring: value.ETSY_KEYSTRING,
            sharedSecret: value.ETSY_SHARED_SECRET,
            webhookSecret: value.ETSY_WEBHOOK_SECRET,
          }
        : undefined,
    shopify:
      value.SHOPIFY_CLIENT_ID && value.SHOPIFY_CLIENT_SECRET
        ? { clientId: value.SHOPIFY_CLIENT_ID, clientSecret: value.SHOPIFY_CLIENT_SECRET }
        : undefined,
  };
}
