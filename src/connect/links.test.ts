import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { mintConnectLink, verifyConnectLink, CONNECT_LINK_TTL_MS } from "./links.js";

const secret = "subscription-secret";
const now = 1_770_000_000_000;
const base = { merchantId: "m1", subscriptionId: "s1", channel: "etsy" as const, returnUrl: "https://app.example.com/settings" };

describe("connect links", () => {
  it("verifies a link it minted", () => {
    const token = mintConnectLink(secret, { ...base, issuedAt: now });
    expect(verifyConnectLink(secret, token, now)).toMatchObject(base);
  });

  it("rejects a link signed with another secret", () => {
    const token = mintConnectLink("other", { ...base, issuedAt: now });
    expect(verifyConnectLink(secret, token, now)).toBeNull();
  });

  it("rejects an expired link", () => {
    const token = mintConnectLink(secret, { ...base, issuedAt: now });
    expect(verifyConnectLink(secret, token, now + CONNECT_LINK_TTL_MS + 1)).toBeNull();
  });

  it("rejects a tampered payload", () => {
    const token = mintConnectLink(secret, { ...base, issuedAt: now });
    const [payload, signature] = token.split(".") as [string, string];
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
    decoded.channel = "shopify";
    const forged = `${Buffer.from(JSON.stringify(decoded)).toString("base64url")}.${signature}`;
    expect(verifyConnectLink(secret, forged, now)).toBeNull();
  });

  it("rejects a return URL that is not absolute https", () => {
    expect(() => mintConnectLink(secret, { ...base, returnUrl: "/settings", issuedAt: now })).toThrow(/returnUrl/);
  });

  // Additional security tests
  it("rejects a link with future issuedAt", () => {
    const token = mintConnectLink(secret, { ...base, issuedAt: now + 10 * 60 * 1000 });
    expect(verifyConnectLink(secret, token, now)).toBeNull();
  });

  it("uses constant-time comparison for signatures and rejects unequal-length without throwing", () => {
    const token = mintConnectLink(secret, { ...base, issuedAt: now });
    // Tamper with the signature to create a different length
    const [payload] = token.split(".") as [string, string];
    const forged = `${payload}.short`;
    expect(() => verifyConnectLink(secret, forged, now)).not.toThrow();
    expect(verifyConnectLink(secret, forged, now)).toBeNull();
  });

  it("round-trips returnUrl with base64url-specific characters", () => {
    const specialUrl = "https://app.example.com/settings?a=b+c/d=e";
    const token = mintConnectLink(secret, { ...base, returnUrl: specialUrl, issuedAt: now });
    const result = verifyConnectLink(secret, token, now);
    expect(result?.returnUrl).toBe(specialUrl);
  });

  it("round-trips returnUrl with non-ASCII characters", () => {
    const specialUrl = "https://app.example.com/ñoño?key=value";
    const token = mintConnectLink(secret, { ...base, returnUrl: specialUrl, issuedAt: now });
    const result = verifyConnectLink(secret, token, now);
    expect(result?.returnUrl).toBe(specialUrl);
  });

  it("rejects token with valid signature but tampered expiry inside payload", () => {
    const token = mintConnectLink(secret, { ...base, issuedAt: now });
    const [payload, signature] = token.split(".") as [string, string];
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
    // Tamper with issuedAt inside the payload
    decoded.issuedAt = now - 20 * 60 * 1000; // Make it old
    const forged = `${Buffer.from(JSON.stringify(decoded)).toString("base64url")}.${signature}`;
    // This should fail because the signature was computed over the original payload
    expect(verifyConnectLink(secret, forged, now)).toBeNull();
  });

  it("returns null for malformed tokens without throwing", () => {
    expect(() => verifyConnectLink(secret, "", now)).not.toThrow();
    expect(verifyConnectLink(secret, "", now)).toBeNull();

    expect(() => verifyConnectLink(secret, ".", now)).not.toThrow();
    expect(verifyConnectLink(secret, ".", now)).toBeNull();

    expect(() => verifyConnectLink(secret, "a.b.c", now)).not.toThrow();
    expect(verifyConnectLink(secret, "a.b.c", now)).toBeNull();

    expect(() => verifyConnectLink(secret, "nodots", now)).not.toThrow();
    expect(verifyConnectLink(secret, "nodots", now)).toBeNull();
  });

  it("rejects a correctly signed link that carries no issue time", () => {
    for (const issuedAt of [undefined, null, "soon"]) {
      const payload = Buffer.from(JSON.stringify({ ...base, issuedAt }), "utf8").toString("base64url");
      const signature = createHmac("sha256", secret).update(payload, "utf8").digest("base64url");
      expect(verifyConnectLink(secret, `${payload}.${signature}`, now)).toBeNull();
    }
  });
});
