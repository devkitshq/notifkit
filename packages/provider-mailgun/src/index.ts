import { createHmac, timingSafeEqual } from "node:crypto";
import type {
  DeliveryResult,
  Logger,
  NotificationDispatchedPayload,
  Transport,
  WebhookEvent,
} from "notifkit";

/** Mailgun's US API. Accounts in the EU region use https://api.eu.mailgun.net. */
const DEFAULT_BASE_URL = "https://api.mailgun.net";

/** Route the webhook is mounted at, once a webhook signing key is configured. */
const WEBHOOK_PATH = "/webhooks/mailgun";

/**
 * How old a webhook's signed timestamp may be. Mailgun asks for a check that
 * isn't "too aggressive"; replays inside the window are caught by the token
 * cache instead.
 */
const DEFAULT_WEBHOOK_MAX_AGE_SECONDS = 15 * 60;

/** Tokens remembered at most, so a flood of signed webhooks can't grow memory. */
const MAX_SEEN_TOKENS = 50_000;

/**
 * One plain address. Anything else (a list, a display name, a line break) is
 * refused: Mailgun would read `a@x.com, b@y.com` as two recipients.
 */
const ADDRESS = /^[^\s@,;<>"]+@[^\s@,;<>"]+$/;

export interface MailgunTransportOptions {
  /** A Mailgun API key (Account settings → API keys), sent as `api:<key>`. */
  apiKey: string;
  /** The sending domain, as Mailgun lists it (`mg.example.com`, or the sandbox domain). */
  domain: string;
  /**
   * Sender used for any template that does not name its own, on the sending
   * domain. A template may override it with a `from` in its content.
   */
  from: string;
  /** `https://api.mailgun.net` by default; `https://api.eu.mailgun.net` for EU accounts. */
  baseUrl?: string;
  /**
   * The HTTP webhook signing key (Settings → API security), not the API key.
   * The webhook route is only mounted when it is set, because an unverifiable
   * event is an anonymous, forgeable write into delivery history.
   */
  webhookSigningKey?: string;
  /** How old a webhook may be, in seconds. 15 minutes by default. */
  webhookMaxAgeSeconds?: number;
  logger?: Logger;
  limits?: { limit: number; windowSeconds: number };
}

export class MailgunTransport implements Transport {
  readonly channel = "email" as const;
  readonly webhookPath?: string;
  readonly limits?: { limit: number; windowSeconds: number };

  private readonly messagesUrl: string;
  private readonly authorization: string;
  private readonly from: string;
  private readonly webhookSigningKey?: string;
  private readonly webhookMaxAgeSeconds: number;
  private readonly logger?: Logger;
  /** Webhook tokens already honoured, with when each may be forgotten (ms). */
  private readonly seenTokens = new Map<string, number>();

  constructor({
    apiKey,
    domain,
    from,
    baseUrl = DEFAULT_BASE_URL,
    webhookSigningKey,
    webhookMaxAgeSeconds = DEFAULT_WEBHOOK_MAX_AGE_SECONDS,
    logger,
    limits = { limit: 1000, windowSeconds: 10 },
  }: MailgunTransportOptions) {
    // A wrong setting fails every send the same way: fail at startup instead.
    if (!apiKey?.trim()) throw new Error("Mailgun apiKey is required");
    if (!domain?.trim() || /[/\s]/.test(domain.trim())) {
      throw new Error(`Mailgun domain must be a domain name, got ${JSON.stringify(domain)}`);
    }
    if (!from?.trim()) throw new Error("Mailgun from is required");
    const url = new URL(baseUrl);
    if (url.protocol !== "https:") {
      throw new Error(`Mailgun baseUrl must be an https URL, got ${url.protocol}`);
    }
    if (!(Number.isFinite(webhookMaxAgeSeconds) && webhookMaxAgeSeconds > 0)) {
      throw new Error(
        `webhookMaxAgeSeconds must be a positive number, got ${webhookMaxAgeSeconds}`,
      );
    }

    const base = url.href.replace(/\/+$/, "");
    this.messagesUrl = `${base}/v3/${encodeURIComponent(domain.trim())}/messages`;
    this.authorization = `Basic ${Buffer.from(`api:${apiKey.trim()}`).toString("base64")}`;
    this.from = from;
    this.webhookSigningKey = webhookSigningKey?.trim() || undefined;
    this.webhookMaxAgeSeconds = webhookMaxAgeSeconds;
    this.logger = logger;
    this.limits = limits;
    if (this.webhookSigningKey) this.webhookPath = WEBHOOK_PATH;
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
      // The email channel is this provider's alone: an address that can't be
      // one is dead for every send.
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

    const form = new URLSearchParams();
    // A template may carry its own sender, so one transport can serve
    // no-reply@ for receipts and news@ for campaigns.
    form.set("from", firstText(content["from"]) ?? this.from);
    form.set("to", to);
    form.set("subject", firstText(content["subject"], content["title"]) ?? "Notification");
    if (text) form.set("text", text);
    // A text-only template gets an HTML part built from its text, escaped:
    // the text was rendered unescaped, so a variable holding markup would
    // otherwise become live HTML.
    form.set("html", html ?? textToHtml(text!));
    const replyTo = firstText(content["replyTo"]);
    if (replyTo) form.set("h:Reply-To", replyTo);
    // The List-Unsubscribe pair the engine attaches to topic-bearing mail:
    // what makes the inbox show a real unsubscribe button.
    for (const [name, value] of Object.entries(task.deliveryOptions?.headers ?? {})) {
      form.set(`h:${name}`, value);
    }

    try {
      const res = await fetch(this.messagesUrl, {
        method: "POST",
        headers: {
          Authorization: this.authorization,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: form.toString(),
        // Mailgun answers the request itself. A redirect would turn the POST
        // into a GET that sends nothing.
        redirect: "manual",
        // Delivery aborts this when the send runs past its timeout. Called on
        // its own, a send gets the same timeout.
        signal:
          (task as { signal?: AbortSignal }).signal ??
          AbortSignal.timeout(task.deliveryOptions?.timeoutMs ?? 10_000),
      });
      const text = await res.text().catch(() => "");
      const data = parseJson(text);

      if (!res.ok) {
        const reason = errorReason(data, text) ?? `HTTP ${res.status}`;
        // Mailgun refuses an address it can't parse with "to parameter is not
        // a valid address": the address itself is wrong, not the account or
        // the moment. The same words about `from` are our configuration.
        const invalidToken =
          res.status === 400 && /^to parameter is not a valid address/i.test(reason);
        this.logger?.warn(
          { taskId: task.taskId, status: res.status, error: reason, invalidToken },
          "Mailgun send failed",
        );
        return {
          success: false,
          ...(invalidToken ? { invalidToken: true } : {}),
          ...(isPermanentStatus(res.status) ? { retryable: false } : {}),
          ...(res.status === 429 ? { throttled: true } : {}),
          error: `Mailgun error ${res.status}: ${reason}`,
        };
      }

      // Mailgun answers a send with the message id. A reply without one came
      // from something else, so there is no sign the message was queued.
      const id = typeof data?.["id"] === "string" ? messageId(data["id"]) : "";
      if (!id) {
        this.logger?.warn(
          { taskId: task.taskId, status: res.status },
          "Mailgun reply has no message id",
        );
        return {
          success: false,
          retryable: false,
          error: `Mailgun answered ${res.status} without a message id, so the send is unconfirmed`,
        };
      }
      this.logger?.debug({ taskId: task.taskId, providerMessageId: id }, "Mailgun email queued");
      return { success: true, providerMessageId: id };
    } catch (err) {
      // A network error or a timeout: worth another attempt.
      const error = err as Error;
      this.logger?.warn({ taskId: task.taskId, error: error.message }, "Mailgun send threw");
      return { success: false, error: error.message };
    }
  }

  /**
   * Signature gate for the route mounted at `webhookPath`.
   *
   * Mailgun signs `timestamp + token` with the webhook signing key (HMAC-SHA256,
   * hex) and puts all three in the body's `signature`. As Mailgun recommends,
   * a stale timestamp and a token already seen are refused too, so a captured
   * webhook can't be played again. Fail closed on every missing piece.
   */
  verifyWebhook(
    rawBody: string,
    _headers?: Record<string, string | string[] | undefined>,
  ): boolean {
    const signed = this.verifySignature(rawBody);
    if (!signed) return false;

    const now = Date.now();
    if (this.seenTokens.has(signed.token)) {
      this.logger?.warn("Mailgun webhook rejected: token already used (replay)");
      return false;
    }
    if (this.seenTokens.size >= MAX_SEEN_TOKENS) {
      for (const [token, expires] of this.seenTokens) {
        if (expires <= now) this.seenTokens.delete(token);
      }
      // Still full of live tokens: forget the oldest rather than grow.
      if (this.seenTokens.size >= MAX_SEEN_TOKENS) {
        this.seenTokens.delete(this.seenTokens.keys().next().value!);
      }
    }
    // A token needs remembering only while its timestamp would still pass.
    this.seenTokens.set(signed.token, signed.timestamp * 1000 + this.webhookMaxAgeSeconds * 1000);
    return true;
  }

  async parseWebhook(
    _payload: unknown,
    rawBody?: string,
    _headers?: Record<string, string | string[] | undefined>,
  ): Promise<WebhookEvent[]> {
    // Verify again rather than trusting the caller, and read the verified
    // body. verifyWebhook already took this request's token, so only the
    // signature and its age are checked here.
    const signed = rawBody === undefined ? null : this.verifySignature(rawBody);
    if (!signed) return [];

    const event = signed.eventData;
    const name = event["event"];
    const providerMessageId = messageId(
      (event["message"] as { headers?: Record<string, unknown> } | undefined)?.headers?.[
        "message-id"
      ],
    );
    if (typeof name !== "string" || !providerMessageId) {
      this.logger?.warn("Mailgun webhook malformed or missing message-id");
      return [];
    }

    let status: WebhookEvent["status"];
    let bounceType: WebhookEvent["bounceType"] | undefined;
    switch (name) {
      case "failed":
        status = "bounced";
        // Mailgun gives up only on a permanent failure; anything else it will
        // try again, so it must never suppress the address.
        bounceType = event["severity"] === "permanent" ? "hard" : "soft";
        break;
      case "complained":
        status = "complained";
        break;
      case "unsubscribed":
        status = "unsubscribed";
        break;
      case "opened":
        status = "opened";
        break;
      case "clicked":
        status = "clicked";
        break;
      default:
        // accepted, delivered, stored…: progress the delivery log already infers.
        this.logger?.debug({ event: name }, "Mailgun webhook ignored (untracked event)");
        return [];
    }

    const metadata: Record<string, unknown> = { event: name };
    if (typeof event["severity"] === "string") metadata["severity"] = event["severity"];
    if (typeof event["reason"] === "string") metadata["reason"] = event["reason"];
    const delivery = event["delivery-status"] as Record<string, unknown> | undefined;
    if (delivery && typeof delivery === "object") {
      if (typeof delivery["code"] === "number") metadata["code"] = delivery["code"];
      const detail = firstText(delivery["description"], delivery["message"]);
      if (detail) metadata["detail"] = detail;
    }
    if (status === "clicked" && typeof event["url"] === "string") metadata["url"] = event["url"];

    const recipient = typeof event["recipient"] === "string" ? event["recipient"] : undefined;
    const at = event["timestamp"];
    const timestamp = typeof at === "number" ? new Date(at * 1000) : new Date();

    this.logger?.info(
      { providerMessageId, status, event: name, severity: event["severity"] },
      "Mailgun webhook mapped to notifkit status",
    );
    return [
      {
        providerMessageId,
        status,
        timestamp,
        ...(recipient ? { recipient } : {}),
        ...(bounceType ? { bounceType } : {}),
        metadata,
      },
    ];
  }

  /**
   * The signed parts of a webhook body, if the signature is Mailgun's and the
   * timestamp is recent enough; null otherwise.
   */
  private verifySignature(
    rawBody: string,
  ): { token: string; timestamp: number; eventData: Record<string, unknown> } | null {
    if (!this.webhookSigningKey) {
      this.logger?.error(
        "Mailgun webhook rejected: webhookSigningKey is not configured, cannot verify signature",
      );
      return null;
    }
    const body = parseJson(rawBody);
    const signature = body?.["signature"] as Record<string, unknown> | undefined;
    const eventData = body?.["event-data"];
    const timestamp = signature?.["timestamp"];
    const token = signature?.["token"];
    const hex = signature?.["signature"];
    if (
      typeof timestamp !== "string" ||
      typeof token !== "string" ||
      typeof hex !== "string" ||
      !token ||
      !/^\d+$/.test(timestamp) ||
      !isRecord(eventData)
    ) {
      this.logger?.warn("Mailgun webhook rejected: missing signature or event-data");
      return null;
    }

    const expected = createHmac("sha256", this.webhookSigningKey)
      .update(timestamp + token)
      .digest();
    const given = Buffer.from(hex, "hex");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      this.logger?.warn("Mailgun webhook signature verification failed");
      return null;
    }

    const age = Date.now() / 1000 - Number(timestamp);
    // A minute of clock skew is allowed the other way.
    if (age > this.webhookMaxAgeSeconds || age < -60) {
      this.logger?.warn(
        { ageSeconds: Math.round(age) },
        "Mailgun webhook rejected: stale timestamp",
      );
      return null;
    }
    return { token, timestamp: Number(timestamp), eventData };
  }
}

/** A Mailgun message id without the angle brackets the send reply wraps it in. */
function messageId(value: unknown): string {
  return typeof value === "string" ? value.trim().replace(/^<|>$/g, "") : "";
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
 */
function isPermanentStatus(status: number): boolean {
  return status >= 300 && status < 500 && status !== 408 && status !== 429;
}

/** `message` from Mailgun's JSON error, or a text body (`Forbidden`) cut to 200 characters. */
function errorReason(data: Record<string, unknown> | undefined, text: string): string | undefined {
  const message = data?.["message"];
  if (typeof message === "string" && message.trim()) return message.trim();
  if (data) return undefined;
  const trimmed = text.trim();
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
