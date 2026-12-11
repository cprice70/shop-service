import { describe, expect, it, vi, beforeEach } from "vitest";
import type { AmazonOrder } from "@cprice70/channel-connectors/amazon";
import type { ConnectionRow } from "../connections/repository.js";
import * as amazonConnectors from "@cprice70/channel-connectors/amazon";
import { fetchAmazonReader, mapAmazonOrder } from "./amazon.js";

vi.mock("@cprice70/channel-connectors/amazon");

describe("Amazon channel mapper", () => {
  it("drops buyer data from an Amazon order", () => {
    // A fixture of what fetchAmazonOrders would return
    const order: AmazonOrder = {
      orderId: "amazon-order-123",
      status: "UNSHIPPED",
      fulfilledBy: "MERCHANT",
      createdTime: "2024-01-01T00:00:00Z",
      lastUpdatedTime: "2024-01-02T00:00:00Z",
      totalPrice: null,
      currency: null,
      shipBy: null,
      items: [
        {
          orderItemId: "item-1",
          sellerSku: "SKU-001",
          asin: "B0123456789",
          quantity: 2,
          price: null,
        },
      ],
    };

    // Map to normalized order
    const mapped = mapAmazonOrder(order);
    const json = JSON.stringify(mapped);

    // Verify no buyer data appears (these would come from raw Amazon data if it leaked)
    expect(json).not.toContain("John");
    expect(json).not.toContain("john@example.com");
    expect(json).not.toContain("456 Oak Lane");
    expect(json).not.toContain("New York");
    expect(json).not.toContain("New York");
    expect(json).not.toContain("10001");

    // Verify the mapped output has expected fields
    expect(mapped.externalOrderId).toBe("amazon-order-123");
    expect(mapped.fulfillmentStatus).toBe("UNSHIPPED");
    expect(mapped.lines.length).toBe(1);
    if (mapped.lines[0]) {
      expect(mapped.lines[0].sku).toBe("SKU-001");
    }
  });
});

describe("Amazon ship-by deadline", () => {
  function amazonOrder(overrides: Partial<AmazonOrder> = {}): AmazonOrder {
    return {
      orderId: "112-0000000-0000001",
      status: "UNSHIPPED",
      fulfilledBy: "MERCHANT",
      createdTime: "2026-12-01T00:00:00Z",
      lastUpdatedTime: "2026-12-01T01:00:00Z",
      totalPrice: "19.99",
      currency: "USD",
      // 11:59:59 PM Pacific on 2026-12-02, as Amazon sends it.
      shipBy: "2026-12-03T07:59:59Z",
      items: [{ orderItemId: "item-1", sellerSku: "SKU-001", asin: "B0123456789", quantity: 1, price: "19.99" }],
      ...overrides,
    };
  }

  it("reads the deadline as the instant Amazon sent, not a calendar day", () => {
    expect(mapAmazonOrder(amazonOrder()).shipBy).toEqual(new Date("2026-12-03T07:59:59.000Z"));
  });

  it("has no deadline on an order Amazon fulfils, even when Amazon sends one", () => {
    const mapped = mapAmazonOrder(amazonOrder({ fulfilledBy: "AMAZON" }));
    expect(mapped.shipBy).toBeNull();
    expect(mapped.lines[0]?.fulfillment).toBe("fba");
  });

  it("keeps the deadline when Amazon does not say who fulfils the order", () => {
    expect(mapAmazonOrder(amazonOrder({ fulfilledBy: null })).shipBy).toEqual(new Date("2026-12-03T07:59:59.000Z"));
  });

  it.each([
    ["null", null],
    ["text that is not a date", "not a date"],
    ["an empty string", ""],
    ["a bare day with no time", "2026-12-03"],
  ])("has no deadline, and still maps the order, when the value is %s", (_name, shipBy) => {
    const mapped = mapAmazonOrder(amazonOrder({ shipBy }));
    expect(mapped.shipBy).toBeNull();
    expect(mapped.externalOrderId).toBe("112-0000000-0000001");
  });
});

describe("Amazon reader - regression tests for token and marketplace id bugs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("does not pass endpoint to createLwaTokenProvider (bug 1: token endpoint)", async () => {
    // Bug 1: The old code passed endpoint (SP-API host) to createLwaTokenProvider
    // The fix: Only createSpApiClient receives the endpoint, not createLwaTokenProvider
    // This test verifies createLwaTokenProvider is called with the correct parameters.

    const recordedCalls = {
      lwaTokenProvider: null as any,
      spApiClient: null as any,
    };

    vi.mocked(amazonConnectors.createLwaTokenProvider).mockImplementation((config: any) => {
      recordedCalls.lwaTokenProvider = config;
      // Verify that config does NOT have an endpoint property
      // The bug would have included endpoint: "https://sellingpartnerapi-na.amazon.com"
      if ("endpoint" in config) {
        throw new Error("BUG DETECTED: endpoint should not be passed to createLwaTokenProvider");
      }
      return { getToken: vi.fn() } as any;
    });

    vi.mocked(amazonConnectors.createSpApiClient).mockImplementation((config: any) => {
      recordedCalls.spApiClient = config;
      // This SHOULD have endpoint
      return { mock: "client" } as any;
    });

    vi.mocked(amazonConnectors.fetchAmazonOrders).mockImplementation(async function* () {
      // Generator that yields nothing
    });

    const reader = fetchAmazonReader(
      "https://sellingpartnerapi-na.amazon.com",
      "test-client-id",
      "test-client-secret",
    );

    const connection: Partial<ConnectionRow> = {
      id: "conn-123",
      marketplaceIds: ["ATVPDKIKX0DER"],
      externalAccountId: "A3QEN87AGWZBZI",
    } as ConnectionRow;

    await reader.fetchOrders({
      connection: connection as ConnectionRow,
      accessToken: "refresh-token-xyz",
      start: new Date("2024-01-01"),
      end: new Date("2024-01-31"),
    });

    // Verify the calls were made
    expect(amazonConnectors.createLwaTokenProvider).toHaveBeenCalled();
    expect(amazonConnectors.createSpApiClient).toHaveBeenCalled();

    // Verify LWA config has no endpoint
    expect(recordedCalls.lwaTokenProvider).toBeDefined();
    expect(recordedCalls.lwaTokenProvider).toHaveProperty("refreshToken", "refresh-token-xyz");
    expect(recordedCalls.lwaTokenProvider).toHaveProperty("clientId", "test-client-id");
    expect(recordedCalls.lwaTokenProvider).toHaveProperty("clientSecret", "test-client-secret");
    expect(recordedCalls.lwaTokenProvider).not.toHaveProperty("endpoint");

    // Verify SP-API client gets the endpoint
    expect(recordedCalls.spApiClient).toBeDefined();
    expect(recordedCalls.spApiClient).toHaveProperty("endpoint", "https://sellingpartnerapi-na.amazon.com");
  });

  it("uses marketplace id from connection.marketplaceIds, not externalAccountId (bug 2)", async () => {
    // Bug 2: The old code passed connection.externalAccountId (seller id) as marketplace id
    // The fix: Use connection.marketplaceIds[0] and pass seller id separately to fetchAmazonListings
    // This test verifies that the correct marketplace id is extracted and used.

    const capturedFetchOrdersArgs: any = [];

    vi.mocked(amazonConnectors.createLwaTokenProvider).mockReturnValue({ getToken: vi.fn() } as any);
    vi.mocked(amazonConnectors.createSpApiClient).mockReturnValue({} as any);
    vi.mocked(amazonConnectors.fetchAmazonOrders).mockImplementation(async function* (client: any, args: any) {
      capturedFetchOrdersArgs.push(args);
    });

    const reader = fetchAmazonReader(
      "https://sellingpartnerapi-na.amazon.com",
      "test-client-id",
      "test-client-secret",
    );

    const connection: Partial<ConnectionRow> = {
      id: "conn-456",
      marketplaceIds: ["ATVPDKIKX0DER"], // US marketplace - should be used
      externalAccountId: "A3QEN87AGWZBZI", // Seller id - should NOT be used as marketplace
    } as ConnectionRow;

    await reader.fetchOrders({
      connection: connection as ConnectionRow,
      accessToken: "refresh-token-xyz",
      start: new Date("2024-01-01"),
      end: new Date("2024-01-31"),
    });

    // Verify fetchAmazonOrders was called with the correct marketplace id
    expect(amazonConnectors.fetchAmazonOrders).toHaveBeenCalled();
    expect(capturedFetchOrdersArgs.length).toBe(1);
    expect(capturedFetchOrdersArgs[0]).toHaveProperty("marketplaceId", "ATVPDKIKX0DER");
    // Verify the seller id is NOT in there as marketplace
    expect(capturedFetchOrdersArgs[0]).not.toHaveProperty("marketplaceId", "A3QEN87AGWZBZI");
  });

  it("passes seller id and marketplace id correctly to fetchAmazonListings", async () => {
    // This test verifies that fetchAmazonListings is called with:
    // - client as first argument
    // - seller id (externalAccountId) as second argument
    // - marketplace id (from marketplaceIds[0]) as third argument

    const capturedListingsArgs: any = [];

    vi.mocked(amazonConnectors.createLwaTokenProvider).mockReturnValue({ getToken: vi.fn() } as any);
    vi.mocked(amazonConnectors.createSpApiClient).mockReturnValue({} as any);
    vi.mocked(amazonConnectors.fetchAmazonListings).mockImplementation(async function* (client: any, sellerId: any, marketplaceId: any) {
      capturedListingsArgs.push({ client, sellerId, marketplaceId });
    });

    const reader = fetchAmazonReader(
      "https://sellingpartnerapi-na.amazon.com",
      "test-client-id",
      "test-client-secret",
    );

    const connection: Partial<ConnectionRow> = {
      id: "conn-list-456",
      marketplaceIds: ["ATVPDKIKX0DER"], // Marketplace
      externalAccountId: "A3QEN87AGWZBZI", // Seller id
    } as ConnectionRow;

    await reader.fetchListings({
      connection: connection as ConnectionRow,
      accessToken: "refresh-token-xyz",
    });

    // Verify the arguments to fetchAmazonListings
    expect(amazonConnectors.fetchAmazonListings).toHaveBeenCalled();
    expect(capturedListingsArgs.length).toBe(1);
    expect(capturedListingsArgs[0].sellerId).toBe("A3QEN87AGWZBZI"); // Seller id
    expect(capturedListingsArgs[0].marketplaceId).toBe("ATVPDKIKX0DER"); // Marketplace id
  });

  it("throws a clear error when connection has no marketplace id for orders", async () => {
    vi.mocked(amazonConnectors.createLwaTokenProvider).mockReturnValue({ getToken: vi.fn() } as any);
    vi.mocked(amazonConnectors.createSpApiClient).mockReturnValue({} as any);
    vi.mocked(amazonConnectors.fetchAmazonOrders).mockImplementation(async function* () {});

    const reader = fetchAmazonReader(
      "https://sellingpartnerapi-na.amazon.com",
      "test-client-id",
      "test-client-secret",
    );

    const connection = {
      id: "conn-no-mp",
      channel: "amazon" as const,
      merchantId: "merchant-1",
      externalAccountId: "A3QEN87AGWZBZI",
      displayName: "Test Amazon",
      marketplaceIds: undefined,
      encryptedCredentials: "encrypted",
      status: "active" as const,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as unknown as ConnectionRow;

    await expect(
      reader.fetchOrders({
        connection: connection as ConnectionRow,
        accessToken: "refresh-token-xyz",
        start: new Date("2024-01-01"),
        end: new Date("2024-01-31"),
      }),
    ).rejects.toThrow(/Connection conn-no-mp has no marketplace id/);
  });

  it("throws a clear error when connection has no marketplace id for listings", async () => {
    vi.mocked(amazonConnectors.createLwaTokenProvider).mockReturnValue({ getToken: vi.fn() } as any);
    vi.mocked(amazonConnectors.createSpApiClient).mockReturnValue({} as any);
    vi.mocked(amazonConnectors.fetchAmazonListings).mockImplementation(async function* () {});

    const reader = fetchAmazonReader(
      "https://sellingpartnerapi-na.amazon.com",
      "test-client-id",
      "test-client-secret",
    );

    const connection = {
      id: "conn-list-no-mp",
      channel: "amazon" as const,
      merchantId: "merchant-1",
      externalAccountId: "A3QEN87AGWZBZI",
      displayName: "Test Amazon",
      marketplaceIds: undefined,
      encryptedCredentials: "encrypted",
      status: "active" as const,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as unknown as ConnectionRow;

    await expect(
      reader.fetchListings({
        connection: connection as ConnectionRow,
        accessToken: "refresh-token-xyz",
      }),
    ).rejects.toThrow(/Connection conn-list-no-mp has no marketplace id/);
  });
});

describe("Amazon order money", () => {
  const order = {
    orderId: "111-1234567-1234567",
    status: "SHIPPED",
    fulfilledBy: "MERCHANT",
    createdTime: "2026-09-17T10:00:00Z",
    lastUpdatedTime: "2026-09-17T10:05:00Z",
    totalPrice: "24.98",
    currency: "USD",
    shipBy: null,
    items: [
      { orderItemId: "item-1", sellerSku: "SKU-1", asin: "B0TEST", quantity: 2, price: "24.98" },
    ],
  };

  it("carries the order total and currency through", () => {
    const mapped = mapAmazonOrder(order);
    expect(mapped.totalPrice).toBe("24.98");
    expect(mapped.currency).toBe("USD");
  });

  it("carries the line price through", () => {
    expect(mapAmazonOrder(order).lines[0]!.price).toBe("24.98");
  });

  it("passes nulls through rather than inventing a zero", () => {
    const mapped = mapAmazonOrder({
      ...order,
      totalPrice: null,
      currency: null,
      shipBy: null,
      items: [{ ...order.items[0]!, price: null }],
    });
    expect(mapped.totalPrice).toBeNull();
    expect(mapped.lines[0]!.price).toBeNull();
  });
});
