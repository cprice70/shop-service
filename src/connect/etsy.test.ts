import { describe, expect, it } from "vitest";
import { pkceChallenge } from "@cprice70/channel-connectors/etsy";
import { createEtsyConnector } from "./etsy.js";
import { fakeEtsy } from "../test/fake-etsy.js";

const redirectUri = "https://sync.example.com/oauth/etsy/callback";

describe("createEtsyConnector", () => {
  it("begin asks for all four scopes, including listings_w, with an S256 challenge", async () => {
    const connector = createEtsyConnector({ keystring: "keystring", sharedSecret: "secret" });
    const begun = await connector.begin({ nonce: "nonce-1", redirectUri });
    const url = new URL(begun.authorizeUrl);

    expect(url.origin + url.pathname).toBe("https://www.etsy.com/oauth/connect");
    expect(url.searchParams.get("scope")?.split(" ").sort()).toEqual(["listings_r", "listings_w", "shops_r", "transactions_r"]);
    expect(url.searchParams.get("state")).toBe("nonce-1");
    expect(url.searchParams.get("client_id")).toBe("keystring");
    expect(url.searchParams.get("redirect_uri")).toBe(redirectUri);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBe(pkceChallenge(begun.data.codeVerifier!));
  });

  it("complete returns the shop id as the account and keeps the scope in the credentials", async () => {
    const fetch = fakeEtsy();
    const connector = createEtsyConnector({ keystring: "keystring", sharedSecret: "secret", fetch });

    const account = await connector.complete({ query: { code: "auth-code", state: "nonce-1" }, data: { codeVerifier: "verifier-1" }, redirectUri });

    expect(account.externalAccountId).toBe("12345");
    expect(account.displayName).toBe("MakerShop");
    expect(account.marketplaceIds).toBeNull();
    expect(account.credentials).toMatchObject({ accessToken: "777.access", refreshToken: "777.refresh", scope: "shops_r listings_r listings_w transactions_r" });
    expect(new URLSearchParams(fetch.bodies[0]).get("code_verifier")).toBe("verifier-1");
    expect(new URLSearchParams(fetch.bodies[0]).get("redirect_uri")).toBe(redirectUri);
  });

  it("refuses a grant missing a scope", async () => {
    const connector = createEtsyConnector({ keystring: "keystring", sharedSecret: "secret", fetch: fakeEtsy("shops_r listings_r transactions_r") });
    await expect(connector.complete({ query: { code: "auth-code" }, data: { codeVerifier: "v" }, redirectUri })).rejects.toThrow(
      "Etsy didn't grant every permission needed: listings_w",
    );
  });

  it("refuses a declined authorization and a shop owned by someone else", async () => {
    const connector = createEtsyConnector({ keystring: "keystring", sharedSecret: "secret", fetch: fakeEtsy(undefined, 999) });
    await expect(connector.complete({ query: { error: "access_denied" }, data: { codeVerifier: "v" }, redirectUri })).rejects.toThrow("Etsy authorization was declined");
    await expect(connector.complete({ query: { code: "auth-code" }, data: { codeVerifier: "v" }, redirectUri })).rejects.toThrow(
      "The Etsy account that authorized has no shop of its own",
    );
  });
});
