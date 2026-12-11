import { eq, isNotNull, sql } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { subscriptions } from "../db/schema.js";
import { open } from "../crypto/envelope.js";
import type { KeyRing } from "../crypto/keyring.js";
import { readFeed } from "../feed/reader.js";
import { signPayload, SIGNATURE_HEADER, TIMESTAMP_HEADER } from "./signing.js";
import { DELIVERY_TIMEOUT_MS, isSafeWebhookTarget, resolveHost } from "./target.js";

export const MAX_FAILURES_BEFORE_DEGRADED = 5;
const BATCH_SIZE = 100;

export type DeliverOptions = {
  fetch: typeof fetch;
  now: () => number;
  /** Resolves a host name to its addresses. Defaults to the system resolver. */
  resolve?: (host: string) => Promise<string[]>;
};

/**
 * Pushes any events a healthy subscription has not acknowledged.
 *
 * Push is an optimization: the pull endpoint remains authoritative, so a failed
 * delivery costs freshness and never data. After repeated failures the subscription
 * is marked degraded and push pauses until it is reset.
 */
export async function deliverPending(db: Database, ring: KeyRing, options: DeliverOptions): Promise<void> {
  const targets = await db.select().from(subscriptions)
    .where(isNotNull(subscriptions.webhookUrl));

  for (const subscription of targets) {
    if (subscription.deliveryStatus === "degraded" || !subscription.webhookUrl) continue;

    const page = await readFeed(db, {
      merchantId: subscription.merchantId,
      cursor: subscription.cursor,
      limit: BATCH_SIZE,
      channels: subscription.channels,
      eventTypes: subscription.eventTypes,
    });
    if (page.events.length === 0) continue;

    const body = JSON.stringify({
      remote_tenant_id: subscription.remoteTenantId,
      events: page.events,
      next_cursor: page.nextCursor,
    });
    const timestamp = options.now();
    const secret = open(ring, subscription.merchantId, subscription.encryptedSigningSecret);

    // A webhook URL is supplied from outside, so it is never followed to a private
    // address, never followed through a redirect, and never waited on indefinitely.
    // A refused target counts as a failed delivery and degrades like any other.
    let delivered = false;
    try {
      if (!(await isSafeWebhookTarget(subscription.webhookUrl, options.resolve ?? resolveHost))) {
        throw new Error("webhook target refused");
      }
      const response = await options.fetch(subscription.webhookUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [SIGNATURE_HEADER]: signPayload(secret, body, timestamp),
          [TIMESTAMP_HEADER]: String(timestamp),
        },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      });
      delivered = response.ok;
    } catch {
      delivered = false;
    }

    if (delivered) {
      await db.update(subscriptions)
        .set({ cursor: page.nextCursor, failedDeliveries: 0, deliveryStatus: "healthy" })
        .where(eq(subscriptions.id, subscription.id));
    } else {
      const failures = subscription.failedDeliveries + 1;
      await db.update(subscriptions)
        .set({
          failedDeliveries: failures,
          deliveryStatus: failures >= MAX_FAILURES_BEFORE_DEGRADED ? "degraded" : "healthy",
        })
        .where(eq(subscriptions.id, subscription.id));
    }
  }
}
