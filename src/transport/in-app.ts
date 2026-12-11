import { createHmac, timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Db } from "@/db/index.js";
import type { NotificationDispatchedPayload } from "@/contracts/index.js";
import { inAppMessages, users } from "@/db/schema.js";
import { transportRegistry, type DeliveryResult, type Transport } from "./index.js";

/** Stores in-app messages in Postgres, for apps that register no in-app provider of their own. */
export class InAppTransport implements Transport {
  readonly channel = "in-app" as const;

  constructor(private readonly db: Db) {}

  async send(task: NotificationDispatchedPayload): Promise<DeliveryResult> {
    const [user] = await this.db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.projectId, task.projectId), eq(users.externalId, task.recipientId)))
      .limit(1);
    if (!user) return { success: false, error: "user not found", retryable: false };

    try {
      // A replayed task keeps its id, so it can't show up in the inbox twice.
      await this.db
        .insert(inAppMessages)
        .values({
          userId: user.id,
          taskId: task.taskId,
          templateId: task.templateId,
          content: task.renderedContent.content,
        })
        .onConflictDoNothing({ target: inAppMessages.taskId });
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
 * Every user has an inbox, so one with no in-app contact is reached by user id.
 * The id is fixed, not random, so a replay produces the same task id.
 */
export function withInbox<T extends { channel: string }>(contacts: T[], userId: string) {
  if (contacts.some((c) => c.channel === "in-app") || transportRegistry.get("in-app")) {
    return contacts;
  }
  return [...contacts, { id: `in-app:${userId}`, channel: "in-app", target: userId, active: true }];
}

export function inboxUserHash(secret: string, userId: string): string {
  return createHmac("sha256", secret).update(userId).digest("hex");
}

export function isInboxUserHash(secret: string, userId: string, hash: unknown): boolean {
  const expected = Buffer.from(inboxUserHash(secret, userId));
  const given = Buffer.from(typeof hash === "string" ? hash : "");
  return given.length === expected.length && timingSafeEqual(given, expected);
}
