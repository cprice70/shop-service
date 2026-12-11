import { describe, expect, it } from "vitest";
import { deadlineOf } from "./ship-by.js";

describe("deadlineOf", () => {
  it("keeps a valid Date as the same instant", () => {
    const cutoff = new Date("2026-12-02T22:00:00.000Z");
    expect(deadlineOf(cutoff)?.getTime()).toBe(cutoff.getTime());
  });

  it("reads an ISO string as that instant, not as a calendar day", () => {
    expect(deadlineOf("2026-12-03T07:59:59Z")?.toISOString()).toBe("2026-12-03T07:59:59.000Z");
  });

  it.each([
    ["null", null],
    ["undefined", undefined],
    ["an empty string", ""],
    ["text that is not a date", "soon"],
    ["zero", 0],
    ["a bare number", 1764748799],
    ["an Invalid Date", new Date(NaN)],
    ["a year past 9999", new Date(8.64e15)],
    ["year zero", new Date("0000-06-01T00:00:00Z")],
    ["an object", { latestDateTime: "2026-12-03T07:59:59Z" }],
  ])("reads %s as no deadline", (_name, value) => {
    expect(deadlineOf(value)).toBeNull();
  });

  it("never returns a date toISOString would reject or expand", () => {
    for (const value of [new Date(NaN), new Date(8.64e15), new Date(-8.64e15), "+275760-09-13T00:00:00.000Z"]) {
      expect(() => deadlineOf(value)?.toISOString()).not.toThrow();
      expect(deadlineOf(value)).toBeNull();
    }
  });
});
