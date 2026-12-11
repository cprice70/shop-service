import { describe, expect, it } from "vitest";
import { isPublicAddress, isSafeWebhookTarget, webhookUrlProblem } from "./target.js";

describe("isPublicAddress", () => {
  it.each([
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254",
    "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fc00::1", "fd12:3456::1", "fe80::1",
    "::ffff:127.0.0.1", "::ffff:10.0.0.1", "ff02::1", "not-an-address",
  ])("refuses %s", (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each(["93.184.216.34", "172.32.0.1", "100.128.0.1", "2606:2800:220:1::1", "::ffff:93.184.216.34"])(
    "accepts %s",
    (address) => {
      expect(isPublicAddress(address)).toBe(true);
    },
  );
});

describe("webhookUrlProblem", () => {
  it("accepts an https URL on a public host name", () => {
    expect(webhookUrlProblem("https://app.example.com/api/webhooks/sync")).toBeNull();
  });

  it.each([
    ["http://app.example.com/hook", /https/],
    ["ftp://app.example.com/hook", /https/],
    ["not a url", /valid URL/],
    ["https://user:pass@app.example.com/hook", /credentials/],
    ["https://localhost/hook", /private or local/],
    ["https://db.internal/hook", /private or local/],
    ["https://printer.local/hook", /private or local/],
    ["https://169.254.169.254/latest/meta-data", /private or local/],
    ["https://[::1]/hook", /private or local/],
    ["https://10.0.0.5/hook", /private or local/],
    ["https://intranet/hook", /fully qualified/],
  ])("refuses %s", (url, reason) => {
    expect(webhookUrlProblem(url)).toMatch(reason);
  });
});

describe("isSafeWebhookTarget", () => {
  const url = "https://app.example.com/hook";

  it("accepts a host that resolves only to public addresses", async () => {
    expect(await isSafeWebhookTarget(url, async () => ["93.184.216.34", "2606:2800:220:1::1"])).toBe(true);
  });

  it("refuses a public-looking name that resolves to a private address", async () => {
    expect(await isSafeWebhookTarget(url, async () => ["93.184.216.34", "10.0.0.5"])).toBe(false);
  });

  it("refuses a host that does not resolve", async () => {
    expect(await isSafeWebhookTarget(url, async () => [])).toBe(false);
    expect(await isSafeWebhookTarget(url, async () => { throw new Error("ENOTFOUND"); })).toBe(false);
  });

  it("refuses an unacceptable URL without resolving anything", async () => {
    let resolved = false;
    const resolve = async () => { resolved = true; return ["93.184.216.34"]; };
    expect(await isSafeWebhookTarget("http://app.example.com/hook", resolve)).toBe(false);
    expect(resolved).toBe(false);
  });
});
