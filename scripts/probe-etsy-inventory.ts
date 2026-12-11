import { ETSY_API_BASE, setEtsyQuantities } from "@cprice70/channel-connectors/etsy";
import { and, eq } from "drizzle-orm";
import { connections } from "../src/db/schema.js";

/**
 * Answers one question before Etsy quantities go live: does Etsy give a listing's
 * variations new product_ids when its inventory is written? ShopSync and the
 * order feed identify Etsy variations by product_id, so a change would unmatch them.
 *
 * Reads one listing's inventory. With --rewrite it writes the inventory back
 * unchanged, and with --quantity N [--product <id>] it sets every variation (or
 * one) to N, both through the same call quantity sends use; then it reads the
 * listing again and compares.
 */

export type ProbeProduct = {
  product_id: number | string;
  sku?: string | null;
  is_deleted?: boolean;
  property_values?: { property_id: number; value_ids?: number[]; values?: string[] }[];
  offerings?: { quantity?: number; is_deleted?: boolean }[];
};
export type ProbeInventory = { products?: ProbeProduct[]; quantity_on_property?: number[] };

export type InventoryComparison = {
  products: number;
  idChanges: { variation: string; before: string; after: string }[];
  quantityChanges: { variation: string; before: number; after: number }[];
  missing: string[];
  added: string[];
};

export type ProbeMode = { kind: "read" } | { kind: "rewrite" } | { kind: "set"; quantity: number; productId?: string };
export type ProbeArgs = { ok: true; listingId: string; mode: ProbeMode } | { ok: false; message: string };

export const PROBE_USAGE =
  "Usage: node dist-scripts/scripts/probe-etsy-inventory.js <etsy listing id> [--rewrite | --quantity <n> [--product <product id>]]";

/** Reads the probe's arguments: a listing id, then nothing (read), --rewrite, or --quantity with an optional --product. */
export function parseProbeArgs(argv: string[]): ProbeArgs {
  const valueOf = (name: string): string | undefined => {
    const index = argv.indexOf(`--${name}`);
    return index === -1 ? undefined : argv[index + 1];
  };
  const listingId = argv[0];
  if (!listingId || !/^\d+$/.test(listingId)) return { ok: false, message: PROBE_USAGE };

  const hasQuantity = argv.includes("--quantity");
  const productId = valueOf("product");
  if (argv.includes("--product") && !hasQuantity) return { ok: false, message: "--product needs --quantity." };
  if (argv.includes("--product") && (!productId || !/^\d+$/.test(productId))) return { ok: false, message: "--product needs an Etsy product id." };
  if (hasQuantity) {
    const raw = valueOf("quantity");
    if (!raw || !/^\d+$/.test(raw)) return { ok: false, message: "--quantity needs a whole number of 0 or more." };
    return { ok: true, listingId, mode: { kind: "set", quantity: Number(raw), ...(productId && { productId }) } };
  }
  return { ok: true, listingId, mode: argv.includes("--rewrite") ? { kind: "rewrite" } : { kind: "read" } };
}

/** The quantities to send for a write: none for a rewrite, else N for every variation or the named one. */
export function quantitiesFor(
  inventory: ProbeInventory,
  mode: Exclude<ProbeMode, { kind: "read" }>,
): { ok: true; quantities: Record<string, number> } | { ok: false; message: string } {
  if (mode.kind === "rewrite") return { ok: true, quantities: {} };
  const ids = (inventory.products ?? []).filter((product) => !product.is_deleted).map((product) => String(product.product_id));
  if (mode.productId) {
    if (!ids.includes(mode.productId)) return { ok: false, message: `Listing has no product ${mode.productId}.` };
    return { ok: true, quantities: { [mode.productId]: mode.quantity } };
  }
  return { ok: true, quantities: Object.fromEntries(ids.map((id) => [id, mode.quantity])) };
}

/** A variation's identity that doesn't depend on product_id: its SKU and option values. */
function variationKey(product: ProbeProduct): string {
  const options = (product.property_values ?? []).map((value) => `${value.property_id}:${(value.value_ids ?? []).join(",")}`).join(";");
  return `${product.sku || "(no sku)"} | ${options}`;
}

function quantityOf(product: ProbeProduct): number {
  return (product.offerings ?? []).find((offering) => !offering.is_deleted)?.quantity ?? 0;
}

function byVariation(inventory: ProbeInventory): Map<string, ProbeProduct> {
  return new Map((inventory.products ?? []).filter((product) => !product.is_deleted).map((product) => [variationKey(product), product]));
}

/** Pairs each variation before and after by SKU and options, and reports what changed. */
export function compareInventories(before: ProbeInventory, after: ProbeInventory): InventoryComparison {
  const earlier = byVariation(before);
  const later = byVariation(after);
  const result: InventoryComparison = { products: earlier.size, idChanges: [], quantityChanges: [], missing: [], added: [] };

  for (const [variation, product] of earlier) {
    const next = later.get(variation);
    if (!next) {
      result.missing.push(variation);
      continue;
    }
    if (String(product.product_id) !== String(next.product_id)) {
      result.idChanges.push({ variation, before: String(product.product_id), after: String(next.product_id) });
    }
    if (quantityOf(product) !== quantityOf(next)) {
      result.quantityChanges.push({ variation, before: quantityOf(product), after: quantityOf(next) });
    }
  }
  for (const variation of later.keys()) {
    if (!earlier.has(variation)) result.added.push(variation);
  }
  return result;
}

function describe(inventory: ProbeInventory): string[] {
  const perVariation = (inventory.quantity_on_property ?? []).length > 0;
  return [
    `quantities ${perVariation ? "vary by variation" : "are shared across variations"}`,
    ...(inventory.products ?? [])
      .filter((product) => !product.is_deleted)
      .map((product) => `  product ${product.product_id}  ${variationKey(product)}  qty ${quantityOf(product)}`),
  ];
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseProbeArgs(process.argv.slice(2));
  const { DATABASE_URL, SHOP_SERVICE_KEYS, SHOP_SERVICE_ACTIVE_KEY, ETSY_KEYSTRING, ETSY_SHARED_SECRET } = process.env;
  if (!args.ok) {
    console.error(args.message);
    process.exit(1);
  }
  const { listingId, mode } = args;
  if (!DATABASE_URL || !SHOP_SERVICE_KEYS || !SHOP_SERVICE_ACTIVE_KEY || !ETSY_KEYSTRING || !ETSY_SHARED_SECRET) {
    console.error("Missing DATABASE_URL, SHOP_SERVICE_KEYS, SHOP_SERVICE_ACTIVE_KEY, ETSY_KEYSTRING or ETSY_SHARED_SECRET.");
    process.exit(1);
  }

  const { parseKeyRing } = await import("../src/crypto/keyring.js");
  const { createDatabase } = await import("../src/db/client.js");
  const { etsyStrategy } = await import("../src/connections/strategies.js");
  const { getLockedAccessToken } = await import("../src/connections/token.js");
  const ring = parseKeyRing(SHOP_SERVICE_KEYS, SHOP_SERVICE_ACTIVE_KEY);
  const { db, pool } = createDatabase(DATABASE_URL, 1);

  try {
    const etsyConnections = await db.select().from(connections).where(and(eq(connections.channel, "etsy"), eq(connections.status, "active")));
    if (etsyConnections.length !== 1) throw new Error(`Expected one active Etsy connection, found ${etsyConnections.length}.`);
    const connection = etsyConnections[0]!;
    const accessToken = await getLockedAccessToken(db, ring, connection.merchantId, connection.id, etsyStrategy({ clientId: ETSY_KEYSTRING }));

    const read = async (): Promise<ProbeInventory> => {
      const response = await fetch(`${ETSY_API_BASE}/listings/${listingId}/inventory`, {
        headers: { "x-api-key": `${ETSY_KEYSTRING}:${ETSY_SHARED_SECRET}`, authorization: `Bearer ${accessToken}`, accept: "application/json" },
      });
      if (!response.ok) throw new Error(`Reading listing ${listingId}'s inventory failed: HTTP ${response.status}`);
      return (await response.json()) as ProbeInventory;
    };

    const before = await read();
    console.log(`Listing ${listingId} before:`);
    for (const line of describe(before)) console.log(line);

    if (mode.kind === "read") {
      console.log("\nRead only. Add --rewrite to write this inventory back unchanged, or --quantity <n> to set it, and compare.");
    } else {
      // A rewrite sends no quantities, so every product keeps its own and Etsy receives the inventory as read.
      const planned = quantitiesFor(before, mode);
      if (!planned.ok) throw new Error(planned.message);
      const written = await setEtsyQuantities({
        accessToken, keystring: ETSY_KEYSTRING, sharedSecret: ETSY_SHARED_SECRET, listingId, quantities: planned.quantities,
        // An Etsy connection's external account id is its shop id (see fetchEtsyReader).
        shopId: connection.externalAccountId,
        // A probe must not spend money: Etsy charges its listing fee to renew a
        // sold-out listing, so that is refused here rather than done.
        renewSoldOut: false,
      });
      if (!written.ok) throw new Error(`Etsy refused the write (${written.kind}): ${written.message}`);

      const after = await read();
      const what = mode.kind === "rewrite" ? "writing it back unchanged" : `setting ${mode.productId ? `product ${mode.productId}` : "every variation"} to ${mode.quantity}`;
      console.log(`\nListing ${listingId} after ${what}:`);
      for (const line of describe(after)) console.log(line);

      const comparison = compareInventories(before, after);
      console.log(`\n${JSON.stringify(comparison, null, 2)}`);
      console.log(
        comparison.idChanges.length === 0 && comparison.missing.length === 0
          ? `\nRESULT: product ids kept (${comparison.products} variations).`
          : `\nRESULT: ${comparison.idChanges.length + comparison.missing.length} of ${comparison.products} variations got new product ids.`,
      );
    }
  } catch (error) {
    console.error("Error:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
