import type { IncomingMessage, ServerResponse } from "node:http";
import { and, count, desc, eq, isNull, sql, type SQL } from "drizzle-orm";
import { inAppMessages, users } from "@/db/schema.js";
import { sendJson } from "../http.js";
import type { RouteContext } from "../router.js";
import {
  type Deps,
  decodeLogCursor,
  encodeLogCursor,
  getQueryParam,
  isUuid,
  parseLimit,
} from "./shared.js";

export function createMessagesHandlers(deps: Deps) {
  /** The caller's user, by internal id; answers 404 and returns undefined when there is none. */
  async function findUser(res: ServerResponse, ctx: RouteContext): Promise<string | undefined> {
    const userId = ctx.params.id!;
    const [user] = await deps.db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.projectId, ctx.projectId!), eq(users.externalId, userId)))
      .limit(1);
    if (!user) sendJson(res, 404, { error: "user_not_found", id: userId });
    return user?.id;
  }

  async function listUserMessages(
    _req: IncomingMessage,
    res: ServerResponse,
    ctx: RouteContext,
  ): Promise<void> {
    const user = await findUser(res, ctx);
    if (!user) return;

    const limit = parseLimit(ctx, 20);
    const start = decodeLogCursor(getQueryParam(ctx, "cursor"));
    const owned = eq(inAppMessages.userId, user);
    const unread = isNull(inAppMessages.readAt);

    const [rows, [unreadRow]] = await Promise.all([
      deps.db
        .select({
          message: {
            id: inAppMessages.id,
            taskId: inAppMessages.taskId,
            templateId: inAppMessages.templateId,
            content: inAppMessages.content,
            readAt: inAppMessages.readAt,
            createdAt: inAppMessages.createdAt,
          },
          // Full precision: a Date would drop the microseconds the cursor compares.
          ts: sql<string>`${inAppMessages.createdAt}::text`,
        })
        .from(inAppMessages)
        .where(
          and(
            owned,
            getQueryParam(ctx, "unread") === "true" ? unread : undefined,
            start
              ? sql`(${inAppMessages.createdAt}, ${inAppMessages.id}) < (${start.ts}::timestamptz, ${start.id}::uuid)`
              : undefined,
          ),
        )
        .orderBy(desc(inAppMessages.createdAt), desc(inAppMessages.id))
        .limit(limit + 1),
      deps.db.select({ n: count() }).from(inAppMessages).where(and(owned, unread)),
    ]);

    const page = rows.slice(0, limit);
    const last = page.at(-1);
    sendJson(res, 200, {
      messages: page.map((r) => r.message),
      nextCursor: last && rows.length > limit ? encodeLogCursor(last.ts, last.message.id) : null,
      unreadCount: unreadRow!.n,
    });
  }

  function markMessage(readAt: SQL | null) {
    return async (_req: IncomingMessage, res: ServerResponse, ctx: RouteContext): Promise<void> => {
      const { messageId } = ctx.params;
      const user = await findUser(res, ctx);
      if (!user) return;

      const [row] = isUuid(messageId)
        ? await deps.db
            .update(inAppMessages)
            .set({ readAt })
            .where(and(eq(inAppMessages.id, messageId), eq(inAppMessages.userId, user)))
            .returning({ id: inAppMessages.id, readAt: inAppMessages.readAt })
        : [];
      if (!row) return sendJson(res, 404, { error: "message_not_found", id: messageId });
      sendJson(res, 200, row);
    };
  }

  const markMessageRead = markMessage(sql`coalesce(${inAppMessages.readAt}, now())`);
  const markMessageUnread = markMessage(null);

  async function markAllMessagesRead(
    _req: IncomingMessage,
    res: ServerResponse,
    ctx: RouteContext,
  ): Promise<void> {
    const user = await findUser(res, ctx);
    if (!user) return;

    const rows = await deps.db
      .update(inAppMessages)
      .set({ readAt: sql`now()` })
      .where(and(eq(inAppMessages.userId, user), isNull(inAppMessages.readAt)))
      .returning({ id: inAppMessages.id });
    sendJson(res, 200, { updated: rows.length });
  }

  return { listUserMessages, markMessageRead, markMessageUnread, markAllMessagesRead };
}
