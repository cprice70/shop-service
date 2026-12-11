import { describe, expect, it } from "vitest";
import { globSync, readFileSync } from "node:fs";

describe("feed payloads", () => {
  it("names no buyer field in any normalized shape or mapper", () => {
    const files = globSync("src/{intake,channels}/**/*.ts").filter((file) => !file.endsWith(".test.ts"));
    const offenders = files.filter((file) =>
      /buyer|customer_email|phone|address|first_?name|last_?name/i.test(readFileSync(file, "utf8")),
    );
    expect(offenders).toEqual([]);
  });
});
