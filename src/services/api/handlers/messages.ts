import type { IncomingMessage, ServerResponse } from "node:http";
import {
  and,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  sql,
  type SQL,
} from "drizzle-orm";
import { z } from "zod";
import { inAppMessages, messageLogs, users } from "@/db/schema.js";
import { sendJson, sendNoContent, sendValidationError } from "../http.js";
import type { RouteContext } from "../router.js";
import {
  type Deps,
  decodeLogCursor,
  encodeLogCursor,
  getQueryParam,
  isUuid,
  parseLimit,
} from "./shared.js";

function isJsonObject(s: string): boolean {
  try {
    const v = JSON.parse(s);
    return typeof v === "object" && v !== null && !Array.isArray(v);
  } catch {
    return false;
  }
}

const MessageFilterSchema = z.strictObject({
  read: z.enum(["true", "false"]).optional(),
  templateId: z.string().min(1).optional(),
  since: z.coerce.date().optional(),
  until: z.coerce.date().optional(),
  content: z.string().refine(isJsonObject, "must be a JSON object").optional(),
  ids: z
    .string()
    .refine((s) => {
      const ids = s.split(",");
      return ids.length <= 100 && ids.every(isUuid);
    }, "must be up to 100 comma-separated message ids")
    .optional(),
});

const ListQuerySchema = MessageFilterSchema.extend({
  cursor: z.string().optional(),
  limit: z.string().optional(),
});

function parseFilter(
  res: ServerResponse,
  ctx: RouteContext,
  schema: typeof MessageFilterSchema = MessageFilterSchema,
): SQL | undefined | null {
  const parsed = schema.safeParse(Object.fromEntries(ctx.query));
  if (!parsed.success) {
    sendValidationError(res, parsed.error);
    return null;
  }
  const f = parsed.data;
  const m = inAppMessages;
  return and(
    f.read === undefined ? undefined : f.read === "true" ? isNotNull(m.readAt) : isNull(m.readAt),
    f.templateId ? eq(m.templateId, f.templateId) : undefined,
    f.since ? gte(m.createdAt, f.since) : undefined,
    f.until ? lte(m.createdAt, f.until) : undefined,
    f.content ? sql`${m.content} @> ${f.content}::jsonb` : undefined,
    f.ids ? inArray(m.id, f.ids.split(",")) : undefined,
  );
}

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
    const filter = parseFilter(res, ctx, ListQuerySchema);
    if (filter === null) return;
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
            filter,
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

  async function logOpened(projectId: string, taskIds: string[]): Promise<void> {
    if (taskIds.length === 0) return;
    const l = messageLogs;
    await deps.db.execute(sql`
      INSERT INTO ${l} (project_id, task_id, provider_message_id, channel, attempt, kind, status,
                        template_id, workflow_instance_id, campaign_id)
      SELECT ${projectId}::uuid, m.task_id, m.task_id, 'in-app', 0, 'opened', 'opened',
             m.template_id, sent.workflow_instance_id, sent.campaign_id
      FROM ${inAppMessages} m
      LEFT JOIN LATERAL (
        SELECT ${l.workflowInstanceId}, ${l.campaignId} FROM ${l}
        WHERE ${l.projectId} = ${projectId}::uuid AND ${l.taskId} = m.task_id AND ${l.channel} = 'in-app'
        LIMIT 1
      ) sent ON true
      WHERE m.task_id IN ${taskIds}
      ON CONFLICT DO NOTHING`);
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
            .returning({
              id: inAppMessages.id,
              readAt: inAppMessages.readAt,
              taskId: inAppMessages.taskId,
            })
        : [];
      if (!row) return sendJson(res, 404, { error: "message_not_found", id: messageId });
      if (row.readAt) await logOpened(ctx.projectId!, [row.taskId]);
      sendJson(res, 200, { id: row.id, readAt: row.readAt });
    };
  }

  const markMessageRead = markMessage(sql`coalesce(${inAppMessages.readAt}, now())`);
  const markMessageUnread = markMessage(null);

  async function markAllMessagesRead(
    _req: IncomingMessage,
    res: ServerResponse,
    ctx: RouteContext,
  ): Promise<void> {
    const filter = parseFilter(res, ctx);
    if (filter === null) return;
    const user = await findUser(res, ctx);
    if (!user) return;

    const rows = await deps.db
      .update(inAppMessages)
      .set({ readAt: sql`now()` })
      .where(and(eq(inAppMessages.userId, user), isNull(inAppMessages.readAt), filter))
      .returning({ taskId: inAppMessages.taskId });
    await logOpened(
      ctx.projectId!,
      rows.map((r) => r.taskId),
    );
    sendJson(res, 200, { updated: rows.length });
  }

  async function deleteMessage(
    _req: IncomingMessage,
    res: ServerResponse,
    ctx: RouteContext,
  ): Promise<void> {
    const { messageId } = ctx.params;
    const user = await findUser(res, ctx);
    if (!user) return;

    const [row] = isUuid(messageId)
      ? await deps.db
          .delete(inAppMessages)
          .where(and(eq(inAppMessages.id, messageId), eq(inAppMessages.userId, user)))
          .returning({ id: inAppMessages.id })
      : [];
    if (!row) return sendJson(res, 404, { error: "message_not_found", id: messageId });
    sendNoContent(res);
  }

  async function deleteMessages(
    _req: IncomingMessage,
    res: ServerResponse,
    ctx: RouteContext,
  ): Promise<void> {
    const filter = parseFilter(res, ctx);
    if (filter === null) return;
    const user = await findUser(res, ctx);
    if (!user) return;

    const rows = await deps.db
      .delete(inAppMessages)
      .where(and(eq(inAppMessages.userId, user), filter))
      .returning({ id: inAppMessages.id });
    sendJson(res, 200, { deleted: rows.length });
  }

  return {
    listUserMessages,
    markMessageRead,
    markMessageUnread,
    markAllMessagesRead,
    deleteMessage,
    deleteMessages,
  };
}
