import { createHash, randomBytes } from "node:crypto";

/** Hashes a pull token for storage. Tokens are high-entropy, so a plain SHA-256 is enough. */
export function hashPullToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function generatePullToken(): string {
  return randomBytes(32).toString("hex");
}

export function generateSigningSecret(): string {
  return randomBytes(32).toString("base64");
}

export function readBearer(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}
