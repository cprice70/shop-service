CREATE TYPE "public"."channel" AS ENUM('amazon', 'etsy', 'shopify');--> statement-breakpoint
CREATE TYPE "public"."connection_status" AS ENUM('active', 'error', 'disconnected');--> statement-breakpoint
CREATE TYPE "public"."delivery_status" AS ENUM('healthy', 'degraded');--> statement-breakpoint
CREATE TABLE "connection_issues" (
	"id" text PRIMARY KEY NOT NULL,
	"connection_id" text NOT NULL,
	"kind" text NOT NULL,
	"detail" text,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "connections" (
	"id" text PRIMARY KEY NOT NULL,
	"merchant_id" text NOT NULL,
	"channel" "channel" NOT NULL,
	"external_account_id" text NOT NULL,
	"display_name" text NOT NULL,
	"marketplace_ids" text[],
	"encrypted_credentials" text NOT NULL,
	"status" "connection_status" DEFAULT 'active' NOT NULL,
	"last_error" text,
	"last_verified_at" timestamp with time zone,
	"last_synced_at" timestamp with time zone,
	"orders_checked_at" timestamp with time zone,
	"intake_cursor" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "events" (
	"id" text PRIMARY KEY NOT NULL,
	"merchant_id" text NOT NULL,
	"seq" bigint,
	"type" text NOT NULL,
	"channel" "channel",
	"connection_id" text,
	"payload" jsonb NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "listings" (
	"id" text PRIMARY KEY NOT NULL,
	"merchant_id" text NOT NULL,
	"connection_id" text NOT NULL,
	"external_sku" text NOT NULL,
	"external_variant_id" text DEFAULT '' NOT NULL,
	"external_id" text,
	"title" text,
	"barcode" text,
	"status" text,
	"quantity" integer,
	"fulfillment_type" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "merchants" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "order_lines" (
	"id" text PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"line_id" text NOT NULL,
	"sku" text,
	"external_id" text,
	"external_variant_id" text,
	"quantity" integer NOT NULL,
	"price" text,
	"title" text,
	"action" text NOT NULL,
	"fulfillment" text
);
--> statement-breakpoint
CREATE TABLE "orders" (
	"id" text PRIMARY KEY NOT NULL,
	"merchant_id" text NOT NULL,
	"connection_id" text NOT NULL,
	"external_order_id" text NOT NULL,
	"order_number" text NOT NULL,
	"financial_status" text,
	"fulfillment_status" text,
	"total_price" text NOT NULL,
	"currency" text NOT NULL,
	"ordered_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"cancelled_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "subscriptions" (
	"id" text PRIMARY KEY NOT NULL,
	"merchant_id" text NOT NULL,
	"remote_tenant_id" text NOT NULL,
	"name" text NOT NULL,
	"webhook_url" text,
	"encrypted_signing_secret" text NOT NULL,
	"pull_token_hash" text NOT NULL,
	"channels" text[],
	"event_types" text[],
	"cursor" bigint DEFAULT 0 NOT NULL,
	"delivery_status" "delivery_status" DEFAULT 'healthy' NOT NULL,
	"failed_deliveries" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "system_status" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "webhook_inbox" (
	"id" text PRIMARY KEY NOT NULL,
	"source" text NOT NULL,
	"delivery_id" text NOT NULL,
	"topic" text NOT NULL,
	"external_account_id" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "connection_issues" ADD CONSTRAINT "connection_issues_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connections" ADD CONSTRAINT "connections_merchant_id_merchants_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."merchants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_merchant_id_merchants_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."merchants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listings" ADD CONSTRAINT "listings_merchant_id_merchants_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."merchants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listings" ADD CONSTRAINT "listings_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_lines" ADD CONSTRAINT "order_lines_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_merchant_id_merchants_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."merchants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_merchant_id_merchants_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."merchants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "connection_issues_open_unique" ON "connection_issues" USING btree ("connection_id","kind") WHERE "connection_issues"."resolved_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "connections_channel_account_unique" ON "connections" USING btree ("channel","external_account_id");--> statement-breakpoint
CREATE INDEX "connections_merchant_status_idx" ON "connections" USING btree ("merchant_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "events_merchant_seq_unique" ON "events" USING btree ("merchant_id","seq");--> statement-breakpoint
CREATE INDEX "events_unsequenced_idx" ON "events" USING btree ("created_at") WHERE "events"."seq" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "listings_connection_sku_variant_unique" ON "listings" USING btree ("connection_id","external_sku","external_variant_id");--> statement-breakpoint
CREATE INDEX "order_lines_order_idx" ON "order_lines" USING btree ("order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "orders_connection_external_unique" ON "orders" USING btree ("connection_id","external_order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "subscriptions_pull_token_unique" ON "subscriptions" USING btree ("pull_token_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_inbox_source_delivery_unique" ON "webhook_inbox" USING btree ("source","delivery_id");