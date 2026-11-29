import type { DeliveryResult, Transport } from "notifkit";
import type { NotificationDispatchedPayload, Logger } from "notifkit";

export interface TeamsTransportOptions {
  logger?: Logger;
  /**
   * Teams throttles a webhook that gets more than four requests a second.
   * Tighten this if several templates share one workflow and could burst together.
   */
  limits?: { limit: number; windowSeconds: number };
}

// Hosts Power Automate serves "When a Teams webhook request is received"
// triggers from, per cloud: public, US Government (GCC, GCC High, DoD) and 21Vianet.
const ALLOWED_WORKFLOWS_HOST_SUFFIXES = [
  ".logic.azure.com",
  ".api.powerplatform.com",
  ".logic.azure.us",
  ".api.gov.powerplatform.microsoft.us",
  ".api.high.powerplatform.microsoft.us",
  ".api.appsplatform.us",
  ".logic.azure.cn",
  ".api.powerplatform.partner.microsoftonline.cn",
];

export function isValidTeamsWebhookUrl(url: URL): boolean {
  if (url.protocol !== "https:") return false;
  const hostname = url.hostname.toLowerCase();
  return ALLOWED_WORKFLOWS_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix));
}

export class TeamsTransport implements Transport {
  readonly channel = "teams" as const;
  readonly limits?: { limit: number; windowSeconds: number };

  private readonly logger?: Logger;

  constructor({ logger, limits = { limit: 4, windowSeconds: 1 } }: TeamsTransportOptions = {}) {
    this.logger = logger;
    this.limits = limits;
  }

  async send(task: NotificationDispatchedPayload): Promise<DeliveryResult> {
    const webhookUrl = task.destination;
    if (!webhookUrl) {
      return {
        success: false,
        retryable: false,
        error: "No destination (Teams Workflows webhook URL) on task",
      };
    }

    const content = task.renderedContent.content as any;
    const body = content.text || content.body;
    const subject = content.subject;
    // A template may carry a full Adaptive Card of its own, like Discord's `embeds`.
    const card =
      content.card && typeof content.card === "object" && !Array.isArray(content.card)
        ? content.card
        : {
            type: "AdaptiveCard",
            version: "1.4",
            body: [
              ...(subject
                ? [{ type: "TextBlock", text: subject, weight: "Bolder", wrap: true }]
                : []),
              ...(body ? [{ type: "TextBlock", text: body, wrap: true }] : []),
            ],
          };

    try {
      const url = new URL(webhookUrl);

      if (!isValidTeamsWebhookUrl(url)) {
        this.logger?.warn(
          { taskId: task.taskId, destination: webhookUrl },
          "Invalid Teams webhook URL rejected (SSRF protection)",
        );
        return {
          success: false,
          invalidToken: true,
          retryable: false,
          error:
            "Invalid Teams webhook URL: destination must be an https:// Power Automate Workflows webhook URL",
        };
      }

      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "message",
          attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", content: card }],
        }),
        // Delivery aborts this when the send times out, so a late request
        // cannot land after its retry.
        signal: (task as { signal?: AbortSignal }).signal,
      });

      if (!res.ok) {
        const errorBody = await res.text();
        // A deleted workflow answers 404 for every future request, so the
        // contact should be deactivated rather than retried.
        const invalidToken = res.status === 404;

        this.logger?.warn(
          { taskId: task.taskId, status: res.status, errorBody },
          "Teams send failed",
        );

        return {
          success: false,
          invalidToken,
          ...(isPermanentStatus(res.status) ? { retryable: false } : {}),
          ...(res.status === 429 ? { throttled: true } : {}),
          error: `Teams webhook error ${res.status}: ${errorBody}`,
        };
      }

      // Workflows answers 202 with no message id.
      this.logger?.debug({ taskId: task.taskId }, "Teams message sent");
      return { success: true, providerMessageId: "" };
    } catch (err) {
      const error = err as Error;
      this.logger?.error({ taskId: task.taskId, error: error.message }, "Teams unexpected error");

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
