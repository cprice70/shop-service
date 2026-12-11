import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

const valid = {
  DATABASE_URL: "postgres://u:p@localhost:5434/shop_service",
  SHOP_SERVICE_KEYS: '{"k1":"' + "A".repeat(43) + '="}',
  SHOP_SERVICE_ACTIVE_KEY: "k1",
  PUBLIC_BASE_URL: "https://sync.example.com",
};

describe("loadConfig", () => {
  it("returns a typed config from a complete environment", () => {
    const config = loadConfig(valid);
    expect(config.databaseUrl).toBe(valid.DATABASE_URL);
    expect(config.activeKeyId).toBe("k1");
    expect(config.publicBaseUrl).toBe("https://sync.example.com");
    expect(config.logLevel).toBe("info");
  });

  it("names the missing variable when one is absent", () => {
    const { DATABASE_URL, ...rest } = valid;
    expect(() => loadConfig(rest)).toThrow(/DATABASE_URL/);
  });

  it("rejects a public base URL without a scheme", () => {
    expect(() => loadConfig({ ...valid, PUBLIC_BASE_URL: "sync.example.com" })).toThrow(/PUBLIC_BASE_URL/);
  });

  it("rejects an active key id that is not present in the key ring", () => {
    expect(() => loadConfig({ ...valid, SHOP_SERVICE_ACTIVE_KEY: "k9" })).toThrow(/SHOP_SERVICE_ACTIVE_KEY/);
  });
});
