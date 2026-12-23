import type { DeliveryResult, Transport } from "notifkit";
import type { NotificationDispatchedPayload, Logger } from "notifkit";

const WEB_API_URL = "https://slack.com/api/chat.postMessage";
const INCOMING_WEBHOOK_PREFIX = "https://hooks.slack.com/";

// Errors chat.postMessage returns for a destination that is dead, not one
// that is merely temporarily rejected (rate limits, outages). Only these
// suppress the contact.
// https://api.slack.com/methods/chat.postMessage#errors
const INVALID_DESTINATION_ERRORS = new Set([
  "channel_not_found",
  "is_archived",
  "channel_is_archived",
  "user_not_found",
  // Not account_inactive: that is our own token's user or workspace being gone.
  "not_in_channel",
]);

const DEAD_TOKEN_ERRORS = new Set(["invalid_auth", "token_revoked", "account_inactive"]);

// The chat.postMessage errors a later attempt can get past. The Web API
// answers nearly every error with HTTP 200 and a code, so the code, not the
// status, says whether to try again; every other code (a bad token, a
// malformed message, a dead channel) will be refused again.
const RATE_LIMIT_ERRORS = new Set(["ratelimited", "rate_limited"]);
const RETRYABLE_ERRORS = new Set([
  ...RATE_LIMIT_ERRORS,
  "internal_error",
  "fatal_error",
  "service_unavailable",
  "request_timeout",
  "team_added_to_org",
]);

// Incoming webhooks report the same class of failure as plain-text response
// bodies rather than a JSON error code.
// https://api.slack.com/messaging/webhooks#handling_errors
const INVALID_WEBHOOK_BODIES = new Set(["channel_not_found", "channel_is_archived", "no_service"]);

export interface SlackTransportOptions {
  /**
   * Bot or user OAuth token (xoxb-.../xoxp-...) used for chat.postMessage.
   * Not needed if every recipient's destination is a full Incoming Webhook
   * URL, which needs no token at all.
   */
  botToken?: string;
  /** Alias for `botToken` — same field, whichever name reads naturally. */
  token?: string;
  /**
   * Fallback Incoming Webhook URL used when a message names no destination
   * of its own (no contact target, no template `channel` override). Lets a
   * single-channel integration skip per-recipient contacts entirely.
   */
  webhookUrl?: string;
  /**
   * Purely descriptive — included in log lines so several Slack app
   * installations stay distinguishable when more than one transport is
   * registered. Has no effect on how messages are authenticated or sent.
   */
  appId?: string;
  clientId?: string;
  clientSecret?: string;
  logger?: Logger;
  limits?: { limit: number; windowSeconds: number };
}

export class SlackTransport implements Transport {
  readonly connection: NonNullable<Transport["connection"]>;
  readonly channel = "slack" as const;
  readonly limits?: { limit: number; windowSeconds: number };

  private readonly botToken?: string;
  private readonly webhookUrl?: string;
  private readonly appId?: string;
  private readonly logger?: Logger;

  constructor({
    botToken,
    token,
    webhookUrl,
    appId,
    clientId,
    clientSecret,
    logger,
    // Slack's own guidance for chat.postMessage is roughly one message per
    // second per channel; this is a conservative workspace-wide default, not
    // a promise, so callers on a higher app tier should raise it.
    limits = { limit: 50, windowSeconds: 60 },
  }: SlackTransportOptions = {}) {
    this.botToken = botToken ?? token;
    this.webhookUrl = webhookUrl;
    this.appId = appId;
    this.logger = logger;
    this.limits = limits;

    this.connection = {
      async connect({ code, redirectUri }) {
        if (!clientId || !clientSecret)
          throw new Error("Missing Slack OAuth credentials", {
            cause: "missing_oauth_credentials",
          });
        const response = await fetch("https://slack.com/api/oauth.v2.access", {
          method: "POST",
          body: new URLSearchParams({
            client_id: clientId,
            client_secret: clientSecret,
            code,
            redirect_uri: redirectUri,
          }),
          signal: AbortSignal.timeout(10_000),
        });
        const body = (await response.json()) as {
          ok: boolean;
          error?: string;
          team?: { id: string; name: string };
          bot_user_id?: string;
          access_token?: string;
        };
        if (
          !response.ok ||
          !body.ok ||
          !body.team?.id ||
          !body.team.name ||
          !body.bot_user_id ||
          !body.access_token
        )
          throw new Error("Slack install failed", {
            cause: body.error ?? (response.ok ? "invalid_response" : `http_${response.status}`),
          });
        return {
          teamId: body.team.id,
          displayName: body.team.name,
          botUserId: body.bot_user_id,
          credentials: { botToken: body.access_token },
        };
      },
      build: ({ botToken }) => new SlackTransport({ botToken, appId, logger, limits }),
      async destinations({ botToken }, cursor) {
        const url = new URL("https://slack.com/api/conversations.list");
        url.searchParams.set("types", "public_channel,private_channel");
        url.searchParams.set("exclude_archived", "true");
        if (cursor) url.searchParams.set("cursor", cursor);
        const response = await fetch(url, {
          headers: { Authorization: `Bearer ${botToken}` },
          signal: AbortSignal.timeout(10_000),
        });
        const body = (await response.json()) as {
          ok: boolean;
          error?: string;
          channels?: { id: string; name: string }[];
          response_metadata?: { next_cursor?: string };
        };
        if (!body.ok && body.error && DEAD_TOKEN_ERRORS.has(body.error)) {
          return { brokenConnection: true as const, error: body.error };
        }
        if (!response.ok || !body.ok || !body.channels)
          throw new Error("Slack channel listing failed", {
            cause: body.error ?? (response.ok ? "invalid_response" : `http_${response.status}`),
          });
        return {
          destinations: body.channels.map(({ id, name }) => ({ id, name })),
          nextCursor: body.response_metadata?.next_cursor || undefined,
        };
      },
    };

    if (!!clientId !== !!clientSecret) {
      this.logger?.warn(
        { appId },
        `Slack OAuth installation requires both clientId and clientSecret. Missing ${clientId ? "clientSecret" : "clientId"}.`,
      );
    }
  }

  async send(task: NotificationDispatchedPayload): Promise<DeliveryResult> {
    // `destination` is optional on the contract, so a malformed task can
    // reach a transport without one. Failing here costs one clear error;
    // reaching Slack without one costs an opaque provider rejection.
    const content = task.renderedContent.content as any;

    // A template may pin its own channel (e.g. a shared "system-alerts" room)
    // the same way ResendTransport lets a template pin its own `from` —
    // one transport can then serve both per-recipient DMs and fixed rooms.
    // Falling back to `webhookUrl` covers the single-channel case, where no
    // recipient needs a contact record at all.
    const destination =
      (typeof content.channel === "string" && content.channel) ||
      task.destination ||
      this.webhookUrl;
    if (!destination) {
      return {
        success: false,
        retryable: false,
        error: "No destination (Slack channel/user ID, or webhook URL) on task",
      };
    }

    const text = content.text || content.body;
    const blocks = Array.isArray(content.blocks) ? content.blocks : undefined;
    // Slack always needs `text` for notification previews and accessibility,
    // even when the visible message is carried entirely by `blocks`.
    // Slack messages have no subject line, so a rendered one is bolded onto
    // the first line rather than dropped.
    const subject = typeof content.subject === "string" ? content.subject : undefined;
    const fallbackText =
      (subject && text ? `*${subject}*\n${text}` : text || subject) || "New notification";

    if (destination.startsWith(INCOMING_WEBHOOK_PREFIX)) {
      if (task.connectionId)
        return {
          success: false,
          retryable: false,
          error: "A Slack connection requires a channel or user ID",
        };
      return this.sendViaIncomingWebhook(destination, fallbackText, blocks, task);
    }

    if (!this.botToken) {
      return {
        success: false,
        retryable: false,
        error: "Destination is a Slack channel/user ID but no botToken (or token) is configured",
      };
    }

    return this.sendViaWebApi(destination, fallbackText, blocks, task);
  }

  private async sendViaWebApi(
    channel: string,
    text: string,
    blocks: unknown[] | undefined,
    task: NotificationDispatchedPayload,
  ): Promise<DeliveryResult> {
    try {
      const response = await fetch(WEB_API_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.botToken}`,
          "Content-Type": "application/json; charset=utf-8",
        },
        body: JSON.stringify({ channel, text, ...(blocks ? { blocks } : {}) }),
        // Delivery aborts this when the send times out, so a late request
        // cannot land after its retry.
        signal: (task as { signal?: AbortSignal }).signal,
      });

      const body = (await response.json()) as {
        ok: boolean;
        ts?: string;
        channel?: string;
        error?: string;
      };

      if (!body.ok) {
        if (task.connectionId && body.error && DEAD_TOKEN_ERRORS.has(body.error)) {
          return { success: false, retryable: false, brokenConnection: true, error: body.error };
        }
        const invalidToken = INVALID_DESTINATION_ERRORS.has(body.error ?? "");
        this.logger?.warn(
          { taskId: task.taskId, appId: this.appId, error: body.error, invalidToken },
          "Slack chat.postMessage failed",
        );
        // No code at all is a malformed answer, not a refusal: try again.
        const retryable =
          !body.error ||
          RETRYABLE_ERRORS.has(body.error) ||
          response.status === 429 ||
          response.status >= 500;
        return {
          success: false,
          invalidToken,
          ...(retryable ? {} : { retryable: false }),
          ...(response.status === 429 || RATE_LIMIT_ERRORS.has(body.error ?? "")
            ? { throttled: true }
            : {}),
          error: body.error ?? "Slack API error",
        };
      }

      const providerMessageId = body.ts ? `${body.channel ?? channel}:${body.ts}` : undefined;
      this.logger?.debug(
        { taskId: task.taskId, appId: this.appId, providerMessageId },
        "Slack message sent",
      );
      return { success: true, providerMessageId };
    } catch (err) {
      const error = err as Error;
      this.logger?.error({ taskId: task.taskId, error: error.message }, "Slack unexpected error");
      return { success: false, error: error.message };
    }
  }

  private async sendViaIncomingWebhook(
    url: string,
    text: string,
    blocks: unknown[] | undefined,
    task: NotificationDispatchedPayload,
  ): Promise<DeliveryResult> {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ text, ...(blocks ? { blocks } : {}) }),
        signal: (task as { signal?: AbortSignal }).signal,
      });

      const body = await response.text();

      if (!response.ok || body.trim() !== "ok") {
        const invalidToken = INVALID_WEBHOOK_BODIES.has(body.trim());
        this.logger?.warn(
          { taskId: task.taskId, appId: this.appId, status: response.status, body, invalidToken },
          "Slack incoming webhook failed",
        );
        return {
          success: false,
          invalidToken,
          ...(invalidToken || isPermanentStatus(response.status) ? { retryable: false } : {}),
          ...(response.status === 429 ? { throttled: true } : {}),
          error: body || `HTTP ${response.status}`,
        };
      }

      const providerMessageId = `slack-webhook-${task.taskId}`;
      this.logger?.debug(
        { taskId: task.taskId, appId: this.appId, providerMessageId },
        "Slack webhook message sent",
      );
      return { success: true, providerMessageId };
    } catch (err) {
      const error = err as Error;
      this.logger?.error({ taskId: task.taskId, error: error.message }, "Slack unexpected error");
      return { success: false, error: error.message };
    }
  }
}

/**
 * Whether a refusal with this HTTP status is final. A 4xx says the request
 * itself is wrong, so sending it again cannot succeed; 408 and 429 are the
 * exceptions (the request was fine, the moment was not), as is every 5xx.
 */
function isPermanentStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}
