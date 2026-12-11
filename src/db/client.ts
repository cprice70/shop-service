import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema.js";

export type Database = ReturnType<typeof createDatabase>["db"];

export type CreateDatabaseOptions = {
  max?: number;
  /** Called when a pooled client errors, idle or checked out. Defaults to writing to stderr. */
  onPoolError?: (error: Error) => void;
};

export function createDatabase(connectionString: string, options: number | CreateDatabaseOptions = {}) {
  const { max = 10, onPoolError } = typeof options === "number" ? { max: options } : options;

  const pool = new pg.Pool({ connectionString, max });

  const report = (error: Error) => {
    if (onPoolError) {
      onPoolError(error);
      return;
    }
    console.error("Database client error:", error.message);
  };

  // pg-pool listens for errors only while a client is IDLE in the pool. The
  // moment a client is checked out, for a db.transaction() or a pool.connect(),
  // that listener is removed, and a connection that drops while it is leased is
  // an unhandled 'error' event, which terminates the process. The database
  // restarting or running out of resources mid-transaction is exactly that.
  //
  // So every client gets its own permanent listener as soon as it exists. It
  // covers both states. The in-flight query still rejects on its own, so the
  // operation fails and the caller (a job, which pg-boss retries) sees the
  // error; the process keeps running. pg discards the broken client itself and
  // the next query opens a fresh one.
  pool.on("connect", (client) => {
    client.on("error", report);
  });

  // The pool re-emits an idle client's error here, and emitting 'error' with no
  // listener would throw. The client-level listener above has already reported
  // it, so this one stays silent to avoid logging every idle failure twice.
  pool.on("error", () => undefined);

  const db = drizzle(pool, { schema });
  return { pool, db };
}
