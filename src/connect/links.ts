import { createHmac, timingSafeEqual } from "node:crypto";
import type { Channel } from "../db/schema.js";

export const CONNECT_LINK_TTL_MS = 10 * 60 * 1000;

export type ConnectLinkClaims = {
  merchantId: string;
  subscriptionId: string;
  channel: Channel;
  returnUrl: string;
};

/**
 * Mints a short-lived signed link that lets an app send an already-authenticated
 * owner into this service's connect flow. The service runs no login of its own.
 */
export function mintConnectLink(secret: string, claims: ConnectLinkClaims & { issuedAt: number }): string {
  if (!claims.returnUrl.startsWith("https://")) {
    throw new Error("returnUrl must be an absolute https URL");
  }
  const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const signature = createHmac("sha256", secret).update(payload, "utf8").digest("base64url");
  return `${payload}.${signature}`;
}

export function verifyConnectLink(secret: string, token: string, now: number): ConnectLinkClaims | null {
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return null;

  const expected = Buffer.from(createHmac("sha256", secret).update(payload, "utf8").digest("base64url"), "utf8");
  const actual = Buffer.from(signature, "utf8");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;

  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as ConnectLinkClaims & { issuedAt: number };
  // A missing issuedAt would make both comparisons below false, and the link would never expire.
  if (typeof claims.issuedAt !== "number" || !Number.isFinite(claims.issuedAt)) return null;
  if (now - claims.issuedAt > CONNECT_LINK_TTL_MS || now < claims.issuedAt) return null;

  const { issuedAt: _issuedAt, ...rest } = claims;
  return rest;
}
