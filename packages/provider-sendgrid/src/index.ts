import { createPublicKey, verify } from "node:crypto";
import type {
  DeliveryResult,
  Logger,
  NotificationDispatchedPayload,
  Transport,
  WebhookEvent,
} from "notifkit";

export interface SendGridTransportOptions {
  apiKey: string;
  /**
   * Sender used for any template that does not name its own. Supports plain
   * addresses (`"no-reply@example.com"`) or display names
   * (`"Example <no-reply@example.com>"`).
   */
  from: string;
  /**
   * ECDSA public key from SendGrid's Signed Event Webhook settings (PEM or raw
   * base64 SPKI). Required to accept webhooks at `webhookPath`.
   */
  webhookPublicKey?: string;
  /** Override for EU data residency (`https://api.eu.sendgrid.com`) or tests. */
  baseUrl?: string;
  logger?: Logger;
  limits?: { limit: number; windowSeconds: number };
}

interface SendGridAddress {
  email: string;
  name?: string;
}

interface SendGridEvent {
  event?: string;
  sg_message_id?: string;
  email?: string;
  timestamp?: number;
  url?: string;
  reason?: string;
  type?: string;
}

export class SendGridTransport implements Transport {
  readonly channel = "email" as const;
  readonly webhookPath = "/webhooks/sendgrid";
  readonly limits?: { limit: number; windowSeconds: number };

  private readonly apiKey: string;
  private readonly from: string;
  private readonly webhookPublicKey?: string;
  private readonly baseUrl: string;
  private readonly logger?: Logger;

  constructor({
    apiKey,
    from,
    webhookPublicKey,
    baseUrl = "https://api.sendgrid.com",
    logger,
    limits = { limit: 1000, windowSeconds: 10 },
  }: SendGridTransportOptions) {
    this.apiKey = apiKey;
    this.from = from;
    this.webhookPublicKey = webhookPublicKey;
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.logger = logger;
    this.limits = limits;
  }

  async send(task: NotificationDispatchedPayload): Promise<DeliveryResult> {
    const to = task.destination;
    if (!to) {
      return {
        success: false,
        retryable: false,
        error: "No destination (recipient address) on task",
      };
    }

    const content = task.renderedContent.content as Record<string, unknown>;
    const body = (content.text ?? content.body) as string | undefined;
    const subject = (content.subject as string | undefined) ?? "Notification";
    const htmlBody = (content.htmlBody ?? content.html) as string | undefined;

    const from = typeof content.from === "string" && content.from ? content.from : this.from;
    const replyTo =
      typeof content.replyTo === "string" && content.replyTo ? content.replyTo : undefined;
    const headers = task.deliveryOptions?.headers;

    const html = htmlBody ?? (typeof body === "string" ? textToHtml(body) : undefined);
    const parts: Array<{ type: string; value: string }> = [];
    if (typeof body === "string") {
      parts.push({ type: "text/plain", value: body });
    }
    if (typeof html === "string") {
      parts.push({ type: "text/html", value: html });
    }
    if (parts.length === 0) {
      parts.push({ type: "text/plain", value: "" });
    }

    const payload: Record<string, unknown> = {
      personalizations: [{ to: [parseAddress(to)] }],
      from: parseAddress(from),
      subject,
      content: parts,
      ...(replyTo ? { reply_to: parseAddress(replyTo) } : {}),
      ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
    };

    try {
      const response = await fetch(`${this.baseUrl}/v3/mail/send`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        const message = await extractErrorMessage(response);
        this.logger?.warn(
          { taskId: task.taskId, status: response.status, error: message },
          "SendGrid send failed",
        );

        return {
          success: false,
          ...(isPermanentStatus(response.status) ? { retryable: false } : {}),
          ...(response.status === 429 ? { throttled: true } : {}),
          error: message,
        };
      }

      const providerMessageId = response.headers.get("x-message-id") ?? "";
      this.logger?.debug(
        { taskId: task.taskId, messageId: providerMessageId },
        "SendGrid email sent",
      );
      return { success: true, providerMessageId };
    } catch (err) {
      const error = err as Error;
      this.logger?.error(
        { taskId: task.taskId, error: error.message },
        "SendGrid unexpected error",
      );
      return {
        success: false,
        error: error.message,
      };
    }
  }

  private verifySignature(
    rawBody: string | undefined,
    headers: Record<string, string | string[] | undefined> | undefined,
  ): boolean {
    if (!this.webhookPublicKey) {
      this.logger?.error(
        "SendGrid webhook rejected: webhookPublicKey is not configured, cannot verify signature",
      );
      return false;
    }

    if (!rawBody || !headers) {
      this.logger?.warn(
        "SendGrid webhook rejected: raw body or headers unavailable for verification",
      );
      return false;
    }

    const lower: Record<string, string> = {};
    for (const [key, val] of Object.entries(headers)) {
      if (Array.isArray(val)) lower[key.toLowerCase()] = val.join(" ");
      else if (val) lower[key.toLowerCase()] = val;
    }

    const signature = lower["x-twilio-email-event-webhook-signature"];
    const timestamp = lower["x-twilio-email-event-webhook-timestamp"];

    if (!signature || !timestamp) {
      this.logger?.warn("SendGrid webhook rejected: missing signature headers");
      return false;
    }

    try {
      const key = createPublicKey(toPublicKeyPem(this.webhookPublicKey));
      const payload = Buffer.from(`${timestamp}${rawBody}`, "utf8");
      const decodedSignature = Buffer.from(signature, "base64");
      return verify("sha256", payload, key, decodedSignature);
    } catch (err) {
      this.logger?.warn(
        { error: (err as Error).message },
        "SendGrid webhook signature verification failed",
      );
      return false;
    }
  }

  verifyWebhook(rawBody: string, headers: Record<string, string | string[] | undefined>): boolean {
    return this.verifySignature(rawBody, headers);
  }

  async parseWebhook(
    _body: unknown,
    rawBody?: string,
    headers?: Record<string, string | string[] | undefined>,
  ): Promise<WebhookEvent[]> {
    if (!this.verifySignature(rawBody, headers) || !rawBody) {
      return [];
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      this.logger?.warn("SendGrid webhook rejected: invalid JSON payload");
      return [];
    }

    if (!Array.isArray(parsed)) {
      this.logger?.warn("SendGrid webhook rejected: expected an array of events");
      return [];
    }

    const events: WebhookEvent[] = [];

    for (const item of parsed as SendGridEvent[]) {
      if (!item || typeof item !== "object" || !item.event || !item.sg_message_id) {
        continue;
      }

      let status: WebhookEvent["status"];
      let bounceType: WebhookEvent["bounceType"];

      switch (item.event) {
        case "bounce":
          status = "bounced";
          bounceType = "hard";
          break;
        case "blocked":
        case "deferred":
          status = "bounced";
          bounceType = "soft";
          break;
        case "spamreport":
          status = "complained";
          break;
        case "unsubscribe":
        case "group_unsubscribe":
          status = "unsubscribed";
          break;
        case "open":
          status = "opened";
          break;
        case "click":
          status = "clicked";
          break;
        default:
          this.logger?.debug(
            { event: item.event },
            "SendGrid webhook ignored (untracked event type)",
          );
          continue;
      }

      // SendGrid appends a filter suffix (`.filterdrecv-...`) to `sg_message_id`;
      // the prefix before the first dot matches the `X-Message-Id` returned on send.
      const providerMessageId = item.sg_message_id.split(".")[0] ?? item.sg_message_id;

      const metadata: Record<string, unknown> = {};
      if (status === "clicked" && item.url) metadata["url"] = item.url;
      if (item.reason) metadata["reason"] = item.reason;
      if (item.type) metadata["bounceType"] = item.type;

      events.push({
        providerMessageId,
        status,
        timestamp:
          typeof item.timestamp === "number" ? new Date(item.timestamp * 1000) : new Date(),
        ...(item.email ? { recipient: item.email } : {}),
        ...(bounceType ? { bounceType } : {}),
        ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
      });
    }

    return events;
  }
}

function parseAddress(input: string): SendGridAddress {
  const match = input.match(/^\s*(?:"?([^"<]+?)"?\s*)?<([^>]+)>\s*$/);
  if (match && match[2]) {
    const name = match[1]?.trim();
    const email = match[2].trim();
    return name ? { email, name } : { email };
  }
  return { email: input.trim() };
}

function toPublicKeyPem(key: string): string {
  const trimmed = key.trim();
  if (trimmed.includes("BEGIN PUBLIC KEY")) {
    return trimmed;
  }
  const wrapped =
    trimmed
      .replace(/\s+/g, "")
      .match(/.{1,64}/g)
      ?.join("\n") ?? trimmed;
  return `-----BEGIN PUBLIC KEY-----\n${wrapped}\n-----END PUBLIC KEY-----`;
}

async function extractErrorMessage(response: Response): Promise<string> {
  try {
    const text = await response.text();
    if (!text) return `SendGrid API error (${response.status})`;
    try {
      const json = JSON.parse(text) as { errors?: Array<{ message?: string }> };
      const first = json.errors?.[0]?.message;
      if (first) return first;
    } catch {
      // Non-JSON error body
    }
    return text;
  } catch {
    return `SendGrid API error (${response.status})`;
  }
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

function isPermanentStatus(status: number | null | undefined): boolean {
  return (
    typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429
  );
}
