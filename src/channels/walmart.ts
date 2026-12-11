import {
  createWalmartClient, createWalmartTokenProvider, fetchWalmartListings, fetchWalmartOrders,
  type WalmartCredentials, type WalmartListing, type WalmartOrder, type WalmartOrderLine,
} from "@cprice70/channel-connectors/walmart";
import type { NormalizedOrder, NormalizedOrderLine } from "../intake/orders.js";
import { deadlineOf } from "../intake/ship-by.js";
import type { NormalizedListing } from "../intake/listings.js";
import type { ChannelReader } from "./index.js";

const FULFILLED = new Set(["Shipped", "Delivered"]);

function fulfillmentOf(shipNodeType: string | null): NormalizedOrderLine["fulfillment"] {
  if (shipNodeType === "WFSFulfilled") return "fba"; // Walmart fulfils it, like FBA
  if (shipNodeType === "SellerFulfilled" || shipNodeType === "3PLFulfilled") return "mfn";
  return null;
}

/**
 * A line is cancelled when Walmart says so, or when netting out its cancelled
 * quantity leaves nothing to sell (a line can be flagged cancelled: false but
 * have cancelledQuantity >= quantity).
 */
function isLineCancelled(line: WalmartOrderLine): boolean {
  const net = line.quantity - line.cancelledQuantity;
  return line.cancelled || net <= 0;
}

/**
 * "cancelled" when every line is; "fulfilled" when every open status is
 * Shipped or Delivered; "partially_fulfilled" when some but not all open
 * statuses are Shipped or Delivered; otherwise the most common open status,
 * lower-cased (ties go to the first seen).
 */
function fulfillmentStatusOf(order: WalmartOrder): string | null {
  if (order.lines.length === 0) return null;
  const open = order.lines.filter((line) => !isLineCancelled(line));
  if (open.length === 0) return "cancelled";

  const statuses = open.flatMap((line) => line.statuses.map((status) => status.status)).filter((status) => status !== "Cancelled");
  if (statuses.length === 0) return null;
  if (statuses.every((status) => FULFILLED.has(status))) return "fulfilled";
  if (statuses.some((status) => FULFILLED.has(status))) return "partially_fulfilled";

  const counts = new Map<string, number>();
  for (const status of statuses) counts.set(status, (counts.get(status) ?? 0) + 1);
  let common = statuses[0]!;
  for (const [status, count] of counts) if (count > counts.get(common)!) common = status;
  return common.toLowerCase();
}

function mapWalmartOrderLine(line: WalmartOrderLine, fulfillment: NormalizedOrderLine["fulfillment"]): NormalizedOrderLine {
  const cancelled = isLineCancelled(line);
  return {
    lineId: line.lineNumber,
    sku: line.sku,
    externalId: null, // Walmart order lines carry no item id; the SKU is the match key
    externalVariantId: null,
    // A cancelled line (including one netted out to zero or less) keeps the
    // ordered quantity, since there is nothing left to net out for it; a
    // partly cancelled line sells what wasn't cancelled.
    quantity: cancelled ? line.quantity : line.quantity - line.cancelledQuantity,
    // The full PRODUCT charge for the line. Whether Walmart nets this down
    // when a unit is cancelled is unverified until compared against
    // production; if it does, this should net it with exact decimals.
    price: line.price,
    title: line.productName,
    action: cancelled ? "cancel" : "sale",
    fulfillment,
  };
}

export function mapWalmartOrder(order: WalmartOrder): NormalizedOrder {
  const allCancelled = order.lines.length > 0 && order.lines.every((line) => isLineCancelled(line));
  const fulfillment = fulfillmentOf(order.shipNodeType);

  return {
    // The PO number keys every Walmart order endpoint; the customer order number
    // is what Seller Center and ShipStation show.
    externalOrderId: order.purchaseOrderId,
    orderNumber: order.customerOrderId,
    // Refunds are not reported, so a refunded order still reads paid (totals
    // are gross, before refunds). Walmart only releases paid orders to sellers.
    financialStatus: "paid",
    fulfillmentStatus: fulfillmentStatusOf(order),
    totalPrice: order.totalPrice,
    currency: order.currency,
    orderedAt: order.orderDate,
    updatedAt: order.updatedAt,
    cancelledAt: allCancelled ? order.updatedAt : null,
    // Walmart's cutoff instant (an evening hour, US time), kept whole: never
    // rounded to a day.
    shipBy: deadlineOf(order.shipBy),
    lines: order.lines.map((line) => mapWalmartOrderLine(line, fulfillment)),
  };
}

export function mapWalmartListing(listing: WalmartListing): NormalizedListing {
  return {
    // Walmart has no variant dimension below the SKU, so the SKU is both halves
    // of the listing identity (Amazon's fallback does the same).
    externalSku: listing.sku,
    externalVariantId: listing.sku,
    externalId: listing.wpid,
    title: listing.productName,
    barcode: listing.gtin ?? listing.upc,
    // A subscriber treats only "PUBLISHED" as live, so a retired item must
    // read as inactive even though Walmart still reports it as PUBLISHED.
    // A missing lifecycleStatus is treated as ACTIVE; Walmart normally always
    // sends one, so this falls through to publishedStatus either way.
    status: listing.lifecycleStatus === "ACTIVE" ? listing.publishedStatus : (listing.lifecycleStatus ?? listing.publishedStatus),
    quantity: listing.quantity,
    // WFS listings are out of scope; revisit if WFS orders are read.
    fulfillmentType: null,
  };
}

/** The sealed credentials for a Walmart connection. Throws on any other shape. */
export function parseWalmartCredentials(raw: string): WalmartCredentials {
  const malformed = () => new Error("Stored Walmart credentials are malformed.");

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    // Node's SyntaxError quotes the offending input, which could leak a
    // secret into logs, so this throws a fresh error with no cause.
    throw malformed();
  }

  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw malformed();
  }

  const parsed = value as Partial<Record<keyof WalmartCredentials, unknown>>;
  if (
    typeof parsed.clientId !== "string" || parsed.clientId === "" ||
    typeof parsed.clientSecret !== "string" || parsed.clientSecret === "" ||
    (parsed.environment !== "production" && parsed.environment !== "sandbox")
  ) {
    throw malformed();
  }
  return { clientId: parsed.clientId, clientSecret: parsed.clientSecret, environment: parsed.environment };
}

/**
 * Reads a Walmart connection. `accessToken` is the connection's sealed
 * credentials as JSON (see walmartStrategy): Walmart access tokens live 15
 * minutes, so each job mints its own from the client ID and secret.
 */
export function fetchWalmartReader(fetchImpl?: typeof globalThis.fetch): ChannelReader {
  const clientFor = (accessToken: string) => {
    const credentials = parseWalmartCredentials(accessToken);
    const tokens = createWalmartTokenProvider(credentials, { ...(fetchImpl && { fetch: fetchImpl }) });
    return createWalmartClient({ tokens, environment: credentials.environment, ...(fetchImpl && { fetch: fetchImpl }) });
  };

  return {
    async fetchOrders({ accessToken, start, end }) {
      const client = clientFor(accessToken);
      const orders: NormalizedOrder[] = [];
      for await (const order of fetchWalmartOrders(client, { start, end }, {
        // One order in a page that can't be read shouldn't cost the rest of
        // the window; this layer has no logger, so console mirrors the rest
        // of src/channels.
        onSkipped: (error) => {
          console.warn("Skipping unreadable Walmart order", { purchaseOrderId: error.purchaseOrderId, message: error.message });
        },
      })) {
        orders.push(mapWalmartOrder(order));
      }
      return orders;
    },
    async fetchListings({ accessToken }) {
      const { listings, complete } = await fetchWalmartListings(clientFor(accessToken));
      return { listings: listings.map(mapWalmartListing), complete };
    },
  };
}
