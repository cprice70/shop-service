import { describe, expect, it, vi } from "vitest";
import type { WalmartListing, WalmartOrder, WalmartOrderLine } from "@cprice70/channel-connectors/walmart";
import type { ConnectionRow } from "../connections/repository.js";
import type { Config } from "../config.js";
import { walmartStrategy } from "../connections/strategies.js";
import { strategyFor } from "./index.js";
import { fetchWalmartReader, mapWalmartListing, mapWalmartOrder, parseWalmartCredentials } from "./walmart.js";

function line(overrides: Partial<WalmartOrderLine> = {}): WalmartOrderLine {
  return {
    lineNumber: "1",
    sku: "1722",
    productName: "Sample Eyeglass Holder (Black&Gold)",
    quantity: 1,
    price: "24.95",
    statuses: [{ status: "Shipped", quantity: 1 }],
    cancelled: false,
    cancelledQuantity: 0,
    statusDate: new Date("2026-09-20T10:00:00Z"),
    ...overrides,
  };
}

// A Walmart order as the seller sees it: order 200000000000485, $26.45.
function order(overrides: Partial<WalmartOrder> = {}): WalmartOrder {
  return {
    purchaseOrderId: "1000000000022",
    customerOrderId: "200000000000485",
    orderDate: new Date("2026-09-19T16:27:26Z"),
    updatedAt: new Date("2026-09-20T10:00:00Z"),
    shipNodeType: "SellerFulfilled",
    totalPrice: "26.45",
    currency: "USD",
    // 5 PM Eastern on 2026-09-21: Walmart's cutoff is an evening hour, not midnight.
    shipBy: new Date("2026-09-21T21:00:00Z"),
    lines: [line()],
    ...overrides,
  };
}

describe("mapWalmartOrder", () => {
  it("keys the order by PO number and shows the customer order number", () => {
    expect(mapWalmartOrder(order())).toEqual({
      externalOrderId: "1000000000022",
      orderNumber: "200000000000485",
      financialStatus: "paid",
      fulfillmentStatus: "fulfilled",
      totalPrice: "26.45",
      currency: "USD",
      orderedAt: new Date("2026-09-19T16:27:26Z"),
      updatedAt: new Date("2026-09-20T10:00:00Z"),
      cancelledAt: null,
      shipBy: new Date("2026-09-21T21:00:00Z"),
      lines: [
        {
          lineId: "1",
          sku: "1722",
          externalId: null,
          externalVariantId: null,
          quantity: 1,
          price: "24.95",
          title: "Sample Eyeglass Holder (Black&Gold)",
          action: "sale",
          fulfillment: "mfn",
        },
      ],
    });
  });

  it("keeps the ship-by cutoff as the exact instant, never rounded to a day", () => {
    const mapped = mapWalmartOrder(order({ shipBy: new Date("2026-12-03T04:00:00Z") })); // 11 PM Eastern
    expect(mapped.shipBy?.toISOString()).toBe("2026-12-03T04:00:00.000Z");
  });

  it("has no deadline, and still maps the order, when Walmart gave none or an unreadable one", () => {
    expect(mapWalmartOrder(order({ shipBy: null })).shipBy).toBeNull();
    const mapped = mapWalmartOrder(order({ shipBy: new Date(NaN) }));
    expect(mapped.shipBy).toBeNull();
    expect(mapped.externalOrderId).toBe("1000000000022");
  });

  it("marks Walmart-fulfilled (WFS) lines like FBA, and unknown ship nodes as unknown", () => {
    expect(mapWalmartOrder(order({ shipNodeType: "WFSFulfilled" })).lines[0]!.fulfillment).toBe("fba");
    expect(mapWalmartOrder(order({ shipNodeType: "3PLFulfilled" })).lines[0]!.fulfillment).toBe("mfn");
    expect(mapWalmartOrder(order({ shipNodeType: null })).lines[0]!.fulfillment).toBeNull();
  });

  it("cancels the order when every line is cancelled", () => {
    const mapped = mapWalmartOrder(order({
      lines: [line({ cancelled: true, cancelledQuantity: 1, statuses: [{ status: "Cancelled", quantity: 1 }] })],
    }));

    expect(mapped.fulfillmentStatus).toBe("cancelled");
    expect(mapped.cancelledAt).toEqual(new Date("2026-09-20T10:00:00Z"));
    expect(mapped.lines[0]!.action).toBe("cancel");
    expect(mapped.lines[0]!.quantity).toBe(1);
  });

  it("treats a line as cancelled when the net quantity is zero, even if cancelled is false", () => {
    const mapped = mapWalmartOrder(order({
      lines: [line({
        quantity: 1,
        cancelledQuantity: 1,
        cancelled: false,
        statuses: [{ status: "Cancelled", quantity: 1 }, { status: "Created", quantity: null }],
      })],
    }));

    expect(mapped.lines[0]!.action).toBe("cancel");
    expect(mapped.lines[0]!.quantity).toBe(1);
    // It's the only line, so the whole order reads cancelled too.
    expect(mapped.cancelledAt).toEqual(new Date("2026-09-20T10:00:00Z"));
  });

  it("treats a line as cancelled when the cancelled quantity exceeds what was ordered", () => {
    const mapped = mapWalmartOrder(order({
      lines: [line({ quantity: 2, cancelledQuantity: 3, cancelled: false, statuses: [{ status: "Cancelled", quantity: 3 }] })],
    }));

    expect(mapped.lines[0]!.action).toBe("cancel");
  });

  it("reports the most common open status when not everything has shipped", () => {
    const mapped = mapWalmartOrder(order({
      lines: [
        line({ lineNumber: "1", statuses: [{ status: "Acknowledged", quantity: 1 }] }),
        line({ lineNumber: "2", statuses: [{ status: "Acknowledged", quantity: 1 }] }),
        line({ lineNumber: "3", statuses: [{ status: "Created", quantity: 1 }] }),
      ],
    }));

    expect(mapped.fulfillmentStatus).toBe("acknowledged");
  });

  it("reports partially_fulfilled when some but not all open lines have shipped", () => {
    const mapped = mapWalmartOrder(order({
      lines: [
        line({ lineNumber: "1", statuses: [{ status: "Acknowledged", quantity: 1 }] }),
        line({ lineNumber: "2", statuses: [{ status: "Acknowledged", quantity: 1 }] }),
        line({ lineNumber: "3", statuses: [{ status: "Shipped", quantity: 1 }] }),
      ],
    }));

    expect(mapped.fulfillmentStatus).toBe("partially_fulfilled");
  });

  it("reports fulfilled when every open status is Shipped or Delivered", () => {
    const mapped = mapWalmartOrder(order({
      lines: [
        line({ lineNumber: "1", statuses: [{ status: "Delivered", quantity: 1 }] }),
        line({ lineNumber: "2", statuses: [{ status: "Shipped", quantity: 1 }] }),
      ],
    }));

    expect(mapped.fulfillmentStatus).toBe("fulfilled");
  });

  it("reports null fulfilment when an open line has no statuses", () => {
    const mapped = mapWalmartOrder(order({ lines: [line({ statuses: [] })] }));

    expect(mapped.fulfillmentStatus).toBeNull();
  });

  it("reports null fulfilment for an order with no lines", () => {
    const mapped = mapWalmartOrder(order({ lines: [] }));

    expect(mapped.fulfillmentStatus).toBeNull();
  });

  it("breaks a tie between statuses by first seen", () => {
    const mapped = mapWalmartOrder(order({
      lines: [
        line({ lineNumber: "1", statuses: [{ status: "Created", quantity: 1 }] }),
        line({ lineNumber: "2", statuses: [{ status: "Acknowledged", quantity: 1 }] }),
      ],
    }));

    expect(mapped.fulfillmentStatus).toBe("created");
  });

  it("ignores cancelled lines when deciding fulfilment", () => {
    const mapped = mapWalmartOrder(order({
      lines: [
        line({ lineNumber: "1" }),
        line({ lineNumber: "2", cancelled: true, cancelledQuantity: 1, statuses: [{ status: "Cancelled", quantity: 1 }] }),
      ],
    }));

    expect(mapped.fulfillmentStatus).toBe("fulfilled");
    expect(mapped.cancelledAt).toBeNull();
  });

  it("sells the remaining quantity on a partly cancelled line", () => {
    const mapped = mapWalmartOrder(order({
      lines: [
        line({
          quantity: 2,
          cancelledQuantity: 1,
          cancelled: false,
          statuses: [{ status: "Shipped", quantity: 1 }, { status: "Cancelled", quantity: 1 }],
        }),
      ],
    }));

    expect(mapped.lines[0]!.quantity).toBe(1);
    expect(mapped.lines[0]!.action).toBe("sale");
    // The price is the full PRODUCT charge for the line. Whether Walmart nets
    // out the cancelled unit's charge is unverified until compared against
    // production.
    expect(mapped.lines[0]!.price).toBe("24.95");
  });
});

describe("mapWalmartListing", () => {
  it("uses the SKU as both halves of the listing identity", () => {
    const listing: WalmartListing = {
      sku: "1722",
      wpid: "5XJ0Q1N8KJ3P",
      gtin: "00012345678905",
      upc: null,
      productName: "Sample Eyeglass Holder (Black&Gold)",
      publishedStatus: "PUBLISHED",
      lifecycleStatus: "ACTIVE",
      quantity: 7,
      availableQuantity: 7,
    };

    expect(mapWalmartListing(listing)).toEqual({
      externalSku: "1722",
      externalVariantId: "1722",
      externalId: "5XJ0Q1N8KJ3P",
      title: "Sample Eyeglass Holder (Black&Gold)",
      barcode: "00012345678905",
      status: "PUBLISHED",
      quantity: 7,
      fulfillmentType: null,
    });
  });

  it("falls back to the UPC for the barcode", () => {
    const listing: WalmartListing = {
      sku: "1723", wpid: null, gtin: null, upc: "012345678905", productName: null,
      publishedStatus: null, lifecycleStatus: null, quantity: null, availableQuantity: null,
    };

    expect(mapWalmartListing(listing).barcode).toBe("012345678905");
  });

  // A subscriber treats only "PUBLISHED" as live, so a retired item must not
  // surface as PUBLISHED just because Walmart still reports that publishedStatus.
  it("reports the lifecycle status when the listing isn't active, even if published", () => {
    const listing: WalmartListing = {
      sku: "1724", wpid: null, gtin: null, upc: null, productName: null,
      publishedStatus: "PUBLISHED", lifecycleStatus: "RETIRED", quantity: null, availableQuantity: null,
    };

    expect(mapWalmartListing(listing).status).toBe("RETIRED");
  });

  it("falls back to publishedStatus when lifecycleStatus is null", () => {
    const listing: WalmartListing = {
      sku: "1725", wpid: null, gtin: null, upc: null, productName: null,
      publishedStatus: "PUBLISHED", lifecycleStatus: null, quantity: null, availableQuantity: null,
    };

    expect(mapWalmartListing(listing).status).toBe("PUBLISHED");
  });
});

describe("parseWalmartCredentials", () => {
  it("accepts the stored shape", () => {
    const credentials = { clientId: "c", clientSecret: "s", environment: "production" };
    expect(parseWalmartCredentials(JSON.stringify(credentials))).toEqual(credentials);
  });

  it("accepts sandbox as an environment", () => {
    const credentials = { clientId: "c", clientSecret: "s", environment: "sandbox" };
    expect(parseWalmartCredentials(JSON.stringify(credentials))).toEqual(credentials);
  });

  it("rejects anything else", () => {
    expect(() => parseWalmartCredentials(JSON.stringify({ clientId: "c", clientSecret: "", environment: "production" }))).toThrow(/malformed/);
    expect(() => parseWalmartCredentials(JSON.stringify({ clientId: "c", clientSecret: "s", environment: "staging" }))).toThrow(/malformed/);
  });

  const MALFORMED_MESSAGE = "Stored Walmart credentials are malformed.";

  it("rejects non-JSON input without leaking it into the error message", () => {
    const input = "clientSecret-abc";
    try {
      parseWalmartCredentials(input);
      expect.unreachable("expected parseWalmartCredentials to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(MALFORMED_MESSAGE);
      expect((error as Error).message).not.toContain(input);
      expect((error as Error).cause).toBeUndefined();
    }
  });

  it("rejects JSON null", () => {
    expect(() => parseWalmartCredentials("null")).toThrow(MALFORMED_MESSAGE);
  });

  it("rejects a value missing a required field", () => {
    expect(() => parseWalmartCredentials(JSON.stringify({ clientId: "c" }))).toThrow(MALFORMED_MESSAGE);
  });
});

const storedCredentials = JSON.stringify({ clientId: "c", clientSecret: "s", environment: "sandbox" });

function walmartFetch(routes: Record<string, () => Response>) {
  return vi.fn(async (url: string | URL | Request, _init?: RequestInit) => {
    const route = routes[new URL(String(url)).pathname];
    if (route) return route();
    // An unrouted path stands in for Walmart's "nothing here" 404, which only
    // counts as that when the body carries one of Walmart's own NOT_FOUND
    // codes; a bare 404 is a real error to the connectors package.
    return Response.json(
      { errors: { error: [{ code: "CONTENT_NOT_FOUND.GMP_ITEM_API", description: "Not found" }] } },
      { status: 404 },
    );
  });
}

describe("fetchWalmartReader", () => {
  it("mints a token from the stored credentials and maps the orders it pulls", async () => {
    const fetch = walmartFetch({
      "/v3/token": () => Response.json({ access_token: "tok", expires_in: 900 }),
      "/v3/orders": () => Response.json({
        list: {
          meta: { totalCount: 1 },
          elements: {
            order: [{
              purchaseOrderId: "1000000000022",
              customerOrderId: "200000000000485",
              orderDate: 1758299246000,
              orderLines: {
                orderLine: [{
                  lineNumber: "1",
                  item: { productName: "Sample Eyeglass Holder (Black&Gold)", sku: "1722" },
                  charges: { charge: [{ chargeType: "PRODUCT", chargeAmount: { currency: "USD", amount: 24.95 }, tax: { taxAmount: { currency: "USD", amount: 1.5 } } }] },
                  orderLineQuantity: { amount: "1" },
                  statusDate: 1758390000000,
                  orderLineStatuses: { orderLineStatus: [{ status: "Shipped", statusQuantity: { amount: "1" } }] },
                }],
              },
              shipNode: { type: "SellerFulfilled" },
            }],
          },
        },
      }),
    });

    const orders = await fetchWalmartReader(fetch).fetchOrders({
      connection: {} as ConnectionRow,
      accessToken: storedCredentials,
      start: new Date("2026-09-19T00:00:00Z"),
      end: new Date("2026-09-20T00:00:00Z"),
    });

    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({ externalOrderId: "1000000000022", orderNumber: "200000000000485", totalPrice: "26.45" });
    expect(String(fetch.mock.calls[0]![0])).toBe("https://sandbox.walmartapis.com/v3/token");
  });

  it("skips an order Walmart returned unreadable, warns once, and keeps the rest", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetch = walmartFetch({
      "/v3/token": () => Response.json({ access_token: "tok", expires_in: 900 }),
      "/v3/orders": () => Response.json({
        list: {
          meta: { totalCount: 2 },
          elements: {
            order: [
              {
                purchaseOrderId: "1000000000022",
                customerOrderId: "200000000000485",
                orderDate: 1758299246000,
                orderLines: {
                  orderLine: [{
                    lineNumber: "1",
                    item: { productName: "Sample Eyeglass Holder (Black&Gold)", sku: "1722" },
                    charges: { charge: [{ chargeType: "PRODUCT", chargeAmount: { currency: "USD", amount: 24.95 } }] },
                    orderLineQuantity: { amount: "1" },
                    statusDate: 1758390000000,
                    orderLineStatuses: { orderLineStatus: [{ status: "Shipped", statusQuantity: { amount: "1" } }] },
                  }],
                },
                shipNode: { type: "SellerFulfilled" },
              },
              {
                // No purchaseOrderId: normalizeWalmartOrder can't read this one.
                customerOrderId: "200000000000486",
                orderDate: 1758299246000,
                orderLines: { orderLine: [] },
                shipNode: { type: "SellerFulfilled" },
              },
            ],
          },
        },
      }),
    });

    const orders = await fetchWalmartReader(fetch).fetchOrders({
      connection: {} as ConnectionRow,
      accessToken: storedCredentials,
      start: new Date("2026-09-19T00:00:00Z"),
      end: new Date("2026-09-20T00:00:00Z"),
    });

    expect(orders).toHaveLength(1);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith("Skipping unreadable Walmart order", {
      purchaseOrderId: null,
      message: expect.stringContaining("without a purchaseOrderId"),
    });

    warn.mockRestore();
  });

  it("returns no listings for an account Walmart has nothing for", async () => {
    const fetch = walmartFetch({ "/v3/token": () => Response.json({ access_token: "tok", expires_in: 900 }) });

    await expect(fetchWalmartReader(fetch).fetchListings({ connection: {} as ConnectionRow, accessToken: storedCredentials }))
      .resolves.toEqual({ listings: [], complete: true });
  });
});

describe("walmartStrategy", () => {
  it("hands the reader the stored credentials and never refreshes", () => {
    const strategy = walmartStrategy();
    const credentials = strategy.parse(storedCredentials);

    expect(JSON.parse(strategy.accessToken(credentials))).toEqual(JSON.parse(storedCredentials));
    expect(strategy.needsRefresh(credentials)).toBe(false);
    expect(strategy.isRevoked(new Error("anything"))).toBe(false);
  });

  it("is what strategyFor returns for walmart, with no app configuration", () => {
    const strategy = strategyFor("walmart", {} as Config);

    expect(strategy.needsRefresh(strategy.parse(storedCredentials))).toBe(false);
  });
});
