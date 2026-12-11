import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

describe("package", () => {
  it("declares the Node engine the Dockerfile and Fly config assume", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { engines: { node: string } };
    expect(pkg.engines.node).toBe(">=22.12");
  });
});
