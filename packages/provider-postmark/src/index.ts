import { timingSafeEqual } from "node:crypto";
import type {
  DeliveryResult,
  Logger,
  NotificationDispatchedPayload,
  Transport,
  WebhookEvent,
} from "notifkit";

const SEND_URL = "https://api.postmarkapp.com/email";

/** Route the webhook is mounted at, once webhook credentials are configured. */
const WEBHOOK_PATH = "/webhooks/postmark";

/**
 * One plain address. Anything else (a list, a display name, a line break) is
 * refused before it reaches Postmark, which would read `a@x.com, b@y.com` as
 * two recipients.
 */
const ADDRESS = /^[^\s@,;<>"]+@[^\s@,;<>"]+$/;

/**
 * Bounce types that say the mailbox itself is gone. Postmark has many more
 * (a full mailbox, a DNS error, a block for this sender's reputation…): the
 * address may still work, so those are soft and never suppress it.
 */
const HARD_BOUNCE_TYPES = new Set(["HardBounce", "BadEmailAddress"]);

/**
 * Bounce records that are not a failure to deliver: auto-replies,
 * confirmation requests, notices about the mail server. Nothing to record.
 */
const NOT_A_FAILURE = new Set([
  "AutoResponder",
  "Subscribe",
  "AddressChange",
  "ChallengeVerification",
  "OpenRelayTest",
  "VirusNotification",
  "SpamNotification",
  "InboundError",
  "ManuallyDeactivated",
  "Unconfirmed",
]);

export interface PostmarkTransportOptions {
  /** The Server API token, sent as `X-Postmark-Server-Token`. */
  serverToken: string;
  /**
   * Sender used for any template that does not name its own: a confirmed
   * sender signature, as `no-reply@example.com` or `Acme <no-reply@example.com>`.
   * A template may override it with a `from` in its content.
   */
  from: string;
  /** The message stream to send through, `outbound` by default. */
  messageStream?: string;
  /**
   * Basic-auth credentials Postmark sends with each webhook: put them in the
   * webhook URL (`https://user:password@host/webhooks/postmark`). Postmark
   * doesn't sign webhooks, so these are what keeps the route from accepting
   * anyone's events. The route is only mounted when both are set.
   */
  webhookUsername?: string;
  webhookPassword?: string;
  logger?: Logger;
  limits?: { limit: number; windowSeconds: number };
}

export class PostmarkTransport implements Transport {
  readonly channel = "email" as const;
  readonly webhookPath?: string;
  readonly limits?: { limit: number; windowSeconds: number };

  private readonly serverToken: string;
  private readonly from: string;
  private readonly messageStream: string;
  private readonly webhookAuthorization?: Buffer;
  private readonly logger?: Logger;

  constructor({
    serverToken,
    from,
    messageStream = "outbound",
    webhookUsername,
    webhookPassword,
    logger,
    limits = { limit: 1000, windowSeconds: 10 },
  }: PostmarkTransportOptions) {
    // A wrong setting fails every send the same way: fail at startup instead.
    if (!serverToken?.trim()) throw new Error("Postmark serverToken is required");
    if (!from?.trim()) throw new Error("Postmark from is required");
    if (!messageStream.trim()) throw new Error("Postmark messageStream must not be empty");
    const username = webhookUsername?.trim();
    const password = webhookPassword?.trim();
    if (Boolean(username) !== Boolean(password)) {
      throw new Error(
        "Postmark webhookUsername and webhookPassword go together: set both or neither",
      );
    }
    if (username?.includes(":")) {
      throw new Error("Postmark webhookUsername must not contain ':'");
    }

    this.serverToken = serverToken.trim();
    this.from = from.trim();
    this.messageStream = messageStream.trim();
    if (username && password) {
      this.webhookAuthorization = Buffer.from(
        `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`,
      );
      this.webhookPath = WEBHOOK_PATH;
    }
    this.logger = logger;
    this.limits = limits;
  }

  async send(task: NotificationDispatchedPayload): Promise<DeliveryResult> {
    // `destination` is optional on the contract, so a malformed task can reach
    // a transport without one.
    const to = task.destination?.trim();
    if (!to) {
      return {
        success: false,
        retryable: false,
        error: "No destination (recipient address) on task",
      };
    }
    if (!ADDRESS.test(to)) {
      // An address that can't be one is dead for every send.
      return {
        success: false,
        invalidToken: true,
        retryable: false,
        error: "Destination is not a single email address",
      };
    }

    const content = task.renderedContent.content as Record<string, unknown>;
    const text = firstText(content["text"], content["body"]);
    const html = firstText(content["htmlBody"], content["html"]);
    if (!text && !html) {
      return { success: false, retryable: false, error: "No message body on task" };
    }
    // A template may carry its own sender, so one transport can serve
    // no-reply@ for receipts and news@ for campaigns.
    const from = firstText(content["from"]) ?? this.from;
    const replyTo = firstText(content["replyTo"]);
    // The List-Unsubscribe pair the engine attaches to topic-bearing mail.
    const headers = Object.entries(task.deliveryOptions?.headers ?? {}).map(([Name, Value]) => ({
      Name,
      Value,
    }));

    try {
      const res = await fetch(SEND_URL, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-Postmark-Server-Token": this.serverToken,
        },
        body: JSON.stringify({
          From: from,
          To: to,
          Subject: firstText(content["subject"], content["title"]) ?? "Notification",
          ...(text ? { TextBody: text } : {}),
          // A text-only template gets an HTML part built from its text,
          // escaped: the text was rendered unescaped, so a variable holding
          // markup would otherwise become live HTML.
          HtmlBody: html ?? textToHtml(text!),
          ...(replyTo ? { ReplyTo: replyTo } : {}),
          ...(headers.length > 0 ? { Headers: headers } : {}),
          MessageStream: this.messageStream,
        }),
        // Postmark answers the request itself. A redirect would turn the POST
        // into a GET that sends nothing.
        redirect: "manual",
        // Delivery aborts this when the send runs past its timeout. Called on
        // its own, a send gets the same timeout.
        signal:
          (task as { signal?: AbortSignal }).signal ??
          AbortSignal.timeout(task.deliveryOptions?.timeoutMs ?? 10_000),
      });
      const body = await res.text().catch(() => "");
      const data = parseJson(body);
      const code = typeof data?.["ErrorCode"] === "number" ? data["ErrorCode"] : undefined;

      if (!res.ok || (code !== undefined && code !== 0)) {
        const reason = errorReason(data, body) ?? `HTTP ${res.status}`;
        // ErrorCode 300 naming `To` is the address itself being wrong. 406,
        // an inactive recipient, is Postmark's own suppression (a hard
        // bounce, a complaint, a manual block): final, but the webhooks that
        // caused it are what flag the contact.
        const invalidToken = code === 300 && /'To'/.test(reason);
        this.logger?.warn(
          { taskId: task.taskId, status: res.status, errorCode: code, error: reason, invalidToken },
          "Postmark send failed",
        );
        return {
          success: false,
          ...(invalidToken ? { invalidToken: true } : {}),
          ...(isPermanentStatus(res.status) ? { retryable: false } : {}),
          ...(res.status === 429 ? { throttled: true } : {}),
          error: `Postmark error ${res.status}: ${reason}`,
        };
      }

      // Postmark answers a send with the message id. A reply without one came
      // from something else, so there is no sign the message was accepted.
      const id = typeof data?.["MessageID"] === "string" ? data["MessageID"].trim() : "";
      if (!id) {
        this.logger?.warn(
          { taskId: task.taskId, status: res.status },
          "Postmark reply has no message id",
        );
        return {
          success: false,
          retryable: false,
          error: `Postmark answered ${res.status} without a MessageID, so the send is unconfirmed`,
        };
      }
      this.logger?.debug({ taskId: task.taskId, providerMessageId: id }, "Postmark email sent");
      return { success: true, providerMessageId: id };
    } catch (err) {
      // A network error or a timeout: worth another attempt.
      const error = err as Error;
      this.logger?.warn({ taskId: task.taskId, error: error.message }, "Postmark send threw");
      return { success: false, error: error.message };
    }
  }

  /**
   * Gate for the route mounted at `webhookPath`.
   *
   * Postmark doesn't sign webhooks. It sends the basic-auth credentials put
   * in the webhook URL, which must match the configured ones exactly (compared
   * in constant time). Fail closed when they aren't configured.
   */
  verifyWebhook(_rawBody: string, headers: Record<string, string | string[] | undefined>): boolean {
    if (!this.webhookAuthorization) {
      this.logger?.error(
        "Postmark webhook rejected: webhookUsername and webhookPassword are not configured",
      );
      return false;
    }
    const given = Buffer.from(header(headers, "authorization") ?? "");
    const ok =
      given.length === this.webhookAuthorization.length &&
      timingSafeEqual(given, this.webhookAuthorization);
    if (!ok)
      this.logger?.warn("Postmark webhook rejected: wrong or missing basic-auth credentials");
    return ok;
  }

  async parseWebhook(
    _payload: unknown,
    rawBody?: string,
    headers?: Record<string, string | string[] | undefined>,
  ): Promise<WebhookEvent[]> {
    // Check again rather than trusting the caller, and read the raw body.
    if (rawBody === undefined || !headers || !this.verifyWebhook(rawBody, headers)) return [];
    const record = parseJson(rawBody);
    const event = record ? mapRecord(record) : undefined;
    if (!event) {
      this.logger?.debug(
        { recordType: record?.["RecordType"], type: record?.["Type"] },
        "Postmark webhook ignored (untracked record)",
      );
      return [];
    }
    this.logger?.info(
      {
        providerMessageId: event.providerMessageId,
        status: event.status,
        recordType: record?.["RecordType"],
      },
      "Postmark webhook mapped to notifkit status",
    );
    return [event];
  }
}

/** One Postmark webhook record as a notifkit event, or undefined for one notifkit doesn't track. */
function mapRecord(record: Record<string, unknown>): WebhookEvent | undefined {
  const recordType = record["RecordType"];
  const providerMessageId =
    typeof record["MessageID"] === "string" ? record["MessageID"].trim() : "";
  if (typeof recordType !== "string" || !providerMessageId) return undefined;

  let status: WebhookEvent["status"];
  let bounceType: WebhookEvent["bounceType"] | undefined;
  let at: unknown;
  switch (recordType) {
    case "Bounce": {
      const type = typeof record["Type"] === "string" ? record["Type"] : "";
      if (NOT_A_FAILURE.has(type)) return undefined;
      if (type === "SpamComplaint") status = "complained";
      else if (type === "Unsubscribe") status = "unsubscribed";
      else {
        status = "bounced";
        bounceType = HARD_BOUNCE_TYPES.has(type) ? "hard" : "soft";
      }
      at = record["BouncedAt"];
      break;
    }
    case "SpamComplaint":
      status = "complained";
      at = record["BouncedAt"];
      break;
    case "SubscriptionChange":
      // Only a recipient's own unsubscribe. A suppression after a hard bounce
      // or a complaint comes with its own Bounce or SpamComplaint webhook, and
      // a reactivation is not an event to record.
      if (
        record["SuppressSending"] !== true ||
        record["SuppressionReason"] !== "ManualSuppression" ||
        record["Origin"] !== "Recipient"
      ) {
        return undefined;
      }
      status = "unsubscribed";
      at = record["ChangedAt"];
      break;
    case "Open":
      status = "opened";
      at = record["ReceivedAt"];
      break;
    case "Click":
      status = "clicked";
      at = record["ReceivedAt"];
      break;
    default:
      // Delivery, and anything newer: progress the delivery log already infers.
      return undefined;
  }

  const metadata: Record<string, unknown> = { recordType };
  for (const [key, name] of [
    ["Type", "type"],
    ["Description", "description"],
    ["Details", "details"],
  ] as const) {
    if (typeof record[key] === "string" && record[key]) metadata[name] = record[key];
  }
  if (typeof record["TypeCode"] === "number") metadata["typeCode"] = record["TypeCode"];
  if (typeof record["Inactive"] === "boolean") metadata["inactive"] = record["Inactive"];
  if (status === "clicked" && typeof record["OriginalLink"] === "string") {
    metadata["url"] = record["OriginalLink"];
  }

  const recipient = firstText(record["Email"], record["Recipient"]);
  const time = typeof at === "string" ? new Date(at) : undefined;
  return {
    providerMessageId,
    status,
    timestamp: time && !Number.isNaN(time.getTime()) ? time : new Date(),
    ...(recipient ? { recipient } : {}),
    ...(bounceType ? { bounceType } : {}),
    metadata,
  };
}

function header(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) return (Array.isArray(value) ? value[0] : value)?.trim();
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The first argument that is a non-blank string. */
function firstText(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

function textToHtml(text: string): string {
  const escaped = text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
  return `<p>${escaped.replace(/\r?\n/g, "<br>")}</p>`;
}

/**
 * Whether a refusal with this HTTP status is final. A 4xx says the request
 * itself is wrong, so sending it again cannot succeed; 408 and 429 are the
 * exceptions (the request was fine, the moment was not), as is every 5xx. A
 * 3xx is final too: the redirect was not followed, and would not be next time.
 * A 200 carrying an ErrorCode is a refusal too.
 */
function isPermanentStatus(status: number): boolean {
  return (status >= 300 && status < 500 && status !== 408 && status !== 429) || status === 200;
}

/** Postmark's `Message` with its `ErrorCode`, or a body that isn't its JSON cut to 200 characters. */
function errorReason(data: Record<string, unknown> | undefined, body: string): string | undefined {
  const message = data?.["Message"];
  if (typeof message === "string" && message.trim()) {
    const code = data?.["ErrorCode"];
    return typeof code === "number" ? `${message.trim()} (ErrorCode ${code})` : message.trim();
  }
  if (data) return undefined;
  const trimmed = body.trim();
  if (!trimmed) return undefined;
  return trimmed.length > 200 ? `${trimmed.slice(0, 200)}…` : trimmed;
}

function parseJson(text: string): Record<string, unknown> | undefined {
  try {
    const data: unknown = JSON.parse(text);
    return isRecord(data) ? data : undefined;
  } catch {
    return undefined;
  }
}
