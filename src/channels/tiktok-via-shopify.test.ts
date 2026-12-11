import { describe, expect, it, vi } from "vitest";
import type { ShopifyOrder } from "@cprice70/channel-connectors/shopify";
import type { Config } from "../config.js";
import type { ConnectionRow } from "../connections/repository.js";
import { RevokedGrantError } from "../connections/token.js";
import { channelReaders, strategyFor } from "./index.js";
import { fetchTiktokViaShopifyReader, mapTiktokOrder } from "./tiktok-via-shopify.js";

function shopifyOrder(overrides: Partial<ShopifyOrder> = {}): ShopifyOrder {
  return {
    externalOrderId: "2000000000999",
    orderNumber: "1902",
    name: "#1902",
    sourceName: "tiktok",
    sourceIdentifier: null,
    tags: ["Buyer:Jane Buyer", "Shipped by TikTok", "TikTokOrderID:577000000000000001"],
    channelHandle: "tiktok",
    financialStatus: "PAID",
    fulfillmentStatus: "FULFILLED",
    totalPrice: "18.50",
    currency: "USD",
    createdAt: new Date("2026-09-20T15:00:00Z"),
    updatedAt: new Date("2026-09-21T09:30:00Z"),
    cancelledAt: null,
    lines: [
      {
        lineId: "gid://shopify/LineItem/9101",
        sku: "4Q-9VWA-SVVI",
        title: "Widget",
        quantity: 1,
        price: "16.99",
        externalVariantId: "gid://shopify/ProductVariant/7101",
        externalProductId: "gid://shopify/Product/6101",
      },
    ],
    ...overrides,
  };
}

describe("mapTiktokOrder", () => {
  it("numbers the order with the TikTokOrderID tag and keeps Shopify's ID as the external ID", () => {
    const mapped = mapTiktokOrder(shopifyOrder());

    expect(mapped).toMatchObject({ externalOrderId: "2000000000999", orderNumber: "577000000000000001", totalPrice: "18.50" });
    expect(mapped.lines[0]).toMatchObject({ sku: "4Q-9VWA-SVVI", quantity: 1, price: "16.99", action: "sale" });
  });

  it("has no ship-by deadline: TikTok's is not on the Shopify order", () => {
    expect(mapTiktokOrder(shopifyOrder())).toHaveProperty("shipBy", null);
  });

  it("never carries the order's tags, which can hold the buyer's name", () => {
    expect(JSON.stringify(mapTiktokOrder(shopifyOrder()))).not.toContain("Jane Buyer");
  });

  it("uses sourceIdentifier when there is no TikTokOrderID tag", () => {
    expect(mapTiktokOrder(shopifyOrder({ tags: [], sourceIdentifier: "577000000000000009" })).orderNumber).toBe("577000000000000009");
  });

  it("falls back to the Shopify number, with a warning, when Shopify has no TikTok ID", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    expect(mapTiktokOrder(shopifyOrder({ tags: ["TikTokOrderID:  "], sourceIdentifier: null })).orderNumber).toBe("1902");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("no TikTok order ID"), expect.objectContaining({ externalOrderId: "2000000000999" }));
    warn.mockRestore();
  });
});

describe("fetchTiktokViaShopifyReader", () => {
  const connection = { id: "conn-tt", externalAccountId: "acme-goods.myshopify.com" } as ConnectionRow;
  const accessToken = JSON.stringify({ clientId: "client", clientSecret: "secret" });
  const window = { start: new Date("2026-09-20T00:00:00Z"), end: new Date("2026-09-21T00:00:00Z") };

  const raw = (overrides: Record<string, unknown>) => ({
    id: "gid://shopify/Order/1", legacyResourceId: "1", name: "#1001", number: 1001, sourceName: "web", sourceIdentifier: null, tags: [],
    createdAt: "2026-09-20T15:00:00Z", updatedAt: "2026-09-21T09:30:00Z", cancelledAt: null,
    displayFinancialStatus: "PAID", displayFulfillmentStatus: "FULFILLED",
    totalPriceSet: { shopMoney: { amount: "10.00", currencyCode: "USD" } },
    channelInformation: { channelDefinition: { handle: "online_store", channelName: "Online Store" } },
    lineItems: { nodes: [], pageInfo: { hasNextPage: false } },
    ...overrides,
  });

  function fakeShopify(orderNodes: unknown[]) {
    return vi.fn(async (url: string | URL | Request, _init?: RequestInit) => {
      if (String(url).endsWith("/admin/oauth/access_token")) return Response.json({ access_token: "shpat_1", expires_in: 86399 });
      return Response.json({ data: { orders: { nodes: orderNodes, pageInfo: { hasNextPage: false, endCursor: null } } } });
    });
  }

  it("keeps only TikTok orders", async () => {
    const reader = fetchTiktokViaShopifyReader(fakeShopify([
      raw({ legacyResourceId: "1" }),
      raw({ legacyResourceId: "2", sourceName: "amazon", channelInformation: { channelDefinition: { handle: "amazon", channelName: "Amazon" } } }),
      raw({ legacyResourceId: "3", sourceName: "tiktok", tags: ["Buyer:Jane Buyer", "TikTokOrderID:577000000000000003"], channelInformation: { channelDefinition: { handle: "tiktok", channelName: "TikTok" } } }),
    ]));

    const orders = await reader.fetchOrders({ connection, accessToken, ...window });

    expect(orders.map((order) => [order.externalOrderId, order.orderNumber])).toEqual([["3", "577000000000000003"]]);
  });

  it("reads no listings, and never claims the read was complete", async () => {
    const fetch = fakeShopify([]);
    const reader = fetchTiktokViaShopifyReader(fetch);

    await expect(reader.fetchListings({ connection, accessToken })).resolves.toEqual({ listings: [], complete: false });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("turns a rejected app into RevokedGrantError", async () => {
    const reader = fetchTiktokViaShopifyReader(vi.fn(async () => Response.json({ error: "shop_not_permitted" }, { status: 400 })));

    await expect(reader.fetchOrders({ connection, accessToken, ...window })).rejects.toBeInstanceOf(RevokedGrantError);
  });
});

describe("tiktok wiring", () => {
  it("has a reader and uses the Shopify app's client credentials strategy", () => {
    expect(channelReaders({} as Config).tiktok).toBeDefined();
    const strategy = strategyFor("tiktok", {} as Config, "acme-goods.myshopify.com");
    const credentials = strategy.parse(JSON.stringify({ clientId: "client", clientSecret: "secret" }));
    expect(strategy.needsRefresh(credentials)).toBe(false);
  });
});
