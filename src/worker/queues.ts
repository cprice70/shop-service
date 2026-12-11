export const QUEUES = {
  ordersDispatch: "orders.dispatch",
  ordersImport: "orders.import",
  listingsDispatch: "listings.dispatch",
  listingsImport: "listings.import",
  etsyKeepAlive: "etsy.keep-alive",
  heartbeat: "system.heartbeat",
} as const;

export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

export const SCHEDULES: { queue: QueueName; cron: string }[] = [
  { queue: QUEUES.ordersDispatch, cron: "*/5 * * * *" },
  { queue: QUEUES.listingsDispatch, cron: "*/15 * * * *" },
  { queue: QUEUES.etsyKeepAlive, cron: "23 4 * * *" },
  { queue: QUEUES.heartbeat, cron: "* * * * *" },
];

/**
 * Per-connection queues use pg-boss's stately policy: at most one queued and one
 * running job per key. A webhook trigger and a poll tick for the same account
 * therefore collapse into one job, and one slow connection cannot pile up work.
 */
export function queuePolicy(queue: QueueName) {
  if (queue === QUEUES.ordersImport || queue === QUEUES.listingsImport) {
    return { policy: "stately" as const, retryLimit: 3, retryDelay: 60, retryBackoff: true };
  }
  return { policy: "standard" as const, retryLimit: 3, retryDelay: 30, retryBackoff: true };
}

export type ImportJobPayload = {
  connectionId: string;
  reason: "poll" | "sweep" | "webhook" | "connected";
};
