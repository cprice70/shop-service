import { describe, expect, it } from "vitest";
import { compareInventories, parseProbeArgs, quantitiesFor, type ProbeInventory } from "./probe-etsy-inventory.js";

const inventory = (products: { id: number; sku: string; size: number; quantity: number }[]): ProbeInventory => ({
  products: products.map((p) => ({
    product_id: p.id,
    sku: p.sku,
    property_values: [{ property_id: 100, value_ids: [p.size] }],
    offerings: [{ quantity: p.quantity }],
  })),
});

describe("compareInventories", () => {
  it("reports every product id as unchanged when Etsy kept them", () => {
    const before = inventory([{ id: 11, sku: "A", size: 1, quantity: 2 }, { id: 12, sku: "B", size: 2, quantity: 0 }]);
    expect(compareInventories(before, before)).toEqual({ products: 2, idChanges: [], quantityChanges: [], missing: [], added: [] });
  });

  it("pairs variations by SKU and options, and reports new product ids", () => {
    const before = inventory([{ id: 11, sku: "A", size: 1, quantity: 2 }, { id: 12, sku: "B", size: 2, quantity: 0 }]);
    const after = inventory([{ id: 12, sku: "B", size: 2, quantity: 0 }, { id: 99, sku: "A", size: 1, quantity: 2 }]);
    expect(compareInventories(before, after)).toEqual({
      products: 2,
      idChanges: [{ variation: "A | 100:1", before: "11", after: "99" }],
      quantityChanges: [],
      missing: [],
      added: [],
    });
  });

  it("tells variations without a SKU apart by their options, and flags quantity changes and lost or new variations", () => {
    const before = inventory([{ id: 11, sku: "", size: 1, quantity: 2 }, { id: 12, sku: "", size: 2, quantity: 5 }]);
    const after = inventory([{ id: 11, sku: "", size: 1, quantity: 3 }, { id: 13, sku: "", size: 3, quantity: 1 }]);
    expect(compareInventories(before, after)).toEqual({
      products: 2,
      idChanges: [],
      quantityChanges: [{ variation: "(no sku) | 100:1", before: 2, after: 3 }],
      missing: ["(no sku) | 100:2"],
      added: ["(no sku) | 100:3"],
    });
  });

  it("ignores deleted products", () => {
    const before = inventory([{ id: 11, sku: "A", size: 1, quantity: 2 }]);
    const after: ProbeInventory = { products: [...before.products!, { product_id: 50, sku: "A", is_deleted: true, property_values: [{ property_id: 100, value_ids: [1] }] }] };
    expect(compareInventories(before, after).idChanges).toEqual([]);
  });
});

describe("parseProbeArgs", () => {
  it("reads a listing id alone as a read", () => {
    expect(parseProbeArgs(["1000000004"])).toEqual({ ok: true, listingId: "1000000004", mode: { kind: "read" } });
  });

  it("reads --rewrite as writing the inventory back unchanged", () => {
    expect(parseProbeArgs(["1000000004", "--rewrite"])).toEqual({ ok: true, listingId: "1000000004", mode: { kind: "rewrite" } });
  });

  it("reads --quantity as setting every variation, or one with --product", () => {
    expect(parseProbeArgs(["1000000004", "--quantity", "14"])).toEqual({ ok: true, listingId: "1000000004", mode: { kind: "set", quantity: 14 } });
    expect(parseProbeArgs(["1000000004", "--quantity", "0", "--product", "10000000002"])).toEqual({
      ok: true,
      listingId: "1000000004",
      mode: { kind: "set", quantity: 0, productId: "10000000002" },
    });
  });

  it("refuses a missing listing id, a bad quantity, and --product without --quantity", () => {
    expect(parseProbeArgs([]).ok).toBe(false);
    expect(parseProbeArgs(["abc"]).ok).toBe(false);
    expect(parseProbeArgs(["1000000004", "--quantity"]).ok).toBe(false);
    expect(parseProbeArgs(["1000000004", "--quantity", "-1"]).ok).toBe(false);
    expect(parseProbeArgs(["1000000004", "--quantity", "2.5"]).ok).toBe(false);
    expect(parseProbeArgs(["1000000004", "--product", "10000000002"]).ok).toBe(false);
  });
});

describe("quantitiesFor", () => {
  const listing = inventory([{ id: 11, sku: "A", size: 1, quantity: 2 }, { id: 12, sku: "B", size: 2, quantity: 0 }]);

  it("sets every variation when no product is named", () => {
    expect(quantitiesFor(listing, { kind: "set", quantity: 4 })).toEqual({ ok: true, quantities: { "11": 4, "12": 4 } });
  });

  it("sets only the named product, and refuses one the listing doesn't have", () => {
    expect(quantitiesFor(listing, { kind: "set", quantity: 4, productId: "12" })).toEqual({ ok: true, quantities: { "12": 4 } });
    expect(quantitiesFor(listing, { kind: "set", quantity: 4, productId: "99" })).toEqual({ ok: false, message: "Listing has no product 99." });
  });

  it("sets nothing for a plain rewrite", () => {
    expect(quantitiesFor(listing, { kind: "rewrite" })).toEqual({ ok: true, quantities: {} });
  });
});
