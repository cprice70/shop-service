import {
  createWalmartClient, createWalmartTokenProvider, fetchWalmartListings, fetchWalmartOrders,
  verifyWalmartConnection, WalmartApiError, WalmartShapeError,
  type WalmartListing, type WalmartOrder,
} from "@cprice70/channel-connectors/walmart";
import { mapWalmartListing, mapWalmartOrder } from "../src/channels/walmart.js";

/**
 * The layout of a JSON value with every leaf replaced by its type. Arrays keep
 * only their first element's shape. Used to see Walmart's real field layout
 * without printing any buyer data.
 */
export function shapeOf(value: unknown): unknown {
  if (value === null) return "null";
  if (Array.isArray(value)) return value.length === 0 ? [] : [shapeOf(value[0])];
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, inner]) => [key, shapeOf(inner)]));
  }
  return typeof value;
}

type RawErrorSummary = { error: string; status?: number; code?: string | null };

/** Describes a caught error without printing anything that could be PII. */
function describeError(error: unknown): RawErrorSummary {
  if (error instanceof WalmartApiError) {
    return { error: `${error.name}: ${error.message}`, status: error.status, code: error.code };
  }
  if (error instanceof Error) return { error: `${error.name}: ${error.message}` };
  return { error: String(error) };
}

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8").trim();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const clientId = flag("client-id");
  const days = Number(flag("days") ?? "30");
  const environment = process.argv.includes("--sandbox") ? "sandbox" : "production";
  const includeWfs = process.argv.includes("--wfs");
  if (!clientId || !Number.isFinite(days) || days <= 0) {
    console.error("Usage: pbpaste | pnpm probe:walmart --client-id <id> [--sandbox] [--days 30] [--wfs]");
    process.exit(1);
  }

  const clientSecret = await readStdin();
  const tokens = createWalmartTokenProvider({ clientId, clientSecret, environment });
  const client = createWalmartClient({ tokens, environment });
  const end = new Date(Date.now() - 2 * 60_000);
  const start = new Date(end.getTime() - days * 86_400_000);

  const output: Record<string, unknown> = { environment, window: { start, end } };

  // Each section records its own result or error, so one missing endpoint
  // (the sandbox has no /v3/inventories) never hides the others' answers.
  async function section(name: string, run: () => Promise<Record<string, unknown>>): Promise<void> {
    try {
      Object.assign(output, await run());
    } catch (error) {
      output[`${name}Error`] = describeError(error);
    }
  }

  await section("verify", async () => {
    await verifyWalmartConnection(client);
    return { verified: true };
  });

  await section("ordersRaw", async () => {
    const page = await client.get<{ list?: { elements?: { order?: unknown[] }; meta?: { nextCursor?: string; totalCount?: number } } }>("/v3/orders", {
      lastModifiedStartDate: start.toISOString(), lastModifiedEndDate: end.toISOString(), limit: 1, productInfo: "false",
    });
    const rawFirstOrder = page.list?.elements?.order?.[0];
    return {
      firstOrderRawShape: rawFirstOrder === undefined ? null : shapeOf(rawFirstOrder),
      ordersNextCursor: page.list?.meta?.nextCursor ?? null,
      ordersTotalCount: page.list?.meta?.totalCount ?? null,
    };
  });

  let firstSku: string | null = null;
  await section("itemsRaw", async () => {
    const page = await client.get<{ ItemResponse?: { sku?: string }[]; nextCursor?: string; totalItems?: number }>("/v3/items", { limit: 50, nextCursor: "*" });
    firstSku = page.ItemResponse?.[0]?.sku ?? null;
    return { firstItemsPageRawShape: shapeOf(page), itemsNextCursor: page.nextCursor ?? null, itemsTotalItems: page.totalItems ?? null };
  });

  await section("bulkInventoryRaw", async () => {
    const page = await client.get<{ meta?: { nextCursor?: string } }>("/v3/inventories", { limit: 50 });
    return { firstInventoryPageRawShape: shapeOf(page), inventoryNextCursor: page.meta?.nextCursor ?? null };
  });

  // The single-SKU endpoint is the fallback if the bulk one is unavailable.
  await section("skuInventoryRaw", async () => {
    if (firstSku === null) return { skuInventoryRawShape: null, skuInventoryNote: "no item SKU to look up" };
    const body = await client.get<unknown>("/v3/inventory", { sku: firstSku });
    return { skuInventorySku: firstSku, skuInventoryRawShape: shapeOf(body) };
  });

  await section("orders", async () => {
    const skippedOrders: { purchaseOrderId: string | null; message: string }[] = [];
    const read: WalmartOrder[] = [];
    for await (const order of fetchWalmartOrders(client, { start, end }, {
      onSkipped: (error: InstanceType<typeof WalmartShapeError>) => {
        skippedOrders.push({ purchaseOrderId: error.purchaseOrderId, message: error.message });
      },
    })) {
      read.push(order);
    }
    const multiQuantityLines = read
      .flatMap((order) => order.lines.map((line) => ({
        purchaseOrderId: order.purchaseOrderId,
        lineNumber: line.lineNumber,
        quantity: line.quantity,
        cancelledQuantity: line.cancelledQuantity,
        price: line.price,
      })))
      .filter((line) => line.quantity > 1)
      .slice(0, 5);
    return {
      orders: read.length,
      firstOrderMapped: read[0] ? mapWalmartOrder(read[0]) : null,
      multiQuantityLines,
      skippedOrders,
    };
  });

  await section("listings", async () => {
    const { listings, complete, inventorySource } = await fetchWalmartListings(client);
    return {
      listings: listings.length,
      listingsComplete: complete,
      inventorySource,
      firstListingMapped: listings[0] ? mapWalmartListing(listings[0]) : null,
      quantityPairs: (listings as WalmartListing[])
        .map((listing) => ({ sku: listing.sku, quantity: listing.quantity, availableQuantity: listing.availableQuantity }))
        .slice(0, 10),
    };
  });

  if (includeWfs) {
    await section("wfs", async () => {
      let count = 0;
      for await (const _order of fetchWalmartOrders(client, { start, end }, { shipNodeTypes: ["WFSFulfilled"] })) count += 1;
      return { wfsOrders: count };
    });
  }

  console.log(JSON.stringify(output, null, 2));
  if (Object.keys(output).some((key) => key.endsWith("Error"))) process.exitCode = 1;
}
