import { describe, expect, it } from "vitest";
import { QUEUES, SCHEDULES, queuePolicy } from "./queues.js";

describe("queue topology", () => {
  it("declares every queue the schedules reference", () => {
    for (const schedule of SCHEDULES) {
      expect(Object.values(QUEUES)).toContain(schedule.queue);
    }
  });

  it("deduplicates per-connection work with a stately policy", () => {
    expect(queuePolicy(QUEUES.ordersImport)).toMatchObject({ policy: "stately" });
    expect(queuePolicy(QUEUES.listingsImport)).toMatchObject({ policy: "stately" });
  });

  it("uses cron expressions pg-boss can schedule", () => {
    for (const schedule of SCHEDULES) {
      expect(schedule.cron.split(" ")).toHaveLength(5);
    }
  });

  it("polls orders more often than listings", () => {
    const orders = SCHEDULES.find((item) => item.queue === QUEUES.ordersDispatch);
    const listings = SCHEDULES.find((item) => item.queue === QUEUES.listingsDispatch);
    expect(orders?.cron).toBe("*/5 * * * *");
    expect(listings?.cron).toBe("*/15 * * * *");
  });
});
