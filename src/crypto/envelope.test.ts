import { describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { parseKeyRing } from "./keyring.js";
import { open, seal } from "./envelope.js";

const keyA = randomBytes(32).toString("base64");
const keyB = randomBytes(32).toString("base64");
const ring = parseKeyRing(JSON.stringify({ k1: keyA, k2: keyB }), "k1");
const rotated = parseKeyRing(JSON.stringify({ k1: keyA, k2: keyB }), "k2");

describe("envelope", () => {
  it("round-trips a secret bound to a merchant", () => {
    const sealed = seal(ring, "merchant-1", "refresh-token");
    expect(open(ring, "merchant-1", sealed)).toBe("refresh-token");
  });

  it("writes the v2 format carrying the active key id", () => {
    const sealed = seal(ring, "merchant-1", "refresh-token");
    expect(sealed.split(":").slice(0, 2)).toEqual(["v2", "k1"]);
    expect(sealed.split(":")).toHaveLength(5);
  });

  it("refuses to open a ciphertext under a different merchant", () => {
    const sealed = seal(ring, "merchant-1", "refresh-token");
    expect(() => open(ring, "merchant-2", sealed)).toThrow();
  });

  it("opens an old ciphertext after the active key rotates", () => {
    const sealed = seal(ring, "merchant-1", "refresh-token");
    expect(open(rotated, "merchant-1", sealed)).toBe("refresh-token");
    expect(seal(rotated, "merchant-1", "x").split(":")[1]).toBe("k2");
  });

  it("rejects a ciphertext whose key id is not in the ring", () => {
    const sealed = seal(ring, "merchant-1", "refresh-token").replace("v2:k1:", "v2:gone:");
    expect(() => open(ring, "merchant-1", sealed)).toThrow(/unknown key/i);
  });

  it("rejects a tampered ciphertext", () => {
    const sealed = seal(ring, "merchant-1", "refresh-token");
    const parts = sealed.split(":");
    const body = Buffer.from(parts[4]!, "base64");
    body[0] = body[0]! ^ 0xff;
    parts[4] = body.toString("base64");
    expect(() => open(ring, "merchant-1", parts.join(":"))).toThrow();
  });
});
