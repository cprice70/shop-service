import { describe, expect, it } from "vitest";
import { shapeOf } from "./probe-walmart.js";

describe("shapeOf", () => {
  it("keeps keys and replaces every value with its type", () => {
    const raw = {
      purchaseOrderId: "1000000000022",
      shippingInfo: { postalAddress: { name: "Jane Buyer" } },
      orderLines: { orderLine: [{ lineNumber: "1", charges: { charge: [{ chargeAmount: { amount: 24.95 } }] } }, { lineNumber: "2" }] },
      shipNode: null,
    };

    expect(shapeOf(raw)).toEqual({
      purchaseOrderId: "string",
      shippingInfo: { postalAddress: { name: "string" } },
      orderLines: { orderLine: [{ lineNumber: "string", charges: { charge: [{ chargeAmount: { amount: "number" } }] } }] },
      shipNode: "null",
    });
    expect(JSON.stringify(shapeOf(raw))).not.toContain("Jane");
  });

  it("keeps only the first element's shape for an array of two objects", () => {
    const raw = [
      { id: "1", name: "First" },
      { id: 2, extra: true },
    ];

    expect(shapeOf(raw)).toEqual([{ id: "string", name: "string" }]);
  });
});
