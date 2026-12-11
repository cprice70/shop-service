import { describe, expect, it, vi } from "vitest";
import pg from "pg";
import { createDatabase } from "./client.js";

const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://shop_service:shop_service@localhost:5434/shop_service";

describe("createDatabase error handling", () => {
  it("survives a connection dropping while a client is checked out", async () => {
    const onPoolError = vi.fn();
    const { pool } = createDatabase(TEST_DATABASE_URL, { max: 2, onPoolError });
    const admin = new pg.Client({ connectionString: TEST_DATABASE_URL });
    await admin.connect();

    // An unhandled 'error' event is thrown out of a socket callback, so it
    // surfaces as an uncaught exception, not a rejected promise.
    const uncaught: unknown[] = [];
    const capture = (error: unknown) => uncaught.push(error);
    process.on("uncaughtException", capture);

    try {
      const leased = await pool.connect();
      const { rows } = await leased.query("select pg_backend_pid() as pid");
      await admin.query("select pg_terminate_backend($1)", [rows[0].pid]);
      await new Promise((resolve) => setTimeout(resolve, 200));

      // Release before asserting: a failed assertion must not leave the client
      // leased, or pool.end() below hangs until the test times out.
      leased.release(true);

      expect(uncaught).toEqual([]);
      // pg emits two errors on a dropped leased client: the server's
      // "terminating connection" and then "Connection terminated unexpectedly".
      expect(onPoolError).toHaveBeenCalled();
    } finally {
      process.off("uncaughtException", capture);
      await admin.end();
      await pool.end();
    }
  });

  it("still reports an error on an idle client, exactly once", async () => {
    const onPoolError = vi.fn();
    const { pool } = createDatabase(TEST_DATABASE_URL, { max: 2, onPoolError });
    const admin = new pg.Client({ connectionString: TEST_DATABASE_URL });
    await admin.connect();

    try {
      const leased = await pool.connect();
      const { rows } = await leased.query("select pg_backend_pid() as pid");
      leased.release();
      await admin.query("select pg_terminate_backend($1)", [rows[0].pid]);
      await new Promise((resolve) => setTimeout(resolve, 200));

      expect(onPoolError).toHaveBeenCalledTimes(1);
    } finally {
      await admin.end();
      await pool.end();
    }
  });

  it("falls back to console.error when no handler is supplied", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { pool } = createDatabase(TEST_DATABASE_URL, { max: 2 });
    const admin = new pg.Client({ connectionString: TEST_DATABASE_URL });
    await admin.connect();

    try {
      const leased = await pool.connect();
      const { rows } = await leased.query("select pg_backend_pid() as pid");
      await admin.query("select pg_terminate_backend($1)", [rows[0].pid]);
      await new Promise((resolve) => setTimeout(resolve, 200));

      leased.release(true);

      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      await admin.end();
      await pool.end();
    }
  });
});
