const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A fake Etsy: the token endpoint, getMe and getShop. Token user id 777 owns shop 12345. */
export function fakeEtsy(scope = "shops_r listings_r listings_w transactions_r", userId = 777): typeof fetch & { bodies: string[] } {
  const bodies: string[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://api.etsy.com/v3/public/oauth/token")) {
      bodies.push(String(init?.body ?? ""));
      return json(200, { access_token: `${userId}.access`, refresh_token: "777.refresh", expires_in: 3600, token_type: "Bearer", scope });
    }
    if (url.startsWith("https://api.etsy.com/v3/application/users/me")) return json(200, { user_id: 777, shop_id: 12345 });
    if (url.startsWith("https://api.etsy.com/v3/application/shops/12345")) return json(200, { shop_id: 12345, shop_name: "MakerShop" });
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch & { bodies: string[] };
  fn.bodies = bodies;
  return fn;
}
