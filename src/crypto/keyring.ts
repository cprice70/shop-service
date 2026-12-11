export type KeyRing = {
  activeKeyId: string;
  keys: ReadonlyMap<string, Buffer>;
};

/** Parses the key ring env value. Every key must be exactly 32 bytes, base64 encoded. */
export function parseKeyRing(json: string, activeKeyId: string): KeyRing {
  const raw = JSON.parse(json) as Record<string, string>;
  const keys = new Map<string, Buffer>();
  for (const [id, encoded] of Object.entries(raw)) {
    const key = Buffer.from(encoded, "base64");
    if (key.length !== 32) {
      throw new Error(`Key ${id} is ${key.length} bytes; expected 32`);
    }
    keys.set(id, key);
  }
  if (!keys.has(activeKeyId)) {
    throw new Error(`Active key ${activeKeyId} is not in the key ring`);
  }
  return { activeKeyId, keys };
}
