import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export const DELIVERY_TIMEOUT_MS = 10_000;

/**
 * Whether an address is one a subscriber could legitimately be reached at.
 * Loopback, private, link-local (which includes cloud metadata endpoints),
 * carrier-grade NAT, unique-local and unspecified addresses are not.
 */
export function isPublicAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) {
    const [a, b] = address.split(".").map(Number) as [number, number];
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    return true;
  }
  if (version === 6) {
    const lower = address.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped) return isPublicAddress(mapped[1]!);
    // Any other address in ::/8 is unspecified, loopback or an embedded IPv4 form.
    if (lower.startsWith("::")) return false;
    if (/^f[cd]/.test(lower)) return false; // fc00::/7 unique local
    if (/^fe[89ab]/.test(lower)) return false; // fe80::/10 link local
    if (lower.startsWith("ff")) return false; // multicast
    return true;
  }
  return false;
}

/**
 * Checks a webhook URL without touching the network. Returns why it is refused,
 * or null when it is acceptable.
 */
export function webhookUrlProblem(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "not a valid URL";
  }
  if (url.protocol !== "https:") return "must use https";
  if (url.username || url.password) return "must not carry credentials";

  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(host)) return isPublicAddress(host) ? null : "must not point at a private or local address";
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return "must not point at a private or local address";
  }
  if (!host.includes(".")) return "must use a fully qualified host name";
  return null;
}

/** Every address a host name currently resolves to. */
export async function resolveHost(host: string): Promise<string[]> {
  const found = await lookup(host, { all: true });
  return found.map((entry) => entry.address);
}

/**
 * Whether it is safe to POST to this URL right now: the URL itself is acceptable
 * and every address its host resolves to is public. The name is resolved again by
 * the HTTP client afterwards, so this narrows the gap rather than closing it; keep
 * the service off networks that hold anything an attacker could aim it at.
 */
export async function isSafeWebhookTarget(raw: string, resolve: (host: string) => Promise<string[]>): Promise<boolean> {
  if (webhookUrlProblem(raw) !== null) return false;
  const host = new URL(raw).hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) return true;
  try {
    const addresses = await resolve(host);
    return addresses.length > 0 && addresses.every(isPublicAddress);
  } catch {
    return false;
  }
}
