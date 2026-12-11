import {
  createShopifyAdminClient, createShopifyClientCredentialsTokenProvider, fetchShopifyOrders, fetchVariants,
  verifyShopifyConnection, ShopifyApiError, ShopifyClientCredentialsError,
} from "@cprice70/channel-connectors/shopify";
import { isMarketplaceOrder, mapShopifyOrder } from "../src/channels/shopify.js";
import { marketplaceOf } from "../src/channels/marketplace.js";

// Validated against the 2026-07 Admin schema.
const TIKTOK_DETAILS_QUERY = /* GraphQL */ `
  query ProbeTiktokOrders($query: String!) {
    orders(first: 10, query: $query, sortKey: CREATED_AT, reverse: true) {
      nodes {
        name
        sourceName
        sourceIdentifier
        tags
        customAttributes { key value }
        subtotalPriceSet { shopMoney { amount } }
        totalShippingPriceSet { shopMoney { amount } }
        totalTaxSet { shopMoney { amount } }
        totalDiscountsSet { shopMoney { amount } }
        totalPriceSet { shopMoney { amount } }
        currentTotalPriceSet { shopMoney { amount } }
        lineItems(first: 30) { nodes { sku quantity originalTotalSet { shopMoney { amount } } } }
      }
    }
  }
`;

function describeError(error: unknown): Record<string, unknown> {
  if (error instanceof ShopifyClientCredentialsError) return { error: error.message, reason: error.reason };
  if (error instanceof ShopifyApiError) return { error: error.message, status: error.status, code: error.code };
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
  const shop = flag("shop");
  const clientId = flag("client-id");
  const days = Number(flag("days") ?? "30");
  if (!shop || !clientId || !Number.isFinite(days) || days <= 0) {
    console.error("Usage: pbpaste | pnpm probe:shopify --shop <store>.myshopify.com --client-id <id> [--days 30]");
    process.exit(1);
  }

  const clientSecret = await readStdin();
  const tokens = createShopifyClientCredentialsTokenProvider({ shop, clientId, clientSecret });
  const client = createShopifyAdminClient({ shop, getAccessToken: () => tokens.getAccessToken() });
  const end = new Date(Date.now() - 2 * 60_000);
  const start = new Date(end.getTime() - days * 86_400_000);
  const output: Record<string, unknown> = { shop, window: { start, end } };

  // Each section records its own result or error, so one failure never hides the others' answers.
  async function section(name: string, run: () => Promise<Record<string, unknown>>): Promise<void> {
    try {
      Object.assign(output, await run());
    } catch (error) {
      output[`${name}Error`] = describeError(error);
    }
  }

  await section("verify", async () => ({ verified: await verifyShopifyConnection(client) }));

  await section("orders", async () => {
    const bySource: Record<string, number> = {};
    const samples: Record<string, unknown>[] = [];
    const tiktokSamples: Record<string, unknown>[] = [];
    let kept = 0;
    let skippedMarketplace = 0;
    const unreadable: unknown[] = [];

    for await (const order of fetchShopifyOrders(client, { start, end }, { onSkipped: (error) => unreadable.push({ externalOrderId: error.externalOrderId, message: error.message }) })) {
      const key = `${order.sourceName ?? "null"} | ${order.channelHandle ?? "null"}`;
      bySource[key] = (bySource[key] ?? 0) + 1;
      if (marketplaceOf(order) === "tiktok" && tiktokSamples.length < 5) {
        tiktokSamples.push({
          name: order.name, number: order.orderNumber, sourceIdentifier: order.sourceIdentifier,
          totalPrice: order.totalPrice, orderedAt: order.createdAt,
        });
      }
      if (isMarketplaceOrder(order)) {
        skippedMarketplace++;
        continue;
      }
      kept++;
      if (samples.length < 3) {
        const mapped = mapShopifyOrder(order);
        samples.push({
          name: order.name, orderNumber: mapped.orderNumber, externalOrderId: mapped.externalOrderId,
          totalPrice: mapped.totalPrice, currency: mapped.currency, orderedAt: mapped.orderedAt,
          lines: mapped.lines.map((line) => ({ sku: line.sku, quantity: line.quantity, price: line.price })),
        });
      }
    }
    return { orders: { bySourceAndChannel: bySource, kept, skippedMarketplace, unreadable, samples, tiktokSamples } };
  });

  // Where the TikTok app for Shopify keeps TikTok's own order ID (sourceIdentifier
  // is empty), and how the total breaks down. Tags can hold the buyer's name and
  // custom attribute values are free-form, so only the TikTok order ID tag and the
  // attribute keys are printed; the note is left out because buyers can write in it.
  await section("tiktokDetails", async () => {
    type Money = { shopMoney: { amount: string } };
    const data = await client.query<{
      orders: {
        nodes: {
          name: string; sourceName: string | null; sourceIdentifier: string | null; tags: string[];
          customAttributes: { key: string; value: string | null }[];
          subtotalPriceSet: Money; totalShippingPriceSet: Money; totalTaxSet: Money; totalDiscountsSet: Money;
          totalPriceSet: Money; currentTotalPriceSet: Money;
          lineItems: { nodes: { sku: string | null; quantity: number; originalTotalSet: Money }[] };
        }[];
      };
    }>(TIKTOK_DETAILS_QUERY, { query: `source_name:tiktok created_at:>='${start.toISOString()}'` });
    return {
      tiktokDetails: data.orders.nodes.map((order) => ({
        name: order.name,
        sourceName: order.sourceName,
        sourceIdentifier: order.sourceIdentifier,
        // Tags can carry the buyer's name (e.g. "Buyer:…"), so only the TikTok order ID tag is printed.
        tiktokOrderIdTags: order.tags.filter((tag) => tag.startsWith("TikTokOrderID:")),
        customAttributeKeys: order.customAttributes.map((attribute) => attribute.key),
        subtotal: order.subtotalPriceSet.shopMoney.amount,
        shipping: order.totalShippingPriceSet.shopMoney.amount,
        tax: order.totalTaxSet.shopMoney.amount,
        discounts: order.totalDiscountsSet.shopMoney.amount,
        total: order.totalPriceSet.shopMoney.amount,
        currentTotal: order.currentTotalPriceSet.shopMoney.amount,
        lines: order.lineItems.nodes.map((line) => ({ sku: line.sku, quantity: line.quantity, total: line.originalTotalSet.shopMoney.amount })),
      })),
    };
  });

  await section("listings", async () => {
    let variants = 0;
    let withoutSku = 0;
    let untracked = 0;
    for await (const variant of fetchVariants(client)) {
      variants++;
      if (!variant.sku) withoutSku++;
      if (!variant.tracked) untracked++;
    }
    return { listings: { variants, withoutSku, untracked } };
  });

  console.log(JSON.stringify(output, null, 2));
}
