import { describe, expect, it } from "vitest";
import { generatePullToken, hashPullToken, readBearer } from "./auth.js";

describe("pull tokens", () => {
  it("hashes deterministically", () => {
    expect(hashPullToken("abc")).toBe(hashPullToken("abc"));
    expect(hashPullToken("abc")).not.toBe(hashPullToken("abd"));
  });

  it("never returns the token itself as the hash", () => {
    expect(hashPullToken("abc")).not.toBe("abc");
  });

  it("generates tokens with enough entropy to be unguessable", () => {
    const token = generatePullToken();
    expect(token).toHaveLength(64);
    expect(generatePullToken()).not.toBe(token);
  });

  it("reads a bearer header and rejects anything else", () => {
    expect(readBearer("Bearer abc")).toBe("abc");
    expect(readBearer("bearer abc")).toBe("abc");
    expect(readBearer("Basic abc")).toBeNull();
    expect(readBearer(undefined)).toBeNull();
  });
});
