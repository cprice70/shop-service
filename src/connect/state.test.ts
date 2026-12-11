import { describe, expect, it } from "vitest";
import { createOAuthState, readOAuthState, OAUTH_STATE_TTL_MS } from "./state.js";

const secret = "state-secret";
const now = 1_770_000_000_000;

describe("oauth state", () => {
  it("round-trips the state and exposes only the nonce for the URL", () => {
    const state = createOAuthState(secret, {
      merchantId: "m1", channel: "etsy", returnUrl: "https://app.example.com/x",
      data: { verifier: "pkce-verifier" }, issuedAt: now,
    });
    expect(state.nonce).toMatch(/^[a-f0-9]{32}$/);
    expect(state.cookieValue).not.toContain("pkce-verifier");
    const read = readOAuthState(secret, state.cookieValue, state.nonce, now);
    expect(read?.data).toEqual({ verifier: "pkce-verifier" });
  });

  it("rejects a mismatched nonce", () => {
    const state = createOAuthState(secret, {
      merchantId: "m1", channel: "etsy", returnUrl: "https://app.example.com/x", data: {}, issuedAt: now,
    });
    expect(readOAuthState(secret, state.cookieValue, "0".repeat(32), now)).toBeNull();
  });

  it("rejects expired state", () => {
    const state = createOAuthState(secret, {
      merchantId: "m1", channel: "etsy", returnUrl: "https://app.example.com/x", data: {}, issuedAt: now,
    });
    expect(readOAuthState(secret, state.cookieValue, state.nonce, now + OAUTH_STATE_TTL_MS + 1)).toBeNull();
  });

  // Additional security tests
  it("rejects state with matching nonce but signed with a different secret", () => {
    const state = createOAuthState(secret, {
      merchantId: "m1", channel: "etsy", returnUrl: "https://app.example.com/x", data: {}, issuedAt: now,
    });
    // Try to read it with a different secret
    expect(readOAuthState("different-secret", state.cookieValue, state.nonce, now)).toBeNull();
  });

  it("rejects state with future issuedAt", () => {
    const state = createOAuthState(secret, {
      merchantId: "m1", channel: "etsy", returnUrl: "https://app.example.com/x", data: {}, issuedAt: now + 10 * 60 * 1000,
    });
    expect(readOAuthState(secret, state.cookieValue, state.nonce, now)).toBeNull();
  });

  it("uses constant-time comparison for signatures and rejects unequal-length without throwing", () => {
    const state = createOAuthState(secret, {
      merchantId: "m1", channel: "etsy", returnUrl: "https://app.example.com/x", data: {}, issuedAt: now,
    });
    // Tamper with the signature to create a different length
    const [payload] = state.cookieValue.split(".") as [string, string];
    const forged = `${payload}.short`;
    expect(() => readOAuthState(secret, forged, state.nonce, now)).not.toThrow();
    expect(readOAuthState(secret, forged, state.nonce, now)).toBeNull();
  });

  it("round-trips data with base64url-specific characters", () => {
    const data = { verifier: "pkce+/=" };
    const state = createOAuthState(secret, {
      merchantId: "m1", channel: "etsy", returnUrl: "https://app.example.com/x", data, issuedAt: now,
    });
    const read = readOAuthState(secret, state.cookieValue, state.nonce, now);
    expect(read?.data).toEqual(data);
  });

  it("rejects state with valid signature but tampered nonce inside payload", () => {
    const state = createOAuthState(secret, {
      merchantId: "m1", channel: "etsy", returnUrl: "https://app.example.com/x", data: {}, issuedAt: now,
    });
    const [payload, signature] = state.cookieValue.split(".") as [string, string];
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
    decoded.nonce = "0".repeat(32);
    const forged = `${Buffer.from(JSON.stringify(decoded)).toString("base64url")}.${signature}`;
    // This should fail because the signature was computed over the original payload
    expect(readOAuthState(secret, forged, state.nonce, now)).toBeNull();
  });

  it("returns null for malformed cookie values without throwing", () => {
    expect(() => readOAuthState(secret, "", "0".repeat(32), now)).not.toThrow();
    expect(readOAuthState(secret, "", "0".repeat(32), now)).toBeNull();

    expect(() => readOAuthState(secret, ".", "0".repeat(32), now)).not.toThrow();
    expect(readOAuthState(secret, ".", "0".repeat(32), now)).toBeNull();

    expect(() => readOAuthState(secret, "a.b.c", "0".repeat(32), now)).not.toThrow();
    expect(readOAuthState(secret, "a.b.c", "0".repeat(32), now)).toBeNull();

    expect(() => readOAuthState(secret, "nodots", "0".repeat(32), now)).not.toThrow();
    expect(readOAuthState(secret, "nodots", "0".repeat(32), now)).toBeNull();
  });
});
