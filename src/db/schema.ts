import { relations, sql } from "drizzle-orm";
import {
  type AnyPgColumn, bigint, boolean, index, integer, jsonb, pgEnum, pgTable, text, timestamp, uniqueIndex,
} from "drizzle-orm/pg-core";

export const channelEnum = pgEnum("channel", ["amazon", "etsy", "shopify", "walmart", "tiktok"]);
export type Channel = (typeof channelEnum.enumValues)[number];
export const connectionStatusEnum = pgEnum("connection_status", ["active", "error", "disconnected"]);
export const deliveryStatusEnum = pgEnum("delivery_status", ["healthy", "degraded"]);

export const merchants = pgTable("merchants", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const connections = pgTable(
  "connections",
  {
    id: text("id").primaryKey(),
    merchantId: text("merchant_id").notNull().references(() => merchants.id, { onDelete: "cascade" }),
    channel: channelEnum("channel").notNull(),
    externalAccountId: text("external_account_id").notNull(),
    displayName: text("display_name").notNull(),
    marketplaceIds: text("marketplace_ids").array(),
    encryptedCredentials: text("encrypted_credentials").notNull(),
    status: connectionStatusEnum("status").notNull().default("active"),
    lastError: text("last_error"),
    lastVerifiedAt: timestamp("last_verified_at", { withTimezone: true }),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    ordersCheckedAt: timestamp("orders_checked_at", { withTimezone: true }),
    intakeCursor: text("intake_cursor"),
    /**
     * The one subscription allowed to borrow this connection's access token to change
     * quantities on the marketplace. Null means nobody may write. Set by an operator.
     */
    writerSubscriptionId: text("writer_subscription_id").references((): AnyPgColumn => subscriptions.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("connections_channel_account_unique").on(table.channel, table.externalAccountId),
    index("connections_merchant_status_idx").on(table.merchantId, table.status),
  ],
);

export const orders = pgTable(
  "orders",
  {
    id: text("id").primaryKey(),
    merchantId: text("merchant_id").notNull().references(() => merchants.id, { onDelete: "cascade" }),
    connectionId: text("connection_id").notNull().references(() => connections.id, { onDelete: "cascade" }),
    externalOrderId: text("external_order_id").notNull(),
    orderNumber: text("order_number").notNull(),
    financialStatus: text("financial_status"),
    fulfillmentStatus: text("fulfillment_status"),
    totalPrice: text("total_price"),
    currency: text("currency"),
    orderedAt: timestamp("ordered_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    /** The marketplace's own ship-by deadline, an instant. Null when it gave none. */
    shipBy: timestamp("ship_by", { withTimezone: true }),
  },
  (table) => [uniqueIndex("orders_connection_external_unique").on(table.connectionId, table.externalOrderId)],
);

export const orderLines = pgTable(
  "order_lines",
  {
    id: text("id").primaryKey(),
    orderId: text("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
    lineId: text("line_id").notNull(),
    sku: text("sku"),
    externalId: text("external_id"),
    externalVariantId: text("external_variant_id"),
    quantity: integer("quantity").notNull(),
    price: text("price"),
    title: text("title"),
    action: text("action").notNull(),
    fulfillment: text("fulfillment"),
  },
  (table) => [index("order_lines_order_idx").on(table.orderId)],
);

export const listings = pgTable(
  "listings",
  {
    id: text("id").primaryKey(),
    merchantId: text("merchant_id").notNull().references(() => merchants.id, { onDelete: "cascade" }),
    connectionId: text("connection_id").notNull().references(() => connections.id, { onDelete: "cascade" }),
    externalSku: text("external_sku").notNull(),
    externalVariantId: text("external_variant_id").notNull().default(""),
    externalId: text("external_id"),
    title: text("title"),
    barcode: text("barcode"),
    status: text("status"),
    quantity: integer("quantity"),
    fulfillmentType: text("fulfillment_type"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    removedAt: timestamp("removed_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("listings_connection_sku_variant_unique").on(
      table.connectionId, table.externalSku, table.externalVariantId,
    ),
  ],
);

export const events = pgTable(
  "events",
  {
    id: text("id").primaryKey(),
    merchantId: text("merchant_id").notNull().references(() => merchants.id, { onDelete: "cascade" }),
    seq: bigint("seq", { mode: "number" }),
    type: text("type").notNull(),
    channel: channelEnum("channel"),
    connectionId: text("connection_id").references(() => connections.id, { onDelete: "cascade" }),
    payload: jsonb("payload").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("events_merchant_seq_unique").on(table.merchantId, table.seq),
    index("events_unsequenced_idx").on(table.createdAt).where(sql`${table.seq} is null`),
  ],
);

export const subscriptions = pgTable(
  "subscriptions",
  {
    id: text("id").primaryKey(),
    merchantId: text("merchant_id").notNull().references(() => merchants.id, { onDelete: "cascade" }),
    remoteTenantId: text("remote_tenant_id").notNull(),
    name: text("name").notNull(),
    webhookUrl: text("webhook_url"),
    encryptedSigningSecret: text("encrypted_signing_secret").notNull(),
    pullTokenHash: text("pull_token_hash").notNull(),
    channels: text("channels").array(),
    eventTypes: text("event_types").array(),
    cursor: bigint("cursor", { mode: "number" }).notNull().default(0),
    deliveryStatus: deliveryStatusEnum("delivery_status").notNull().default("healthy"),
    failedDeliveries: integer("failed_deliveries").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex("subscriptions_pull_token_unique").on(table.pullTokenHash)],
);

export const webhookInbox = pgTable(
  "webhook_inbox",
  {
    id: text("id").primaryKey(),
    source: text("source").notNull(),
    deliveryId: text("delivery_id").notNull(),
    topic: text("topic").notNull(),
    externalAccountId: text("external_account_id"),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    processedAt: timestamp("processed_at", { withTimezone: true }),
  },
  (table) => [uniqueIndex("webhook_inbox_source_delivery_unique").on(table.source, table.deliveryId)],
);

export const connectionIssues = pgTable(
  "connection_issues",
  {
    id: text("id").primaryKey(),
    connectionId: text("connection_id").notNull().references(() => connections.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    detail: text("detail"),
    openedAt: timestamp("opened_at", { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("connection_issues_open_unique")
      .on(table.connectionId, table.kind)
      .where(sql`${table.resolvedAt} is null`),
  ],
);

export const systemStatus = pgTable("system_status", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const connectionRelations = relations(connections, ({ many }) => ({
  orders: many(orders),
  listings: many(listings),
}));

export const orderRelations = relations(orders, ({ many, one }) => ({
  lines: many(orderLines),
  connection: one(connections, { fields: [orders.connectionId], references: [connections.id] }),
}));
