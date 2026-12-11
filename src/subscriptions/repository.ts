import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { subscriptions } from "../db/schema.js";
import { seal } from "../crypto/envelope.js";
import type { KeyRing } from "../crypto/keyring.js";
import { generatePullToken, generateSigningSecret, hashPullToken } from "./auth.js";

export type SubscriptionRow = typeof subscriptions.$inferSelect;

export type NewSubscription = {
  merchantId: string;
  remoteTenantId: string;
  name: string;
  webhookUrl: string | null;
  channels?: string[] | null;
  eventTypes?: string[] | null;
};

/** Creates a subscription and returns its secrets once. They are never retrievable again. */
export async function createSubscription(
  db: Database, ring: KeyRing, input: NewSubscription,
): Promise<{ subscription: SubscriptionRow; pullToken: string; signingSecret: string }> {
  const pullToken = generatePullToken();
  const signingSecret = generateSigningSecret();

  const [subscription] = await db.insert(subscriptions).values({
    id: randomUUID(),
    merchantId: input.merchantId,
    remoteTenantId: input.remoteTenantId,
    name: input.name,
    webhookUrl: input.webhookUrl,
    channels: input.channels ?? null,
    eventTypes: input.eventTypes ?? null,
    encryptedSigningSecret: seal(ring, input.merchantId, signingSecret),
    pullTokenHash: hashPullToken(pullToken),
  }).returning();

  return { subscription: subscription!, pullToken, signingSecret };
}

export async function findSubscriptionByToken(db: Database, token: string): Promise<SubscriptionRow | null> {
  const [row] = await db.select().from(subscriptions).where(eq(subscriptions.pullTokenHash, hashPullToken(token)));
  return row ?? null;
}

export async function recordCursor(db: Database, subscriptionId: string, cursor: number): Promise<void> {
  await db.update(subscriptions).set({ cursor }).where(eq(subscriptions.id, subscriptionId));
}
