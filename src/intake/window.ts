export const FIRST_LOOKBACK_MS = 3 * 24 * 60 * 60 * 1000;
export const SETTLE_MS = 2 * 60 * 1000;
export const OVERLAP_MS = 10 * 60 * 1000;

export type WindowReason = "poll" | "sweep" | "webhook" | "connected";
export type OrderWindow = { start: Date; end: Date; nextCursor: string };

/**
 * Computes the read window for an order import.
 *
 * The end stops short of now by a settle margin, because a marketplace can reveal a
 * record a little after it claims to have changed. The next cursor is pulled back by
 * an overlap so a late record is read again rather than missed, and it never moves
 * backwards.
 */
export function orderWindow(cursor: string | null, now: Date, reason: WindowReason): OrderWindow {
  const end = new Date(now.getTime() - SETTLE_MS);
  const fullLookback = new Date(now.getTime() - FIRST_LOOKBACK_MS);
  const start = cursor && reason !== "sweep" ? new Date(cursor) : fullLookback;

  const advanced = new Date(end.getTime() - OVERLAP_MS);
  const nextCursor = cursor && new Date(cursor).getTime() > advanced.getTime() ? cursor : advanced.toISOString();

  return { start, end, nextCursor };
}

/**
 * Lets one full-lookback sweep through per UTC hour.
 *
 * Etsy's order cursor tracks the receipt's update timestamp, so a receipt revealed
 * more than about twelve minutes after its own last change would fall outside every
 * future window forever. An hourly sweep catches it.
 */
export function createSweepGate() {
  let committedHour: string | null = null;
  const hourKey = (at: Date) => at.toISOString().slice(0, 13);
  return {
    shouldSweep: (at: Date) => committedHour !== hourKey(at),
    commit: (at: Date) => {
      committedHour = hourKey(at);
    },
  };
}
