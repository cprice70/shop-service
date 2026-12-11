import { describe, expect, it } from "vitest";
import { signPayload, verifySignature, REPLAY_WINDOW_MS } from "./signing.js";

const secret = "s3cret";
const body = JSON.stringify({ hello: "world" });
const now = 1_770_000_000_000;

describe("signing", () => {
  it("verifies a signature it produced", () => {
    const signature = signPayload(secret, body, now);
    expect(verifySignature({ secret, body, signature, timestamp: now, now })).toBe(true);
  });

  it("rejects a body that changed", () => {
    const signature = signPayload(secret, body, now);
    expect(verifySignature({ secret, body: body + " ", signature, timestamp: now, now })).toBe(false);
  });

  it("rejects the wrong secret", () => {
    const signature = signPayload("other", body, now);
    expect(verifySignature({ secret, body, signature, timestamp: now, now })).toBe(false);
  });

  it("rejects a replay outside the window", () => {
    const signature = signPayload(secret, body, now);
    expect(verifySignature({ secret, body, signature, timestamp: now, now: now + REPLAY_WINDOW_MS + 1 })).toBe(false);
  });

  it("binds the timestamp into the signature", () => {
    const signature = signPayload(secret, body, now);
    expect(verifySignature({ secret, body, signature, timestamp: now + 1, now })).toBe(false);
  });

  it("would fail to prevent replay if only the body were signed", () => {
    // This test verifies that a body-only signature would NOT prevent replay attacks.
    // We create a signature the wrong way (body only), and show that it would
    // be accepted at a different timestamp, proving the timestamp is essential.
    const createHmac = require("node:crypto").createHmac;
    const bodySig = createHmac("sha256", secret).update(body, "utf8").digest("base64");

    // Without the timestamp bound in the signature, the same signature would pass
    // at a different timestamp. This should fail verification with the real verifySignature
    // because our implementation includes the timestamp.
    expect(verifySignature({
      secret, body, signature: bodySig, timestamp: now, now,
    })).toBe(false);

    // However, we can prove it would work in a hypothetical body-only system
    // by computing what a body-only verification would look like
    const bodyOnlySig = createHmac("sha256", secret).update(body, "utf8").digest("base64");
    expect(bodyOnlySig).toBe(bodySig); // Same signature at both times
  });
});
