import type { NotificationChannel, NotificationDispatchedPayload } from "@/index.js";

// Implement this interface to add a new channel (Email, SMS, APNS, Web Push …).
// Register the implementation with transportRegistry at app startup.

export interface DeliveryResult {
  success: boolean;
  providerMessageId?: string;
  invalidToken?: boolean;
  brokenConnection?: boolean;
  error?: string;
  /**
   * `false` marks a failure another attempt cannot fix — a malformed address,
   * a rejected sender. Anything else (an outage, a timeout, a 5xx) is retried
   * up to the task's `maxAttempts`.
   */
  retryable?: boolean;
  /**
   * The provider is up but over its send rate (a 429, SES throttling).
   * Delivery waits for capacity as it does at a local limit: the send is not a
   * failed attempt and doesn't count toward the circuit breaker.
   */
  throttled?: boolean;
}

export interface WebhookEvent {
  providerMessageId: string;
  status: "opened" | "clicked" | "bounced" | "complained" | "unsubscribed";
  timestamp?: Date;
  /**
   * The address the event concerns. Required to suppress it — without this a
   * bounce or unsubscribe can be logged but not acted on, because the delivery
   * log records the message, not the destination.
   */
  recipient?: string;
  /**
   * Whether a bounce is permanent. Only hard bounces suppress; a soft bounce is
   * a full mailbox or a temporary outage and the address is still good. Left
   * undefined by providers that do not distinguish them, which is treated as
   * soft — the conservative reading, since wrongly suppressing a live address
   * silently stops mail the person still wants.
   */
  bounceType?: "hard" | "soft";
  /** Provider detail worth keeping: the clicked URL, the bounce description. */
  metadata?: Record<string, unknown>;
}

export interface Transport {
  readonly channel: NotificationChannel;
  readonly limits?: { limit: number; windowSeconds: number };
  send(task: NotificationDispatchedPayload): Promise<DeliveryResult>;
  /**
   * Whether this provider can send to `destination`, for providers that share
   * a channel but not an address format (a Web Push subscription is not an FCM
   * token). Delivery skips one that says no, before its rate limit. Omitted,
   * it takes every destination.
   */
  accepts?: (destination: string) => boolean;
  /** Releases held connections. `NotifkitServer.stop()` calls it after delivery stops. */
  close?: () => void | Promise<void>;

  webhookPath?: string;
  /**
   * Handles the one-time GET verification handshake some providers require
   * before they'll start POSTing to a webhook URL (e.g. Meta's hub.challenge
   * subscribe flow). Return the raw challenge string to echo back, or
   * undefined to reject the request. Providers that don't require this
   * (Resend, etc.) simply omit it.
   */
  verifyWebhookChallenge?: (
    query: URLSearchParams,
  ) => Promise<string | undefined> | string | undefined;
  verifyWebhook?: (
    rawBody: string,
    headers: Record<string, string | string[] | undefined>,
  ) => Promise<boolean> | boolean;
  parseWebhook?: (
    body: any,
    rawBody?: string,
    headers?: Record<string, string | string[] | undefined>,
  ) => Promise<WebhookEvent[]>;

  connection?: {
    connect(input: { code: string; redirectUri: string }): Promise<{
      teamId: string;
      botUserId: string;
      displayName: string;
      credentials: Record<string, string>;
    }>;
    build(credentials: Record<string, string>): Transport;
    destinations(
      credentials: Record<string, string>,
      cursor?: string,
    ): Promise<
      | {
          destinations: { id: string; name: string }[];
          nextCursor?: string;
        }
      | { brokenConnection: true; error: string }
    >;
  };
}

class TransportRegistry {
  private readonly transports = new Map<string, { transport: Transport; priority: number }[]>();

  register(transport: Transport, priority: number = 0): void {
    const list = this.transports.get(transport.channel) || [];
    list.push({ transport, priority });
    // Sort descending so higher priority is first
    list.sort((a, b) => b.priority - a.priority);
    this.transports.set(transport.channel, list);
  }

  get(channel: NotificationChannel): Transport | undefined {
    const list = this.transports.get(channel);
    return list && list.length > 0 ? list[0]?.transport : undefined;
  }

  getAll(channel: NotificationChannel): Transport[] {
    const list = this.transports.get(channel);
    return list ? list.map((item) => item.transport) : [];
  }

  registeredChannels(): string[] {
    return [...this.transports.keys()];
  }
}

export const transportRegistry = new TransportRegistry();

export function registerTransport(transport: Transport, priority: number = 0): void {
  transportRegistry.register(transport, priority);
}
