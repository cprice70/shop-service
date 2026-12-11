import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { connectionIssues, connections, events } from "../db/schema.js";
import { resetDatabase, withTestDatabase, TEST_MERCHANT_ID } from "../test/database.js";
import { openIssue, resolveIssue } from "./issues.js";

const { db, close } = await withTestDatabase();
afterAll(() => close());

beforeEach(async () => {
  await resetDatabase(db);
  await db.insert(connections).values({
    id: "c1", merchantId: TEST_MERCHANT_ID, channel: "etsy", externalAccountId: "shop-1",
    displayName: "Shop One", encryptedCredentials: "v2:k1:a:b:c",
  });
});

describe("connection issues", () => {
  it("opens an issue and publishes an event", async () => {
    await openIssue(db, { connectionId: "c1", kind: "auth", detail: "The marketplace rejected the stored grant." });
    expect(await db.select().from(connectionIssues)).toHaveLength(1);
    const published = await db.select().from(events);
    expect(published.map((event) => event.type)).toContain("connection.issue_opened");
  });

  it("does not open a second event while the same issue is open", async () => {
    await openIssue(db, { connectionId: "c1", kind: "auth", detail: "one" });
    await openIssue(db, { connectionId: "c1", kind: "auth", detail: "two" });
    expect(await db.select().from(connectionIssues)).toHaveLength(1);
    const opened = (await db.select().from(events)).filter((event) => event.type === "connection.issue_opened");
    expect(opened).toHaveLength(1);
  });

  it("resolves an open issue and publishes once", async () => {
    await openIssue(db, { connectionId: "c1", kind: "auth", detail: "one" });
    await resolveIssue(db, "c1", "auth");
    await resolveIssue(db, "c1", "auth");
    const resolved = (await db.select().from(events)).filter((event) => event.type === "connection.issue_resolved");
    expect(resolved).toHaveLength(1);
  });

  it("never puts raw marketplace error text in the published detail", async () => {
    await openIssue(db, { connectionId: "c1", kind: "auth", detail: "The marketplace rejected the stored grant.", raw: "token=abc123 secret leaked" });
    const [event] = (await db.select().from(events)).filter((item) => item.type === "connection.issue_opened");
    expect(JSON.stringify(event?.payload)).not.toContain("abc123");
  });

  it("allows an issue to be opened, resolved, then opened again", async () => {
    await openIssue(db, { connectionId: "c1", kind: "auth", detail: "first outage" });
    await resolveIssue(db, "c1", "auth");
    await openIssue(db, { connectionId: "c1", kind: "auth", detail: "second outage" });

    const opened = (await db.select().from(events)).filter((event) => event.type === "connection.issue_opened");
    expect(opened).toHaveLength(2);
    const resolved = (await db.select().from(events)).filter((event) => event.type === "connection.issue_resolved");
    expect(resolved).toHaveLength(1);

    const rows = await db.select().from(connectionIssues).where(eq(connectionIssues.connectionId, "c1"));
    expect(rows).toHaveLength(2);
    const openRows = rows.filter((row) => row.resolvedAt === null);
    expect(openRows).toHaveLength(1);
    expect(openRows[0]?.detail).toBe("second outage");
  });

  it("tracks two different kinds on one connection independently", async () => {
    await openIssue(db, { connectionId: "c1", kind: "auth", detail: "auth broke" });
    await openIssue(db, { connectionId: "c1", kind: "rate_limit", detail: "rate limited" });

    const opened = (await db.select().from(events)).filter((event) => event.type === "connection.issue_opened");
    expect(opened).toHaveLength(2);
    expect(await db.select().from(connectionIssues)).toHaveLength(2);

    await resolveIssue(db, "c1", "auth");
    const resolvedAfterAuth = (await db.select().from(events)).filter((event) => event.type === "connection.issue_resolved");
    expect(resolvedAfterAuth).toHaveLength(1);

    const rows = await db.select().from(connectionIssues).where(eq(connectionIssues.connectionId, "c1"));
    const authRow = rows.find((row) => row.kind === "auth");
    const rateLimitRow = rows.find((row) => row.kind === "rate_limit");
    expect(authRow?.resolvedAt).not.toBeNull();
    expect(rateLimitRow?.resolvedAt).toBeNull();

    await resolveIssue(db, "c1", "rate_limit");
    const resolvedAfterBoth = (await db.select().from(events)).filter((event) => event.type === "connection.issue_resolved");
    expect(resolvedAfterBoth).toHaveLength(2);
  });

  it("fails loudly rather than publishing an orphan event for an unknown connection", async () => {
    await expect(
      openIssue(db, { connectionId: "does-not-exist", kind: "auth", detail: "should not persist" }),
    ).rejects.toThrow();

    expect(await db.select().from(connectionIssues)).toHaveLength(0);
    expect(await db.select().from(events)).toHaveLength(0);
  });
});
