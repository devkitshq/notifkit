import { createHmac, timingSafeEqual } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Db } from "@/db/index.js";
import type { NotificationDispatchedPayload } from "@/contracts/index.js";
import { inAppMessages, users } from "@/db/schema.js";
import { transportRegistry, type DeliveryResult, type Transport } from "./index.js";

/** Stores in-app messages in Postgres, for apps that register no in-app provider of their own. */
export class InAppTransport implements Transport {
  readonly channel = "in-app" as const;

  constructor(private readonly db: Db) {}

  async send(task: NotificationDispatchedPayload): Promise<DeliveryResult> {
    try {
      // A replayed task keeps its id, so it can't show up in the inbox twice; the no-op update
      // still returns its row, so no row means no user.
      const rows = await this.db.execute(sql`
        INSERT INTO ${inAppMessages} (user_id, task_id, template_id, content)
        SELECT ${users.id}, ${task.taskId}, ${task.templateId ?? null}, ${JSON.stringify(task.renderedContent.content)}::jsonb
        FROM ${users}
        WHERE ${users.projectId} = ${task.projectId} AND ${users.externalId} = ${task.recipientId}
        ON CONFLICT (task_id) DO UPDATE SET task_id = EXCLUDED.task_id
        RETURNING 1`);
      if (rows.length === 0) return { success: false, error: "user not found", retryable: false };
    } catch (err: any) {
      const code: unknown = (err?.cause ?? err)?.code;
      if (typeof code === "string" && /^2[23]/.test(code)) {
        return { success: false, error: err.cause?.message ?? err.message, retryable: false };
      }
      throw err;
    }
    return { success: true, providerMessageId: task.taskId };
  }
}

/**
 * Every user has exactly one inbox, always reachable by user id, so stored in-app contacts
 * are ignored. The id is fixed, not random, so a replay produces the same task id.
 */
export function withInbox<T extends { channel: string }>(contacts: T[], userId: string) {
  if (transportRegistry.get("in-app")) return contacts;
  return [
    ...contacts.filter((c) => c.channel !== "in-app"),
    { id: `in-app:${userId}`, channel: "in-app", target: userId, active: true },
  ];
}

export function inboxUserHash(secret: string, userId: string): string {
  return createHmac("sha256", secret).update(userId).digest("hex");
}

export function isInboxUserHash(secret: string, userId: string, hash: unknown): boolean {
  const expected = Buffer.from(inboxUserHash(secret, userId));
  const given = Buffer.from(typeof hash === "string" ? hash : "");
  return given.length === expected.length && timingSafeEqual(given, expected);
}
