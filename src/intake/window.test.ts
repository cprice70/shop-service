import { describe, expect, it } from "vitest";
import { createSweepGate, orderWindow, FIRST_LOOKBACK_MS, OVERLAP_MS, SETTLE_MS } from "./window.js";

const now = new Date("2026-09-20T12:00:00.000Z");

describe("orderWindow", () => {
  it("looks back three days on the first run", () => {
    const window = orderWindow(null, now, "poll");
    expect(window.start.getTime()).toBe(now.getTime() - FIRST_LOOKBACK_MS);
  });

  it("ends short of now by the settle margin", () => {
    const window = orderWindow(null, now, "poll");
    expect(window.end.getTime()).toBe(now.getTime() - SETTLE_MS);
  });

  it("starts from the stored cursor on a later run", () => {
    const cursor = new Date("2026-09-20T11:00:00.000Z");
    expect(orderWindow(cursor.toISOString(), now, "poll").start.getTime()).toBe(cursor.getTime());
  });

  it("widens back to the full lookback on a sweep", () => {
    const cursor = new Date("2026-09-20T11:00:00.000Z");
    const window = orderWindow(cursor.toISOString(), now, "sweep");
    expect(window.start.getTime()).toBe(now.getTime() - FIRST_LOOKBACK_MS);
  });

  it("advances the next cursor with an overlap", () => {
    const window = orderWindow(null, now, "poll");
    expect(new Date(window.nextCursor).getTime()).toBe(window.end.getTime() - OVERLAP_MS);
  });

  it("never moves the cursor backwards", () => {
    const cursor = new Date("2026-09-20T11:59:00.000Z");
    const window = orderWindow(cursor.toISOString(), now, "poll");
    expect(new Date(window.nextCursor).getTime()).toBe(cursor.getTime());
  });

  it("does not move the cursor backwards when the stored cursor is already newer than the window end", () => {
    // A cursor at (or past) `now` can happen from clock skew, or from a cursor a
    // sweep already advanced. The overlap pullback must never regress past it.
    const cursor = new Date("2026-09-20T12:00:00.000Z");
    const window = orderWindow(cursor.toISOString(), now, "poll");
    expect(new Date(window.nextCursor).getTime()).toBe(cursor.getTime());
    expect(new Date(window.nextCursor).getTime()).toBeGreaterThanOrEqual(cursor.getTime());
  });

  it("treats a sweep with no stored cursor like a first run, without throwing", () => {
    expect(() => orderWindow(null, now, "sweep")).not.toThrow();
    const window = orderWindow(null, now, "sweep");
    expect(window.start.getTime()).toBe(now.getTime() - FIRST_LOOKBACK_MS);
    expect(new Date(window.nextCursor).getTime()).toBe(window.end.getTime() - OVERLAP_MS);
  });
});

describe("sweep gate", () => {
  it("sweeps the first tick of an hour and polls afterwards", () => {
    const gate = createSweepGate();
    const first = new Date("2026-09-20T12:00:00.000Z");
    expect(gate.shouldSweep(first)).toBe(true);
    gate.commit(first);
    expect(gate.shouldSweep(new Date("2026-09-20T12:05:00.000Z"))).toBe(false);
  });

  it("sweeps again in the next hour", () => {
    const gate = createSweepGate();
    const first = new Date("2026-09-20T12:00:00.000Z");
    gate.commit(first);
    expect(gate.shouldSweep(new Date("2026-09-20T13:01:00.000Z"))).toBe(true);
  });

  it("stays open when the sweep was never committed", () => {
    const gate = createSweepGate();
    expect(gate.shouldSweep(new Date("2026-09-20T12:00:00.000Z"))).toBe(true);
    expect(gate.shouldSweep(new Date("2026-09-20T12:05:00.000Z"))).toBe(true);
  });

  it("sweeps again right at an exact hour boundary", () => {
    const gate = createSweepGate();
    gate.commit(new Date("2026-09-20T12:00:00.000Z"));
    expect(gate.shouldSweep(new Date("2026-09-20T13:00:00.000Z"))).toBe(true);
  });

  it("sweeps again after a UTC date rollover, not just an hour-digit change", () => {
    const gate = createSweepGate();
    gate.commit(new Date("2026-09-20T23:59:00.000Z"));
    expect(gate.shouldSweep(new Date("2026-09-21T00:01:00.000Z"))).toBe(true);
  });
});
