import { describe, expect, it, vi } from "vitest";
import type { Config } from "../config.js";
import type { ShopifyOrder, ShopifyVariant } from "@cprice70/channel-connectors/shopify";
import { RevokedGrantError } from "../connections/token.js";
import type { ConnectionRow } from "../connections/repository.js";
import { strategyFor } from "./index.js";
import { fetchShopifyReader, isMarketplaceOrder, mapShopifyListing, mapShopifyOrder, parseShopifyCredentials } from "./shopify.js";

const stored = JSON.stringify({ clientId: "client", clientSecret: "secret" });

describe("parseShopifyCredentials", () => {
  it("reads a client ID and secret", () => {
    expect(parseShopifyCredentials(stored)).toEqual({ clientId: "client", clientSecret: "secret" });
  });

  it.each([
    ["not JSON", "{"],
    ["an OAuth token set imported from ShopSync", JSON.stringify({ accessToken: "shpat_old" })],
    ["an empty secret", JSON.stringify({ clientId: "client", clientSecret: "" })],
    ["an array", "[]"],
  ])("refuses %s without echoing it", (_label, raw) => {
    expect(() => parseShopifyCredentials(raw)).toThrow("Stored Shopify credentials are malformed.");
  });
});

describe("strategyFor shopify", () => {
  it("needs no app-level Shopify config and never refreshes", () => {
    const strategy = strategyFor("shopify", {} as Config, "acme-goods.myshopify.com");
    const credentials = strategy.parse(stored);

    expect(strategy.needsRefresh(credentials)).toBe(false);
    expect(JSON.parse(strategy.accessToken(credentials))).toEqual({ clientId: "client", clientSecret: "secret" });
  });
});

function shopifyOrder(overrides: Partial<ShopifyOrder> = {}): ShopifyOrder {
  return {
    externalOrderId: "5550001",
    orderNumber: "1042",
    name: "#1042",
    sourceName: "web",
    sourceIdentifier: null,
    tags: [],
    channelHandle: "online_store",
    financialStatus: "PAID",
    fulfillmentStatus: "FULFILLED",
    totalPrice: "54.90",
    currency: "USD",
    createdAt: new Date("2026-09-20T15:00:00Z"),
    updatedAt: new Date("2026-09-21T09:30:00Z"),
    cancelledAt: null,
    lines: [
      {
        lineId: "gid://shopify/LineItem/9001",
        sku: "SMP-1",
        title: "Sample Eyeglass Holder",
        quantity: 2,
        price: "49.90",
        externalVariantId: "gid://shopify/ProductVariant/7001",
        externalProductId: "gid://shopify/Product/6001",
      },
    ],
    ...overrides,
  };
}

describe("mapShopifyOrder", () => {
  it("maps to NormalizedOrder with the number, not the display name", () => {
    expect(mapShopifyOrder(shopifyOrder())).toEqual({
      externalOrderId: "5550001",
      orderNumber: "1042",
      financialStatus: "PAID",
      fulfillmentStatus: "FULFILLED",
      totalPrice: "54.90",
      currency: "USD",
      orderedAt: new Date("2026-09-20T15:00:00Z"),
      updatedAt: new Date("2026-09-21T09:30:00Z"),
      cancelledAt: null,
      shipBy: null,
      lines: [
        {
          lineId: "gid://shopify/LineItem/9001",
          sku: "SMP-1",
          externalId: "gid://shopify/Product/6001",
          externalVariantId: "gid://shopify/ProductVariant/7001",
          quantity: 2,
          price: "49.90",
          title: "Sample Eyeglass Holder",
          action: "sale",
          fulfillment: "mfn",
        },
      ],
    });
  });

  it("marks every line cancelled on a cancelled order", () => {
    const mapped = mapShopifyOrder(shopifyOrder({ cancelledAt: new Date("2026-09-21T10:00:00Z") }));

    expect(mapped.cancelledAt).toEqual(new Date("2026-09-21T10:00:00Z"));
    expect(mapped.lines.every((line) => line.action === "cancel")).toBe(true);
  });
});

describe("isMarketplaceOrder", () => {
  it.each([
    ["amazon", null],
    ["Etsy Marketplace Integration", null],
    ["web", "walmart"],
    ["tiktok_shop", "tiktok"],
  ])("skips sourceName %s / channel %s", (sourceName, channelHandle) => {
    expect(isMarketplaceOrder(shopifyOrder({ sourceName, channelHandle }))).toBe(true);
  });

  it.each([
    ["web", "online_store"],
    ["pos", "point_of_sale"],
    ["shopify_draft_order", null],
    [null, null],
  ])("keeps sourceName %s / channel %s", (sourceName, channelHandle) => {
    expect(isMarketplaceOrder(shopifyOrder({ sourceName, channelHandle }))).toBe(false);
  });
});

describe("mapShopifyListing", () => {
  const variant: ShopifyVariant = {
    externalVariantId: "gid://shopify/ProductVariant/12345",
    externalProductId: "gid://shopify/Product/67890",
    externalInventoryItemId: "gid://shopify/InventoryItem/11111",
    sku: "VAR-SKU-001",
    barcode: "5901234123457",
    title: "Blue Large",
    productStatus: "ACTIVE",
    tracked: true,
    stock: [{ externalLocationId: "gid://shopify/Location/1", available: 10 }, { externalLocationId: "gid://shopify/Location/2", available: 3 }],
  };

  it("sums available stock across locations for a tracked variant", () => {
    expect(mapShopifyListing(variant)).toMatchObject({ externalSku: "VAR-SKU-001", quantity: 13, status: "ACTIVE" });
  });

  it("reports no quantity for an untracked variant", () => {
    expect(mapShopifyListing({ ...variant, tracked: false }).quantity).toBeNull();
  });
});

describe("fetchShopifyReader", () => {
  const connection = { id: "conn-1", externalAccountId: "acme-goods.myshopify.com" } as ConnectionRow;
  const accessToken = JSON.stringify({ clientId: "client", clientSecret: "secret" });
  const window = { start: new Date("2026-09-20T00:00:00Z"), end: new Date("2026-09-21T00:00:00Z") };

  function fakeShopify(orderNodes: unknown[]) {
    return vi.fn(async (url: string | URL | Request, _init?: RequestInit) => {
      if (String(url).endsWith("/admin/oauth/access_token")) {
        return Response.json({ access_token: "shpat_1", scope: "read_orders", expires_in: 86399 });
      }
      return Response.json({ data: { orders: { nodes: orderNodes, pageInfo: { hasNextPage: false, endCursor: null } } } });
    });
  }

  const rawWebOrder = {
    id: "gid://shopify/Order/5550001", legacyResourceId: "5550001", name: "#1042", number: 1042, sourceName: "web",
    createdAt: "2026-09-20T15:00:00Z", updatedAt: "2026-09-21T09:30:00Z", cancelledAt: null,
    displayFinancialStatus: "PAID", displayFulfillmentStatus: "FULFILLED",
    totalPriceSet: { shopMoney: { amount: "54.90", currencyCode: "USD" } },
    channelInformation: { channelDefinition: { handle: "online_store", channelName: "Online Store" } },
    lineItems: { nodes: [], pageInfo: { hasNextPage: false } },
  };

  it("mints a token from the stored credentials and drops marketplace orders", async () => {
    const fetch = fakeShopify([rawWebOrder, { ...rawWebOrder, legacyResourceId: "5550002", number: 1043, sourceName: "amazon" }]);
    const reader = fetchShopifyReader(fetch);

    const orders = await reader.fetchOrders({ connection, accessToken, ...window });

    expect(orders.map((order) => order.orderNumber)).toEqual(["1042"]);
    const graphqlCall = fetch.mock.calls.find(([url]) => String(url).endsWith("/graphql.json"))!;
    expect((graphqlCall[1]!.headers as Record<string, string>)["x-shopify-access-token"]).toBe("shpat_1");
  });

  it("turns a rejected app into RevokedGrantError so the job opens an auth issue", async () => {
    const fetch = vi.fn(async () => Response.json({ error: "shop_not_permitted" }, { status: 400 }));
    const reader = fetchShopifyReader(fetch);

    await expect(reader.fetchOrders({ connection, accessToken, ...window })).rejects.toBeInstanceOf(RevokedGrantError);
  });

  it("turns a missing scope into RevokedGrantError", async () => {
    const fetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url).endsWith("/admin/oauth/access_token")) return Response.json({ access_token: "shpat_1", expires_in: 86399 });
      return Response.json({ errors: [{ message: "Access denied for orders field.", extensions: { code: "ACCESS_DENIED" } }] });
    });
    const reader = fetchShopifyReader(fetch);

    await expect(reader.fetchOrders({ connection, accessToken, ...window })).rejects.toBeInstanceOf(RevokedGrantError);
  });
});
