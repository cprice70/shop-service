import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Channel } from "../db/schema.js";

export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
export const STATE_COOKIE = "shop_service_oauth";

export type OAuthStateInput = {
  merchantId: string;
  channel: Channel;
  returnUrl: string;
  data: Record<string, string>;
  issuedAt: number;
  nonce?: string;
};

export type OAuthState = Omit<OAuthStateInput, "issuedAt"> & { nonce: string };

/**
 * Builds the signed state blob for an OAuth round trip.
 *
 * Only the nonce travels in the provider's `state` parameter; everything else,
 * including a PKCE verifier, stays in an HttpOnly cookie on this origin.
 *
 * If nonce is provided in input, it is used; otherwise a fresh nonce is generated.
 */
export function createOAuthState(secret: string, input: OAuthStateInput): { nonce: string; cookieValue: string } {
  const nonce = input.nonce ?? randomBytes(16).toString("hex");
  const { nonce: _, ...withoutNonce } = input;
  const payload = Buffer.from(JSON.stringify({ ...withoutNonce, nonce }), "utf8").toString("base64url");
  const signature = createHmac("sha256", secret).update(payload, "utf8").digest("base64url");
  return { nonce, cookieValue: `${payload}.${signature}` };
}

export function readOAuthState(secret: string, cookieValue: string, nonce: string, now: number): OAuthState | null {
  const [payload, signature] = cookieValue.split(".");
  if (!payload || !signature) return null;

  const expected = Buffer.from(createHmac("sha256", secret).update(payload, "utf8").digest("base64url"), "utf8");
  const actual = Buffer.from(signature, "utf8");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;

  const state = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as OAuthStateInput & { nonce: string };
  if (state.nonce !== nonce) return null;
  if (now - state.issuedAt > OAUTH_STATE_TTL_MS || now < state.issuedAt) return null;

  const { issuedAt: _issuedAt, ...rest } = state;
  return rest;
}
