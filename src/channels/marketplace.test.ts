import { describe, expect, it } from "vitest";
import { marketplaceOf } from "./marketplace.js";

describe("marketplaceOf", () => {
  it.each([
    ["amazon", "amazon", "amazon"],
    ["Etsy Marketplace Integration", null, "etsy"],
    ["web", "walmart", "walmart"],
    ["tiktok", "tiktok", "tiktok"],
    ["tiktok_shop", null, "tiktok"],
  ] as const)("reads sourceName %s / channel %s as %s", (sourceName, channelHandle, expected) => {
    expect(marketplaceOf({ sourceName, channelHandle })).toBe(expected);
  });

  it.each([
    ["web", "online_store"],
    ["pos", "point_of_sale"],
    ["shopify_draft_order", null],
    [null, null],
  ] as const)("reads sourceName %s / channel %s as no marketplace", (sourceName, channelHandle) => {
    expect(marketplaceOf({ sourceName, channelHandle })).toBeNull();
  });
});
