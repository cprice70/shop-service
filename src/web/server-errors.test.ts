import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseKeyRing } from "../crypto/keyring.js";
import type { Database } from "../db/client.js";
import { buildServer } from "./server.js";

const ring = parseKeyRing(JSON.stringify({ k1: randomBytes(32).toString("base64") }), "k1");

describe("server errors", () => {
  it("answers an unexpected failure without its message, and logs it", async () => {
    const logged: Record<string, unknown>[] = [];
    const app = buildServer({
      db: {} as Database,
      ring,
      publicBaseUrl: "https://sync.example.com",
      log: { info: () => {}, error: (fields) => void logged.push(fields) },
    });
    app.get("/boom", async () => {
      throw new Error('Failed query: insert into "connections" params: v2:k1:ciphertext');
    });

    const response = await app.inject({ method: "GET", url: "/boom" });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: "Internal Server Error" });
    expect(response.body).not.toContain("Failed query");
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ method: "GET", url: "/boom" });
    await app.close();
  });

  it("answers a malformed JSON body with 400, without quoting it or logging an error", async () => {
    const logged: Record<string, unknown>[] = [];
    const app = buildServer({
      db: {} as Database,
      ring,
      publicBaseUrl: "https://sync.example.com",
      log: { info: () => {}, error: (fields) => void logged.push(fields) },
    });
    app.post("/echo", async () => ({ ok: true }));

    const response = await app.inject({
      method: "POST", url: "/echo", headers: { "content-type": "application/json" }, payload: '{"secret-looking-text"',
    });

    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain("secret-looking-text");
    expect(logged).toHaveLength(0);
    await app.close();
  });
});
