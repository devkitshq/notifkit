import { and, eq, inArray } from "drizzle-orm";
import { projectConnections } from "@/db/schema.js";
import { HttpError } from "../http.js";
import type { Logger } from "@/logger/index.js";
import type { RedisClient } from "@/redis/index.js";
import type { StreamProducer } from "@/queue/index.js";
import type {
  UserRepository,
  ContactRepository,
  TemplateRepository,
  ProjectRepository,
  WorkflowRepository,
  SegmentRepository,
  AdminUserRepository,
} from "@/repositories/index.js";
import {
  PUBSUB_CHANNELS,
  type Preferences,
  type UserContactInput,
  type ContactChannel,
} from "@/contracts/index.js";
import type { RouteContext } from "../router.js";
import type { LiveDeliveryEvents } from "../live-events.js";
import type { Db } from "@/db/index.js";

export interface Deps {
  logger: Logger;
  redis: RedisClient;
  producers: Record<string, StreamProducer>;
  userRepo: UserRepository;
  contactRepo: ContactRepository;
  templateRepo: TemplateRepository;
  projectRepo: ProjectRepository;
  workflowRepo: WorkflowRepository;
  segmentRepo: SegmentRepository;
  adminUserRepo?: AdminUserRepository;
  db: Db;
  /** Delivery outcomes for GET /v1/events/stream. */
  liveEvents: LiveDeliveryEvents;
}

// email/phone/pushToken arrive normalised to string[] by Zod.
export interface InlineUserLike {
  id: string;
  language?: string;
  timezone?: string;
  contacts?: UserContactInput[];
  email?: string[];
  phone?: string[];
  pushToken?: string[];
  segments?: string[];
  preferences?: Preferences;
}

interface ResolvedContact {
  connectionId?: string;
  channel: ContactChannel;
  target: string;
  label?: string;
  isPrimary?: boolean;
  enabled?: boolean;
  preferences?: Preferences;
}

export function contactsOf(user: InlineUserLike): ResolvedContact[] {
  const list: ResolvedContact[] = [];

  if (user.contacts && Array.isArray(user.contacts)) {
    for (const c of user.contacts) {
      list.push({
        connectionId: c.connectionId,
        channel: c.channel,
        target: c.target,
        label: c.label,
        isPrimary: c.isPrimary,
        enabled: c.enabled,
        preferences: c.preferences,
      });
    }
  }

  if (user.email) {
    for (const target of user.email) {
      list.push({ channel: "email", target });
    }
  }
  if (user.phone) {
    for (const target of user.phone) {
      list.push({ channel: "sms", target });
    }
  }
  if (user.pushToken) {
    for (const target of user.pushToken) {
      list.push({ channel: "push", target });
    }
  }

  return list;
}

export async function validateConnections(db: Db, projectId: string, contacts: UserContactInput[]) {
  const ids = contacts.flatMap((c) => (c.connectionId ? [c.connectionId] : []));
  if (!ids.length) return;
  const rows = await db
    .select({ id: projectConnections.id, provider: projectConnections.provider })
    .from(projectConnections)
    .where(and(eq(projectConnections.projectId, projectId), inArray(projectConnections.id, ids)));
  const providers = new Map(rows.map((row) => [row.id, row.provider]));
  if (contacts.some((c) => c.connectionId && providers.get(c.connectionId) !== c.channel)) {
    throw new HttpError(400, "invalid_connection");
  }
}

export async function persistUsers(
  deps: Deps,
  users: InlineUserLike[],
  projectId: string,
): Promise<void> {
  await validateConnections(
    deps.db,
    projectId,
    users.flatMap((u) => u.contacts ?? []),
  );
  const usersList = users.map((u) => {
    const primaryEmail = u.email?.[0] ?? u.contacts?.find((c) => c.channel === "email")?.target;

    // Omitted fields stay omitted, so an inline `{ id, phone }` keeps the stored timezone and email.
    return {
      userId: u.id,
      language: u.language,
      timezone: u.timezone,
      email: primaryEmail,
      segments: u.segments ?? [],
      preferences: u.preferences ?? {},
    };
  });

  const contactsList: any[] = [];
  for (const u of users) {
    for (const c of contactsOf(u)) {
      contactsList.push({
        userId: u.id,
        connectionId: c.connectionId,
        channel: c.channel,
        target: c.target,
        preferences: c.preferences ?? {},
      });
    }
  }

  await deps.db.transaction(async (tx) => {
    await deps.userRepo.withTx(tx as Db).upsertManyFull(projectId, usersList);
    await deps.contactRepo.withTx(tx as Db).upsertMany(projectId, contactsList);
  });
  await invalidateUsers(
    deps,
    projectId,
    usersList.map((u) => u.userId),
  );
}

/**
 * Drops these users' cached profiles and contacts in every process. Without it
 * a send in the next 30 s reads the old ones: a new address unseen, an opt-out ignored.
 */
export async function invalidateUsers(
  deps: Deps,
  projectId: string,
  userIds: string[],
): Promise<void> {
  await deps.redis.native.publish(
    PUBSUB_CHANNELS.USERS_INVALIDATED,
    JSON.stringify({ projectId, userIds }),
  );
}

/** As StreamConsumer writes it: the event JSON under `data` with a `dlq` block. Flat fields are hand-written entries. */
export interface DlqEntry {
  id: string;
  eventType: string;
  payload: any;
  projectId?: string;
  error: string;
  timestamp: string;
  /** The event as it was published, without its `dlq` block. */
  event: Record<string, any> | null;
  originalStream?: string;
  fields: Record<string, string>;
}

export function parseDlqEntry(id: string, rawFields: string[]): DlqEntry {
  const fields: Record<string, string> = {};
  for (let i = 0; i < rawFields.length; i += 2) {
    fields[rawFields[i]!] = rawFields[i + 1]!;
  }

  let parsed: Record<string, any> | null = null;
  if (fields.data) {
    try {
      parsed = JSON.parse(fields.data);
    } catch {
      parsed = null;
    }
  }
  const { dlq, ...event } = parsed ?? {};

  let payload: any = fields;
  if (parsed) {
    payload = event.payload;
  } else if (fields.payload) {
    try {
      payload = JSON.parse(fields.payload);
    } catch {
      payload = fields.payload;
    }
  }

  const ms = Number(id.split("-")[0]);
  return {
    id,
    eventType: event.type ?? fields.eventType ?? fields.event_type ?? "unknown",
    payload,
    projectId: payload?.projectId ?? payload?.project_id ?? fields.projectId,
    error: dlq?.reason ?? fields.error ?? fields.reason ?? "Dead letter payload",
    timestamp:
      dlq?.ackedAt ??
      fields.timestamp ??
      (Number.isFinite(ms) ? new Date(ms).toISOString() : new Date().toISOString()),
    event: parsed ? event : null,
    originalStream: dlq?.originalStream,
    fields,
  };
}

/** Postgres errors on a non-uuid in a uuid column; callers answer 404 instead. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === "string" && UUID_RE.test(v);

/** Opaque position in the delivery log: a row's full-precision timestamp and id. */
export function encodeLogCursor(ts: string, id: string): string {
  return Buffer.from(JSON.stringify([ts, id])).toString("base64url");
}

const CURSOR_TS_RE =
  /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d{1,6})?(Z|[+-](0\d|1[0-5])(:?[0-5]\d){0,2})$/;

function isCursorTime(ts: string): boolean {
  const m = CURSOR_TS_RE.exec(ts);
  if (!m || m[1] === "0000") return false;
  const ms = Date.parse(`${m[1]}T${m[2]}Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().startsWith(`${m[1]}T${m[2]}`);
}

export function decodeLogCursor(
  cursor: string | null | undefined,
): { ts: string; id: string } | null {
  if (!cursor) return null;
  let ts: unknown;
  let id: unknown;
  if (/^\d+$/.test(cursor)) {
    // Cursors handed out before this format were a millisecond timestamp.
    const date = new Date(Number(cursor));
    if (Number.isNaN(date.getTime())) return null;
    [ts, id] = [date.toISOString(), "ffffffff-ffff-ffff-ffff-ffffffffffff"];
  } else {
    try {
      [ts, id] = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    } catch {
      return null;
    }
  }
  return typeof ts === "string" && isUuid(id) && isCursorTime(ts) ? { ts, id } : null;
}

/** A LIKE pattern matching `term` anywhere, its own wildcards escaped. */
export function contains(term: string): string {
  return `%${term.replace(/[\\%_]/g, "\\$&")}%`;
}

export function getQueryParam(ctx: RouteContext, key: string): string | undefined {
  return ctx.query.get(key) ?? undefined;
}

/** `?limit=` clamped to [1, max]; missing or junk gives `fallback` (`undefined` = no limit). */
export function parseLimit<F extends number | undefined>(
  ctx: RouteContext,
  fallback: F,
  max = 100,
): number | F {
  const n = parseInt(getQueryParam(ctx, "limit") ?? "", 10);
  return Number.isNaN(n) ? fallback : Math.min(Math.max(n, 1), max);
}
