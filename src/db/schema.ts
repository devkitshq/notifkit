import {
  pgTable,
  varchar,
  text,
  jsonb,
  boolean,
  timestamp,
  primaryKey,
  unique,
  uuid,
  pgEnum,
  time,
  check,
  index,
  integer,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { NotificationChannelSchema, type NotificationChannel } from "../contracts/common.js";

export const channelEnum = pgEnum(
  "channel",
  // zod types .options as a plain array; pgEnum needs a non-empty tuple.
  NotificationChannelSchema.options as [NotificationChannel, ...NotificationChannel[]],
);

export const projects = pgTable("projects", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: varchar("name").notNull(),
  rateLimitRpm: integer("rate_limit_rpm"),
  throttleLimit: integer("throttle_limit"),
  throttleWindowHours: integer("throttle_window_hours"),
  inboxSecret: text("inbox_secret"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id").notNull(),
    externalId: text("external_id").notNull(),
    attributes: jsonb("attributes").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    unq: unique().on(table.projectId, table.externalId),
  }),
);

export const apiKeyRoleEnum = pgEnum("api_key_role", ["admin", "read_only"]);

export const projectApiKeys = pgTable("project_api_keys", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  keyHash: varchar("key_hash").notNull().unique(),
  role: apiKeyRoleEnum("role").notNull().default("admin"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const userSegments = pgTable(
  "user_segments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    segment: varchar("segment").notNull(),
  },
  (table) => ({
    unq: unique().on(table.userId, table.segment),
    segmentIdx: index("segment_idx").on(table.segment),
  }),
);

export const projectConnections = pgTable(
  "project_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    provider: channelEnum("provider").notNull(),
    teamId: text("team_id").notNull(),
    botUserId: text("bot_user_id").notNull(),
    displayName: text("display_name").notNull(),
    credentials: text("credentials").notNull(),
    broken: boolean("broken").notNull().default(false),
  },
  (table) => ({
    workspace: unique("project_connections_workspace").on(
      table.projectId,
      table.provider,
      table.teamId,
    ),
  }),
);

export const userContacts = pgTable(
  "user_contacts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    channel: channelEnum("channel").notNull(),
    target: text("target").notNull(),
    connectionId: uuid("connection_id").references(() => projectConnections.id, {
      onDelete: "set null",
    }),
    label: text("label"),
    isPrimary: boolean("is_primary").notNull().default(false),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    connectionIdx: index("contact_connection_idx").on(table.connectionId),
    unq: unique().on(table.userId, table.channel, table.target),
  }),
);

export const userChannelPreferences = pgTable(
  "user_channel_preferences",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    channel: channelEnum("channel").notNull(),
    enabled: boolean("enabled").notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.userId, table.channel] }),
  }),
);

export const userTopicPreferences = pgTable(
  "user_topic_preferences",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    topic: varchar("topic").notNull(),
    enabled: boolean("enabled").notNull(),
  },
  (table) => ({
    unq: unique().on(table.userId, table.topic),
  }),
);

export const contactTopicPreferences = pgTable(
  "contact_topic_preferences",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    contactId: uuid("contact_id")
      .notNull()
      .references(() => userContacts.id, { onDelete: "cascade" }),
    topic: varchar("topic").notNull(),
    enabled: boolean("enabled").notNull(),
  },
  (table) => ({
    unq: unique().on(table.contactId, table.topic),
  }),
);

export const quietHours = pgTable(
  "quiet_hours",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
    contactId: uuid("contact_id").references(() => userContacts.id, { onDelete: "cascade" }),
    startTime: time("start_time").notNull(),
    endTime: time("end_time").notNull(),
  },
  (table) => ({
    checkOwner: check("check_owner", sql`num_nonnulls(user_id, contact_id) = 1`),
    userIdIdx: index("quiet_hours_user_idx").on(table.userId),
  }),
);

export const templates = pgTable(
  "templates",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    id: varchar("id").notNull(),
    channel: channelEnum("channel").notNull(),
    topics: text("topics").array().notNull(),
    content: jsonb("content").notNull(),
    aiPrompts: jsonb("ai_prompts"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.projectId, table.id] }),
  }),
);

export const messageLogs = pgTable(
  "message_logs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id").notNull(),
    taskId: varchar("task_id").notNull(),
    providerMessageId: varchar("provider_message_id"),
    templateId: varchar("template_id"),
    workflowInstanceId: uuid("workflow_instance_id"),
    channel: channelEnum("channel").notNull(),
    // Delivery attempts are numbered from 1; provider engagement events are not
    // attempts and use 0.
    attempt: integer("attempt").default(1).notNull(),
    /**
     * Discriminates a delivery attempt ("attempt") from a provider engagement
     * event ("opened", "clicked", "bounced", …). Without it an engagement row
     * collides with the delivery row for the same (task, channel, attempt).
     */
    kind: varchar("kind").notNull().default("attempt"),
    status: varchar("status").notNull(),
    /**
     * Groups every message produced by one `notify()` call. Null for sends that
     * did not name a campaign, which is every send made before this column
     * existed — treat null as "unattributed", not as a campaign of its own.
     */
    campaignId: varchar("campaign_id"),
    /**
     * Provider-specific detail that would otherwise be discarded: the clicked
     * URL on a click event, the bounce subtype on a bounce. Deliberately loose
     * — every provider reports these differently.
     */
    metadata: jsonb("metadata"),
    timestamp: timestamp("timestamp", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    // No standalone project_id or task_id index: the composites below lead
    // with project_id, and the unique constraint leads with task_id.
    projectIdTaskIdIdx: index("message_logs_project_task_idx").on(table.projectId, table.taskId),
    providerMsgIdx: index("provider_msg_idx").on(table.providerMessageId),
    projectTimeIdx: index("msg_log_proj_time_idx").on(table.projectId, table.timestamp),
    // For the retention prune, which deletes by age across all projects.
    timeIdx: index("msg_log_time_idx").on(table.timestamp),
    templateIdx: index("msg_log_template_idx").on(table.projectId, table.templateId),
    workflowIdx: index("msg_log_workflow_idx").on(table.projectId, table.workflowInstanceId),
    campaignIdx: index("msg_log_campaign_idx").on(table.projectId, table.campaignId),
    taskChannelAttemptUidx: unique("task_channel_attempt_uidx").on(
      table.taskId,
      table.channel,
      table.attempt,
      table.kind,
    ),
  }),
);

/**
 * Addresses that must not be contacted again on a given channel.
 *
 * Rows are written from provider webhooks (an unsubscribe, a spam complaint, a
 * hard bounce) and by hand through the API. The engine consults this table
 * before dispatching, so a suppression is a hard stop rather than a preference
 * — `priority: "critical"` does not override it. Removing a row is the only way
 * back, and that is deliberately a manual act.
 */
export const suppressions = pgTable(
  "suppressions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id").notNull(),
    channel: channelEnum("channel").notNull(),
    /** The address itself, normalised: email is lower-cased, others stored verbatim. */
    target: varchar("target").notNull(),
    /** `unsubscribed` | `complained` | `bounced` | `manual`. */
    reason: varchar("reason").notNull(),
    /** Where it came from — a provider name, or `api` for a manual entry. */
    source: varchar("source"),
    /** The delivery that triggered it, when a provider webhook is the origin. */
    taskId: varchar("task_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    // One row per address per channel; a second complaint must not error.
    projectChannelTargetUidx: unique("suppression_project_channel_target_uidx").on(
      table.projectId,
      table.channel,
      table.target,
    ),
    projectIdx: index("suppression_project_idx").on(table.projectId),
    // The engine's hot path: "is this address suppressed on this channel?"
    lookupIdx: index("suppression_lookup_idx").on(table.projectId, table.channel, table.target),
  }),
);

export const workflowStatusEnum = pgEnum("workflow_status", [
  "pending",
  "running",
  "completed",
  "failed",
  "canceled",
]);

export const workflowDefinitions = pgTable(
  "workflow_definitions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id").notNull(),
    name: varchar("name").notNull(),
    steps: jsonb("steps").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    nameUnq: unique().on(table.projectId, table.name),
  }),
);

export const workflowInstances = pgTable(
  "workflow_instances",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id").notNull(),
    name: varchar("name").notNull(),
    status: workflowStatusEnum("status").notNull().default("pending"),
    input: jsonb("input").default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    nameIdx: index("workflow_name_idx").on(table.name),
  }),
);

export const workflowSteps = pgTable(
  "workflow_steps",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id").notNull(),
    instanceId: uuid("instance_id")
      .notNull()
      .references(() => workflowInstances.id, { onDelete: "cascade" }),
    stepIndex: varchar("step_index").notNull(), // "0", "1", ... in step order
    action: varchar("action").notNull(), // "notify", "wait", "waitForEvent" or "run"
    output: jsonb("output"),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    unq: unique().on(table.instanceId, table.stepIndex),
  }),
);

export const workflowWaiters = pgTable(
  "workflow_waiters",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id").notNull(),
    instanceId: uuid("instance_id")
      .notNull()
      .references(() => workflowInstances.id, { onDelete: "cascade" }),
    eventName: varchar("event_name").notNull(),
    matchCriteria: jsonb("match_criteria").notNull(), // { userId: "123" }
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    eventIdx: index("waiter_event_idx").on(table.eventName),
    instanceIdx: index("waiter_instance_idx").on(table.instanceId),
    compositeWaitIdx: index("waiter_comp_idx").on(
      table.eventName,
      table.projectId,
      table.expiresAt,
    ),
    matchCriteriaIdx: index("waiter_match_idx").using("gin", table.matchCriteria),
  }),
);

export const deliveryOutbox = pgTable(
  "delivery_outbox",
  {
    taskId: varchar("task_id").notNull(),
    channel: channelEnum("channel").notNull(),
    destination: text("destination").notNull(),
    providerMessageId: varchar("provider_message_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.taskId, table.channel, table.destination] }),
    // The key leads with task_id, so looking up what an address was sent
    // (a user's details) read the whole table.
    destinationIdx: index("delivery_outbox_destination_idx").on(table.destination),
    createdIdx: index("delivery_outbox_created_idx").on(table.createdAt),
  }),
);

/** Messages delivered by the built-in in-app channel: each user's inbox. */
export const inAppMessages = pgTable(
  "in_app_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    taskId: varchar("task_id").notNull().unique(),
    templateId: varchar("template_id"),
    content: jsonb("content").notNull(),
    readAt: timestamp("read_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    userTimeIdx: index("in_app_messages_user_time_idx").on(table.userId, table.createdAt, table.id),
    userUnreadIdx: index("in_app_messages_user_unread_idx")
      .on(table.userId, table.createdAt, table.id)
      .where(sql`${table.readAt} IS NULL`),
    createdIdx: index("in_app_messages_created_idx").on(table.createdAt),
  }),
);

export const scheduledPayloads = pgTable("scheduled_payloads", {
  taskId: varchar("task_id").primaryKey(),
  payload: jsonb("payload").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const adminUsers = pgTable("admin_users", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: varchar("email").notNull().unique(),
  username: varchar("username").unique(),
  passwordHash: varchar("password_hash").notNull(),
  role: varchar("role").notNull().default("admin"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});
