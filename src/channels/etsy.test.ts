import { describe, expect, it } from "vitest";
import type { EtsyOrder } from "@cprice70/channel-connectors/etsy";
import { mapEtsyListing, mapEtsyOrder } from "./etsy.js";

describe("Etsy channel mapper", () => {
  it("drops buyer data from an Etsy order", () => {
    // A fixture of what Etsy normalizeReceipt would return
    // (already buyer-data-stripped by the connector)
    const order: EtsyOrder = {
      receiptId: "12345",
      status: "paid",
      action: "sale",
      createdAt: new Date("2024-01-01T00:00:00Z"),
      updatedAt: new Date("2024-01-02T00:00:00Z"),
      totalPrice: null,
      currency: null,
      shipBy: null,
      lines: [
        {
          transactionId: "txn-1",
          listingId: "list-1",
          productId: "prod-1",
          sku: "SKU-001",
          quantity: 1,
          price: null,
        },
      ],
    };

    // Map to normalized order
    const mapped = mapEtsyOrder(order);
    const json = JSON.stringify(mapped);

    // Verify no buyer data appears (these would come from raw Etsy data if it leaked)
    expect(json).not.toContain("Jane");
    expect(json).not.toContain("jane@example.com");
    expect(json).not.toContain("123 Main Street");
    expect(json).not.toContain("Chicago");
    expect(json).not.toContain("Illinois");
    expect(json).not.toContain("60601");
    expect(json).not.toContain("United States");

    // Verify the mapped output has expected fields
    expect(mapped.externalOrderId).toBe("12345");
    expect(mapped.lines.length).toBe(1);
    if (mapped.lines[0]) {
      expect(mapped.lines[0].lineId).toBe("txn-1");
    }
  });
});

describe("Etsy ship-by deadline", () => {
  const order: EtsyOrder = {
    receiptId: "1000000006",
    status: "Paid",
    action: "sale",
    createdAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date("2026-12-01T01:00:00Z"),
    totalPrice: "12.00",
    currency: "USD",
    // 11:59 PM Eastern on 2026-12-02, as Etsy sends it.
    shipBy: new Date("2026-12-03T04:59:00Z"),
    lines: [{ transactionId: "txn-1", listingId: "list-1", productId: "prod-1", sku: "SKU-001", quantity: 1, price: "12.00" }],
  };

  it("passes the deadline through as the same instant", () => {
    expect(mapEtsyOrder(order).shipBy?.toISOString()).toBe("2026-12-03T04:59:00.000Z");
  });

  it("has no deadline, and still maps the order, when Etsy gave none or an unreadable one", () => {
    expect(mapEtsyOrder({ ...order, shipBy: null }).shipBy).toBeNull();
    const mapped = mapEtsyOrder({ ...order, shipBy: new Date(NaN) });
    expect(mapped.shipBy).toBeNull();
    expect(mapped.externalOrderId).toBe("1000000006");
  });
});

describe("Etsy listing identity", () => {
  const variation = {
    listingId: "1000000005",
    productId: "10000000003",
    sku: "1604",
    title: "Sample stand",
    state: "active",
    quantity: 4,
    url: null,
  } as never;

  it("publishes the SKU and the product id separately", () => {
    const mapped = mapEtsyListing(variation);
    expect(mapped.externalSku).toBe("1604");
    expect(mapped.externalVariantId).toBe("10000000003");
  });

  it("keeps the empty SKU Etsy gives when a variation has none", () => {
    const mapped = mapEtsyListing({ ...(variation as object), sku: "" } as never);
    expect(mapped.externalSku).toBe("");
    expect(mapped.externalVariantId).toBe("10000000003");
  });
});

describe("Etsy order money", () => {
  const order = {
    receiptId: "3001",
    status: "paid",
    action: "sale" as const,
    createdAt: new Date("2026-09-17T10:00:00Z"),
    updatedAt: new Date("2026-09-17T10:05:00Z"),
    totalPrice: "24.98",
    currency: "USD",
    shipBy: null,
    lines: [
      { transactionId: "t1", listingId: "9001", productId: "2001", sku: "SKU-1", quantity: 2, price: "15.00" },
    ],
  };

  it("carries the order total and currency through", () => {
    const mapped = mapEtsyOrder(order);
    expect(mapped.totalPrice).toBe("24.98");
    expect(mapped.currency).toBe("USD");
  });

  it("carries the line price through", () => {
    expect(mapEtsyOrder(order).lines[0]!.price).toBe("15.00");
  });

  it("passes nulls through rather than inventing a zero", () => {
    const mapped = mapEtsyOrder({
      ...order,
      totalPrice: null,
      currency: null,
      shipBy: null,
      lines: [{ ...order.lines[0]!, price: null }],
    });
    expect(mapped.totalPrice).toBeNull();
    expect(mapped.currency).toBeNull();
    expect(mapped.lines[0]!.price).toBeNull();
  });
});
