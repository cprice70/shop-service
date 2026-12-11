import { createHmac, timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { verifyEtsyWebhook } from "@cprice70/channel-connectors/etsy";
import { connections } from "../../db/schema.js";
import { claimDelivery, markDeliveryProcessed } from "../../intake/inbox.js";
import type { ServerDeps } from "../server.js";

export type WebhookDeps = {
  shopifyClientSecret?: string;
  etsyWebhookSecret?: string;
  enqueueImport: (input: { connectionId: string; kind: "orders" | "listings"; reason: "webhook" }) => Promise<string | null>;
};

function verifyHmacBase64(secret: string, raw: Buffer, provided: string | undefined): boolean {
  if (!provided) return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(raw).digest("base64"), "utf8");
  const actual = Buffer.from(provided, "utf8");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function registerWebhookRoutes(app: FastifyInstance, deps: ServerDeps & { webhooks: WebhookDeps }): void {
  app.post("/webhooks/shopify", async (request, reply) => {
    const secret = deps.webhooks.shopifyClientSecret;
    // Without a secret nothing can be verified, so refuse rather than trust: polling still covers us.
    if (!secret) return reply.code(503).send({ error: "shopify webhooks are not configured" });

    const { raw } = request.body as { raw: Buffer };
    const headers = request.headers as Record<string, string | undefined>;
    if (!verifyHmacBase64(secret, raw, headers["x-shopify-hmac-sha256"])) {
      return reply.code(401).send({ error: "invalid signature" });
    }

    const deliveryId = headers["x-shopify-webhook-id"];
    const topic = headers["x-shopify-topic"] ?? "";
    const shopDomain = headers["x-shopify-shop-domain"] ?? "";

    // Acknowledge but don't process if delivery-id is missing.
    // An empty delivery ID would create a row keyed on empty string that swallows all future headerless deliveries.
    if (!deliveryId) {
      return reply.code(200).send({ ok: true });
    }

    if (topic.startsWith("customers/") || topic === "shop/redact") {
      return reply.code(200).send({ ok: true });
    }

    if (await claimDelivery(deps.db, { source: "shopify", deliveryId, topic, externalAccountId: shopDomain }) === "duplicate") {
      return reply.code(200).send({ ok: true });
    }

    const [connection] = await deps.db.select().from(connections).where(
      and(eq(connections.channel, "shopify"), eq(connections.externalAccountId, shopDomain)),
    );
    if (!connection) {
      await markDeliveryProcessed(deps.db, "shopify", deliveryId);
      return reply.code(200).send({ ok: true });
    }

    await deps.webhooks.enqueueImport({
      connectionId: connection.id,
      kind: topic.startsWith("orders/") ? "orders" : "listings",
      reason: "webhook",
    });
    await markDeliveryProcessed(deps.db, "shopify", deliveryId);
    return reply.code(200).send({ ok: true });
  });

  app.post("/webhooks/etsy", async (request, reply) => {
    const secret = deps.webhooks.etsyWebhookSecret;
    if (!secret) return reply.code(503).send({ error: "etsy webhooks are not configured" });

    const { raw } = request.body as { raw: Buffer };
    const rawStr = raw.toString("utf8");
    const headers = request.headers as Record<string, string | undefined>;

    if (
      !verifyEtsyWebhook(rawStr, {
        id: headers["webhook-id"] ?? null,
        timestamp: headers["webhook-timestamp"] ?? null,
        signature: headers["webhook-signature"] ?? null,
      }, secret)
    ) {
      return reply.code(401).send({ error: "invalid signature" });
    }

    const deliveryId = headers["webhook-id"] ?? "";
    const shopId = headers["x-etsy-shop-id"] ?? "";

    if (await claimDelivery(deps.db, { source: "etsy", deliveryId, topic: "receipt", externalAccountId: shopId }) === "duplicate") {
      return reply.code(200).send({ ok: true });
    }

    const [connection] = await deps.db.select().from(connections).where(
      and(eq(connections.channel, "etsy"), eq(connections.externalAccountId, shopId)),
    );
    if (connection) {
      await deps.webhooks.enqueueImport({ connectionId: connection.id, kind: "orders", reason: "webhook" });
    }
    await markDeliveryProcessed(deps.db, "etsy", deliveryId);
    return reply.code(200).send({ ok: true });
  });
}
