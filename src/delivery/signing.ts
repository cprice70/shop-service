import { createHmac, timingSafeEqual } from "node:crypto";

export const REPLAY_WINDOW_MS = 5 * 60 * 1000;
export const SIGNATURE_HEADER = "x-shop-service-signature";
export const TIMESTAMP_HEADER = "x-shop-service-timestamp";

/** Signs `timestamp.body` so a captured signature cannot be replayed under a new timestamp. */
export function signPayload(secret: string, body: string, timestamp: number): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`, "utf8").digest("base64");
}

export function verifySignature(input: {
  secret: string; body: string; signature: string; timestamp: number; now: number;
}): boolean {
  if (Math.abs(input.now - input.timestamp) > REPLAY_WINDOW_MS) return false;
  const expected = Buffer.from(signPayload(input.secret, input.body, input.timestamp), "utf8");
  const actual = Buffer.from(input.signature, "utf8");
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}
