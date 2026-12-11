import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { KeyRing } from "./keyring.js";

const FORMAT = "v2";

/**
 * Encrypts a secret with the ring's active key.
 * The merchant id is bound as additional authenticated data, so a ciphertext
 * copied onto another tenant's row fails to open.
 */
export function seal(ring: KeyRing, merchantId: string, plaintext: string): string {
  const key = ring.keys.get(ring.activeKeyId);
  if (!key) throw new Error(`Unknown key ${ring.activeKeyId}`);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(merchantId, "utf8"));
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [FORMAT, ring.activeKeyId, iv.toString("base64"), tag.toString("base64"), body.toString("base64")].join(":");
}

/** Decrypts a sealed secret, selecting the key by the id embedded in the ciphertext. */
export function open(ring: KeyRing, merchantId: string, sealed: string): string {
  const parts = sealed.split(":");
  if (parts.length !== 5 || parts[0] !== FORMAT) {
    throw new Error("Malformed ciphertext");
  }
  const [, keyId, iv, tag, body] = parts as [string, string, string, string, string];
  const key = ring.keys.get(keyId);
  if (!key) throw new Error(`Unknown key ${keyId}`);
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
  decipher.setAAD(Buffer.from(merchantId, "utf8"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(body, "base64")), decipher.final()]).toString("utf8");
}
