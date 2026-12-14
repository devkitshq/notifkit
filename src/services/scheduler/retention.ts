import { sql } from "drizzle-orm";
import type { Redis } from "ioredis";
import type { Logger } from "@/logger/index.js";
import type { Db } from "@/db/index.js";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import { deliveryOutbox, inAppMessages, messageLogs } from "@/db/schema.js";

const BATCH = 5000;
const PRUNE_LOCK_KEY = "notif:lock:scheduler:prune";

async function pruneTable(
  db: Db,
  table: PgTable,
  column: PgColumn,
  retentionDays: number,
): Promise<number> {
  const cutoff = new Date(Date.now() - retentionDays * 86_400_000).toISOString();
  let total = 0;
  for (;;) {
    // Small batches keep each delete's locks and WAL short.
    const rows = await db.execute(
      sql`DELETE FROM ${table} WHERE ctid IN (SELECT ctid FROM ${table} WHERE ${column} < ${cutoff}::timestamptz LIMIT ${BATCH}) RETURNING 1`,
    );
    total += rows.length;
    if (rows.length < BATCH) return total;
  }
}

/** Deletes delivery log and outbox rows older than `retentionDays`, in batches. */
export async function pruneDeliveryLogs(db: Db, retentionDays: number): Promise<number> {
  return (
    (await pruneTable(db, messageLogs, messageLogs.timestamp, retentionDays)) +
    (await pruneTable(db, deliveryOutbox, deliveryOutbox.createdAt, retentionDays))
  );
}

export function pruneInbox(db: Db, retentionDays: number): Promise<number> {
  return pruneTable(db, inAppMessages, inAppMessages.createdAt, retentionDays);
}

/** Runs the prune once per hour across all scheduler processes. */
export async function maybePrune(
  redis: Pick<Redis, "set">,
  db: Db,
  logger: Pick<Logger, "info" | "error">,
  days: { logs?: number; inbox?: number },
): Promise<void> {
  try {
    // Never released: the key expiring is what allows the next run.
    if ((await redis.set(PRUNE_LOCK_KEY, "1", "EX", 3600, "NX")) !== "OK") return;
    if (days.logs) {
      const deleted = await pruneDeliveryLogs(db, days.logs);
      if (deleted > 0)
        logger.info({ deleted, retentionDays: days.logs }, "pruned old delivery logs");
    }
    if (days.inbox) {
      const deleted = await pruneInbox(db, days.inbox);
      if (deleted > 0)
        logger.info({ deleted, retentionDays: days.inbox }, "pruned old in-app messages");
    }
  } catch (err) {
    logger.error({ err }, "retention prune failed");
  }
}
