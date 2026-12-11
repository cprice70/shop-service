# shop-service

A sync service for marketplace sellers. It holds the marketplace credentials, polls each marketplace for orders and listings, normalizes what it reads, and publishes the result as one ordered feed that other apps subscribe to.

[ShopKeep](https://github.com/cprice70/shopkeep) is one such app. Marketplace clients come from [channel-connectors](https://github.com/cprice70/channel-connectors).

## Status

This runs in production for a single seller and is operated by hand. Read this before planning around it:

- **Tenants are created with scripts.** There is no sign-up, admin API or UI.
- **Only Etsy has a browser connect flow.** Walmart and Shopify connections are added with operator scripts. Amazon has no connect path in this repository yet.
- **TikTok Shop orders are read through Shopify**, not from TikTok's own API.
- **Marketplace webhook receivers exist in `src/web/routes/webhooks.ts` but are not mounted.** Everything is polled.
- **No buyer details are stored or published.** Orders carry items, money and status only.

## How it fits together

Two processes run from one image:

- **`web`** (`dist/web/index.js`) serves the feed, the connection endpoints, the Etsy connect flow and health checks.
- **`worker`** (`dist/worker/index.js`) polls marketplaces on a schedule with pg-boss, assigns feed sequence numbers and delivers to subscribers. It must stay running: a stopped worker means no polling and no delivery.

A **merchant** is one seller. A merchant has **connections** (one per marketplace) and **subscriptions** (one per consuming app). Orders are checked every 5 minutes and listings every 15.

## Running it locally

Needs Node.js 22.12 or later, pnpm and Docker.

```bash
pnpm install
```

```bash
docker compose up -d
```

Create `.env`:

```bash
DATABASE_URL=postgres://shop_service:shop_service@localhost:5434/shop_service
PUBLIC_BASE_URL=http://localhost:8080
SHOP_SERVICE_KEYS={"k1":"<output of: openssl rand -base64 32>"}
SHOP_SERVICE_ACTIVE_KEY=k1
```

Then migrate, build and start both processes:

```bash
pnpm db:migrate
```

```bash
pnpm build
```

```bash
node --env-file=.env dist/web/index.js
```

```bash
node --env-file=.env dist/worker/index.js
```

### Configuration

Required:

| Variable | What it is |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection string |
| `PUBLIC_BASE_URL` | Origin the web process is reached at. Used in OAuth redirect URIs. Use https in production. |
| `SHOP_SERVICE_KEYS` | JSON object mapping a key id to a base64-encoded 32-byte key. Stored credentials are encrypted with AES-256-GCM. |
| `SHOP_SERVICE_ACTIVE_KEY` | The key id used for new encryption. Must be present in `SHOP_SERVICE_KEYS`. |

Optional: `PORT` (default 8080), `LOG_LEVEL` (default `info`).

Per marketplace, set only what you use. These are the credentials of a developer app you register with that marketplace:

- **Amazon:** `AMAZON_CLIENT_ID`, `AMAZON_CLIENT_SECRET`, `AMAZON_SP_API_ENDPOINT`
- **Etsy:** `ETSY_KEYSTRING`, `ETSY_SHARED_SECRET`
- **Walmart and Shopify:** nothing here. Each seller's own API credentials are stored with the connection.

To rotate the encryption key, add a new id to `SHOP_SERVICE_KEYS`, point `SHOP_SERVICE_ACTIVE_KEY` at it and restart. Keep the old key in the ring: rows sealed with it are still read with it.

## Setting up a seller

Every script reads `MERCHANT_ID` from the environment. Secrets are read from stdin so they stay out of shell history.

1. **Create the merchant.**

   ```bash
   MERCHANT_ID=acme pnpm create:merchant --name "Acme Goods"
   ```

2. **Create a subscription** for the app that will consume the feed. `--remote-tenant` is that app's own id for this seller; ShopKeep expects its organization id. Leave out `--webhook-url` for a pull-only subscriber.

   ```bash
   MERCHANT_ID=acme pnpm create:subscription --remote-tenant <app tenant id> --name "ShopKeep" --webhook-url https://app.example.com/api/webhooks/sync-service
   ```

   It prints a subscription id, a pull token and a signing secret once. They cannot be shown again.

3. **Connect marketplaces.**

   - **Walmart:** `pbpaste | MERCHANT_ID=acme pnpm connect:walmart --partner-id <Partner ID> --client-id <client id>`
   - **Shopify:** `pbpaste | MERCHANT_ID=acme pnpm connect:shopify --shop <store>.myshopify.com --client-id <client id>`. Add `--channel tiktok` to read the store's TikTok Shop orders as their own channel.
   - **Etsy:** the consuming app sends the seller to `GET /connect/etsy?token=<signed link>`. The link is signed with the subscription's signing secret and expires after 10 minutes; `src/connect/links.ts` defines it.

4. **Optionally allow writes.** `pnpm set:writer <connectionId> <subscriptionId>` lets one subscription borrow that connection's access token to change listing quantities. `--clear` removes it.

## API

All `/v1` routes need `Authorization: Bearer <pull token>` and only ever return the token's own merchant's data.

### `GET /v1/feed?cursor=<n>&limit=<n>`

Events after `cursor`, in order. `limit` defaults to 100 and is capped at 500. Start at `cursor=0` and pass back `next_cursor`.

```json
{
  "remote_tenant_id": "<app tenant id>",
  "events": [],
  "next_cursor": 0
}
```

Event types: `order.upserted`, `listing.upserted`, `listing.removed`, `connection.status_changed`, `connection.issue_opened`, `connection.issue_resolved`. `src/feed/` and `src/db/schema.ts` define the payloads. Money is a decimal string or `null`; `null` means the marketplace gave no usable value, never zero.

### `GET /v1/connections`

The merchant's connections with status, last sync time and whether this subscription may write.

### `POST /v1/connections/access-token`

Lends the connection's writer subscription a short-lived marketplace access token.

### Push delivery

When a subscription has a webhook URL, the worker POSTs the same body as the feed response to it. Delivery is at least once, so consumers must apply events idempotently. Each request carries:

- `x-shop-service-timestamp`: milliseconds since the epoch
- `x-shop-service-signature`: base64 HMAC-SHA256 of `<timestamp>.<body>` with the signing secret

Reject a request whose timestamp is more than 5 minutes off or whose signature does not match. `src/delivery/signing.ts` has a reference implementation.

### Health

- `GET /live`: the web process can reach the database. Use this for platform health checks.
- `GET /health`: also requires a recent worker heartbeat, so a dead worker is visible.

## Tests

```bash
pnpm test
```

```bash
pnpm test:integration
```

Integration tests use the Postgres from `docker compose` and truncate it between tests. Point `TEST_DATABASE_URL` elsewhere if that database holds anything you want to keep.

## Deploying

`Dockerfile` builds one image for both processes, and `fly.toml` is a working Fly.io configuration: two process groups, migrations run as the release command, health check on `/live`. Set the required variables as secrets before the first deploy.

The compiled operator scripts ship in the image under `dist-scripts/`, so they can run on a deployed machine with its own secrets:

```bash
pbpaste | fly ssh console --process-group worker \
  --command "sh -c 'MERCHANT_ID=<merchant> node dist-scripts/scripts/connect-walmart.js --partner-id <Partner ID> --client-id <client id>'"
```

## Backups

The database holds the only copy of the marketplace credentials. Losing it means reconnecting every marketplace.

- Back up the database on a schedule, and before any migration that alters `connections`.
- Credentials in a dump are ciphertext. A dump is only dangerous together with `SHOP_SERVICE_KEYS`, so keep the two in different places.
- A restore is only usable with the matching key ring.

## Security notes

This service holds marketplace credentials, so know its limits before exposing it:

- **Webhook URLs** must be https and must not resolve to a private or local address. Delivery does not follow redirects and gives up after 10 seconds. The host is resolved once to check it and again by the HTTP client, so keep the worker off networks that hold anything sensitive.
- **Connect links are bearer tokens** in a query string, valid for 10 minutes and not single-use. Anyone who obtains one in that window can attach their own marketplace account to the merchant. Generate them on demand and redirect to them straight away; do not log or store them.
- **There is no rate limiting.** Put the web process behind a proxy that provides it.
- **Pull tokens cannot be rotated.** To replace one, delete the subscription row and create a new subscription.
- **Token refresh and token lending call the marketplace without a time limit**, and a refresh holds a database row lock while it waits.
- One signing secret per subscription signs deliveries, connect links and OAuth state.

Please report vulnerabilities privately through GitHub's security advisories on this repository rather than in a public issue.

## License

[GNU Affero General Public License v3.0](LICENSE). If you run a modified version as a service for others, you must make your modified source available to them.
