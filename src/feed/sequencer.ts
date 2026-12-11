import { sql } from "drizzle-orm";
import type { Database } from "../db/client.js";

const SEQUENCER_LOCK = 4_820_517;

/**
 * Stamps a gap-free sequence number on every unsequenced event, in insertion order.
 *
 * A transaction-scoped advisory lock makes this single-writer even if two workers
 * run it at once: the second waits, then finds nothing pending. That is what lets a
 * subscriber treat "I have seen seq N" as "I have seen everything below N" — a bare
 * sequence would let a reader skip a number that was still uncommitted.
 */
export async function sequencePendingEvents(db: Database, batchSize = 500): Promise<number> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${SEQUENCER_LOCK})`);
    const result = await tx.execute(sql`
      with pending as (
        select id, merchant_id,
               row_number() over (partition by merchant_id order by created_at, id) as offset_in_batch
        from events
        where seq is null
        order by created_at, id
        limit ${batchSize}
      ),
      base as (
        select merchant_id, coalesce(max(seq), 0) as max_seq
        from events
        where seq is not null
        group by merchant_id
      )
      update events
      set seq = coalesce(base.max_seq, 0) + pending.offset_in_batch
      from pending
      left join base on base.merchant_id = pending.merchant_id
      where events.id = pending.id
      returning events.id
    `);
    return result.rowCount ?? 0;
  });
}
