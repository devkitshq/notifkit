import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { TelegramTransport } from "../../packages/provider-telegram/src/index.js";
import { DiscordTransport } from "../../packages/provider-discord/src/index.js";
import { SlackTransport } from "../../packages/provider-slack/src/index.js";
import { TeamsTransport } from "../../packages/provider-teams/src/index.js";
import { WhatsAppTransport } from "../../packages/provider-whatsapp/src/index.js";
import { ResendTransport } from "../../packages/provider-resend/src/index.js";
import { TwilioTransport } from "../../packages/provider-twilio/src/index.js";
import { VonageTransport } from "../../packages/provider-vonage/src/index.js";
import { NtfyTransport } from "../../packages/provider-ntfy/src/index.js";
import { ConsoleTransport } from "../../packages/provider-console/src/index.js";
import { WebPushTransport } from "../../packages/provider-web-push/src/index.js";
import { OneSignalTransport } from "../../packages/provider-onesignal/src/index.js";
import { MailgunTransport } from "../../packages/provider-mailgun/src/index.js";
import { PostmarkTransport } from "../../packages/provider-postmark/src/index.js";
import type { NotificationDispatchedPayload } from "@/contracts/index.js";
import { startFakeInternet, type FakeInternet } from "./support/fake-internet.js";
import { useInfra, waitFor } from "./support/infra.js";
import { startNotifkit, apiClient, type Running } from "./support/pipeline.js";
import { generateVAPIDKeys } from "web-push";
import { decryptPushMessage, fakeBrowser, readVapidHeader } from "../helpers/web-push.js";

/**
 * Each provider sends through its real code — real fetch, real request
 * bodies, real status handling — against a local stand-in for the vendor's
 * API. Webhook signatures are computed the way each vendor documents them,
 * not by the code under test.
 */

let net: FakeInternet;
beforeAll(async () => {
  net = await startFakeInternet();
});
afterAll(async () => {
  await net?.close();
});
beforeEach(() => {
  net.requests.length = 0;
});

function task(
  overrides: Partial<NotificationDispatchedPayload> & { content?: Record<string, unknown> } = {},
): NotificationDispatchedPayload {
  const { content, ...rest } = overrides;
  return {
    projectId: randomUUID(),
    taskId: `task-${randomUUID()}`,
    enrichedEventId: randomUUID(),
    recipientId: "u1",
    channel: "email",
    priority: "normal",
    templateVariables: {},
    deliveryOptions: { maxAttempts: 3, timeoutMs: 2_000 },
    destination: "dest",
    renderedContent: { content: content ?? { subject: "Hello", text: "Body" } },
    ...rest,
  } as NotificationDispatchedPayload;
}

// ─── Telegram ───────────────────────────────────────────────────────────────

describe("TelegramTransport", () => {
  const t = new TelegramTransport({ botToken: "123:abc", parseMode: "HTML" });

  it("posts the message to the bot API and returns its message id", async () => {
    net.on("api.telegram.org", () => ({ json: { ok: true, result: { message_id: 77 } } }));
    const r = await t.send(
      task({
        destination: "-100200",
        content: { subject: "Alert", text: "Disk full", disableNotification: true },
      }),
    );

    expect(r).toEqual({ success: true, providerMessageId: "77" });
    const [req] = net.requests;
    expect(req!.method).toBe("POST");
    expect(req!.path).toBe("/bot123:abc/sendMessage");
    expect(req!.json()).toEqual({
      chat_id: "-100200",
      text: "Alert\n\nDisk full",
      parse_mode: "HTML",
      disable_notification: true,
    });
  });

  it("sends a subject-only template as just the subject", async () => {
    net.on("api.telegram.org", () => ({ json: { ok: true, result: { message_id: 1 } } }));
    await t.send(task({ content: { subject: "Only a subject" } }));
    expect(net.requests[0]!.json().text).toBe("Only a subject");
  });

  it("marks a blocked bot or vanished chat as a dead destination", async () => {
    net.on("api.telegram.org", () => ({
      status: 403,
      json: { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" },
    }));
    expect(await t.send(task())).toMatchObject({
      success: false,
      invalidToken: true,
      error: "Forbidden: bot was blocked by the user",
    });

    net.on("api.telegram.org", () => ({
      status: 400,
      json: { ok: false, error_code: 400, description: "Bad Request: chat not found" },
    }));
    expect((await t.send(task())).invalidToken).toBe(true);
  });

  it("treats a rate limit as retryable, not as a dead destination", async () => {
    net.on("api.telegram.org", () => ({
      status: 429,
      json: { ok: false, error_code: 429, description: "Too Many Requests: retry after 5" },
    }));
    expect(await t.send(task())).toMatchObject({ success: false, invalidToken: false });
  });

  it("reports a network failure or a non-JSON gateway page as a failed send", async () => {
    net.on("api.telegram.org", () => "hang-up");
    expect((await t.send(task())).success).toBe(false);
    net.on("api.telegram.org", () => ({ status: 502, text: "<html>Bad Gateway</html>" }));
    expect((await t.send(task())).success).toBe(false);
  });

  it("refuses a task with no chat id without calling the API", async () => {
    expect((await t.send(task({ destination: undefined }))).success).toBe(false);
    expect(net.requests).toEqual([]);
  });
});

// ─── Discord ────────────────────────────────────────────────────────────────

describe("DiscordTransport", () => {
  const d = new DiscordTransport({ username: "Alerts" });
  const hook = "https://discord.com/api/webhooks/1/abc";

  it("posts to the webhook, waiting for the created message's id", async () => {
    net.on("discord.com", () => ({ json: { id: "msg-9" } }));
    const r = await d.send(
      task({
        destination: hook,
        content: { subject: "Deploy", text: "done", avatarUrl: "https://x/a.png" },
      }),
    );
    expect(r).toEqual({ success: true, providerMessageId: "msg-9" });
    expect(net.requests[0]!.path).toBe("/api/webhooks/1/abc?wait=true");
    expect(net.requests[0]!.json()).toEqual({
      content: "**Deploy**\ndone",
      username: "Alerts",
      avatar_url: "https://x/a.png",
    });
  });

  it("sends a subject-only template as just the subject", async () => {
    net.on("discord.com", () => ({ json: { id: "m" } }));
    await d.send(task({ destination: hook, content: { subject: "Heads up" } }));
    expect(net.requests[0]!.json().content).toBe("**Heads up**");
  });

  it("refuses to post anywhere but Discord", async () => {
    for (const bad of [
      "http://discord.com/api/webhooks/1/a",
      "https://evil.com/api/webhooks/1/a",
      "https://discord.com/other/1",
    ]) {
      expect(await d.send(task({ destination: bad }))).toMatchObject({
        success: false,
        invalidToken: true,
      });
    }
    expect(net.requests).toEqual([]);
  });

  it("marks a deleted webhook dead and a server error retryable", async () => {
    net.on("discord.com", () => ({
      status: 404,
      json: { message: "Unknown Webhook", code: 10015 },
    }));
    expect(await d.send(task({ destination: hook }))).toMatchObject({
      success: false,
      invalidToken: true,
    });
    net.on("discord.com", () => ({ status: 500, text: "oops" }));
    expect(await d.send(task({ destination: hook }))).toMatchObject({
      success: false,
      invalidToken: false,
    });
  });
});

// ─── Teams ──────────────────────────────────────────────────────────────────

describe("TeamsTransport", () => {
  const t = new TeamsTransport();
  const host = "prod-01.westus.logic.azure.com";
  const hook = `https://${host}/workflows/abc/triggers/manual/paths/invoke?sig=s`;

  it("posts an Adaptive Card to the workflow", async () => {
    net.on(host, () => ({ status: 202, text: "" }));
    const r = await t.send(
      task({ destination: hook, content: { subject: "Deploy", text: "done" } }),
    );
    expect(r).toEqual({ success: true, providerMessageId: "" });
    expect(net.requests[0]!.path).toBe("/workflows/abc/triggers/manual/paths/invoke?sig=s");
    expect(net.requests[0]!.json().attachments[0].content.body).toEqual([
      { type: "TextBlock", text: "Deploy", weight: "Bolder", wrap: true },
      { type: "TextBlock", text: "done", wrap: true },
    ]);
  });

  it("refuses to post anywhere but Power Automate", async () => {
    for (const bad of [`http://${host}/workflows/abc`, "https://evil.com/workflows/abc"]) {
      expect(await t.send(task({ destination: bad }))).toMatchObject({
        success: false,
        invalidToken: true,
      });
    }
    expect(net.requests).toEqual([]);
  });

  it("marks a deleted workflow dead and a server error retryable", async () => {
    net.on(host, () => ({ status: 404, text: "WorkflowNotFound" }));
    expect(await t.send(task({ destination: hook }))).toMatchObject({
      success: false,
      invalidToken: true,
    });
    net.on(host, () => ({ status: 500, text: "oops" }));
    expect(await t.send(task({ destination: hook }))).toMatchObject({
      success: false,
      invalidToken: false,
    });
  });
});

// ─── Slack ──────────────────────────────────────────────────────────────────

describe("SlackTransport", () => {
  it("posts to chat.postMessage with the bot token", async () => {
    net.on("slack.com", () => ({ json: { ok: true, channel: "C1", ts: "1700.1" } }));
    const s = new SlackTransport({ botToken: "xoxb-1" });
    const r = await s.send(
      task({ destination: "C1", content: { text: "hi", blocks: [{ type: "divider" }] } }),
    );
    expect(r).toEqual({ success: true, providerMessageId: "C1:1700.1" });
    const req = net.requests[0]!;
    expect(req.path).toBe("/api/chat.postMessage");
    expect(req.headers.authorization).toBe("Bearer xoxb-1");
    expect(req.json()).toEqual({ channel: "C1", text: "hi", blocks: [{ type: "divider" }] });
  });

  it("uses a template's own channel over the recipient's", async () => {
    net.on("slack.com", () => ({ json: { ok: true, ts: "1" } }));
    await new SlackTransport({ token: "xoxb" }).send(
      task({ destination: "D-user", content: { channel: "C-alerts", subject: "S" } }),
    );
    expect(net.requests[0]!.json()).toMatchObject({ channel: "C-alerts", text: "S" });
  });

  it("marks an archived channel dead, but not a rate limit", async () => {
    const s = new SlackTransport({ botToken: "xoxb" });
    net.on("slack.com", () => ({ json: { ok: false, error: "is_archived" } }));
    expect(await s.send(task({ destination: "C" }))).toMatchObject({
      success: false,
      invalidToken: true,
    });
    net.on("slack.com", () => ({ json: { ok: false, error: "ratelimited" } }));
    expect(await s.send(task({ destination: "C" }))).toMatchObject({
      success: false,
      invalidToken: false,
    });
  });

  it("posts to an incoming webhook, and reads its plain-text errors", async () => {
    const s = new SlackTransport({ webhookUrl: "https://hooks.slack.com/services/T/B/x" });
    net.on("hooks.slack.com", () => ({ text: "ok" }));
    expect(
      await s.send(task({ destination: undefined, content: { text: "hello" } })),
    ).toMatchObject({ success: true });
    expect(net.requests[0]!.json()).toEqual({ text: "hello" });

    net.on("hooks.slack.com", () => ({ status: 404, text: "channel_not_found" }));
    expect(await s.send(task({ destination: undefined }))).toMatchObject({
      success: false,
      invalidToken: true,
    });
    net.on("hooks.slack.com", () => "hang-up");
    expect((await s.send(task({ destination: undefined }))).success).toBe(false);
  });

  it("explains, rather than calls Slack, when it has no way to send", async () => {
    expect((await new SlackTransport().send(task({ destination: undefined }))).error).toMatch(
      /No destination/,
    );
    expect((await new SlackTransport().send(task({ destination: "C1" }))).error).toMatch(
      /no botToken/,
    );
    expect(net.requests).toEqual([]);
  });
});

// ─── WhatsApp ───────────────────────────────────────────────────────────────

describe("WhatsAppTransport", () => {
  const w = new WhatsAppTransport({
    phoneNumberId: "PN1",
    accessToken: "tok",
    verifyToken: "vt",
    appSecret: "shh",
  });

  it("sends a text message to the digits of the number", async () => {
    net.on("graph.facebook.com", () => ({ json: { messages: [{ id: "wamid.1" }] } }));
    const r = await w.send(
      task({ destination: "+1 (555) 010-0200", content: { text: "Your code is 1" } }),
    );
    expect(r).toEqual({ success: true, providerMessageId: "wamid.1" });
    const req = net.requests[0]!;
    expect(req.path).toBe("/v21.0/PN1/messages");
    expect(req.headers.authorization).toBe("Bearer tok");
    expect(req.json()).toEqual({
      messaging_product: "whatsapp",
      to: "15550100200",
      type: "text",
      text: { body: "Your code is 1" },
    });
  });

  it("doesn't blame the recipient for our expired token, and gives up on a hung API within the task's timeout", async () => {
    // 401 / code 190 is our access token, not the recipient: invalidToken
    // would deactivate their WhatsApp contact.
    net.on("graph.facebook.com", () => ({
      status: 401,
      json: { error: { code: 190, message: "Session expired" } },
    }));
    expect(await w.send(task({ destination: "+1555", content: { text: "x" } }))).toMatchObject({
      success: false,
      invalidToken: false,
      error: "Session expired",
    });

    net.on("graph.facebook.com", () => ({ delayMs: 3_000, json: {} }));
    const started = Date.now();
    const r = await w.send(
      task({
        destination: "+1555",
        content: { text: "x" },
        deliveryOptions: { maxAttempts: 3, timeoutMs: 300 },
      }),
    );
    expect(r.success).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("answers Meta's verification handshake only with the right token", () => {
    expect(
      w.verifyWebhookChallenge(
        new URLSearchParams("hub.mode=subscribe&hub.verify_token=vt&hub.challenge=42"),
      ),
    ).toBe("42");
    expect(
      w.verifyWebhookChallenge(
        new URLSearchParams("hub.mode=subscribe&hub.verify_token=no&hub.challenge=42"),
      ),
    ).toBeUndefined();
  });

  it("accepts only webhooks signed with the app secret", () => {
    const raw = JSON.stringify({ entry: [] });
    const sig = `sha256=${createHmac("sha256", "shh").update(raw).digest("hex")}`;
    expect(w.verifyWebhook(raw, { "x-hub-signature-256": sig })).toBe(true);
    expect(w.verifyWebhook(raw + " ", { "x-hub-signature-256": sig })).toBe(false);
    expect(w.verifyWebhook(raw, {})).toBe(false);
    expect(
      new WhatsAppTransport({ phoneNumberId: "p", accessToken: "t" }).verifyWebhook(raw, {
        "x-hub-signature-256": sig,
      }),
    ).toBe(false);
  });

  it("maps read and failed statuses, ignoring the rest", async () => {
    const events = await w.parseWebhook({
      entry: [
        {
          changes: [
            {
              value: {
                statuses: [
                  { id: "a", status: "read", recipient_id: "1555", timestamp: "1700000000" },
                  { id: "b", status: "failed", recipient_id: "1666", errors: [{ code: 131026 }] },
                  { id: "c", status: "delivered" },
                ],
              },
            },
          ],
        },
      ],
    });
    expect(events.map((e) => [e.providerMessageId, e.status, e.recipient, e.bounceType])).toEqual([
      ["a", "opened", "1555", undefined],
      ["b", "bounced", "1666", undefined],
    ]);
  });
});

// ─── Resend ─────────────────────────────────────────────────────────────────

/** Signs a payload the way Resend (via Svix) does. */
function svixSign(secret: string, id: string, timestamp: number, payload: string) {
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const sig = createHmac("sha256", key).update(`${id}.${timestamp}.${payload}`).digest("base64");
  return { "svix-id": id, "svix-timestamp": String(timestamp), "svix-signature": `v1,${sig}` };
}

describe("ResendTransport", () => {
  const secret = `whsec_${randomBytes(24).toString("base64")}`;
  const r = new ResendTransport({
    apiKey: "re_test",
    from: "Acme <no-reply@acme.test>",
    webhookSecret: secret,
  });

  it("sends the rendered email with its headers and returns Resend's id", async () => {
    net.on("api.resend.com", () => ({ json: { id: "re-1" } }));
    const res = await r.send(
      task({
        destination: "u@x.com",
        content: {
          subject: "Hi",
          html: "<b>Hi</b>",
          text: "Hi",
          from: "Sales <sales@acme.test>",
          replyTo: "help@acme.test",
        },
        deliveryOptions: {
          maxAttempts: 3,
          timeoutMs: 1000,
          headers: { "List-Unsubscribe": "<https://u>" },
        },
      }),
    );
    expect(res).toEqual({ success: true, providerMessageId: "re-1" });
    const req = net.requests[0]!;
    expect(req.path).toBe("/emails");
    expect(req.headers.authorization).toBe("Bearer re_test");
    expect(req.json()).toMatchObject({
      from: "Sales <sales@acme.test>",
      to: "u@x.com",
      subject: "Hi",
      html: "<b>Hi</b>",
      text: "Hi",
      reply_to: "help@acme.test",
      headers: { "List-Unsubscribe": "<https://u>" },
    });
  });

  it("escapes a text-only body when it builds the HTML part", async () => {
    net.on("api.resend.com", () => ({ json: { id: "re-2" } }));
    await r.send(
      task({
        destination: "u@x.com",
        content: { subject: "S", text: 'Hi <img src=x onerror="alert(1)">' },
      }),
    );
    const html = net.requests[0]!.json().html as string;
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });

  it("reports Resend's rejection", async () => {
    net.on("api.resend.com", () => ({
      status: 422,
      json: { statusCode: 422, name: "validation_error", message: "Invalid `to` field" },
    }));
    expect(await r.send(task({ destination: "nope" }))).toMatchObject({
      success: false,
      error: "Invalid `to` field",
    });
  });

  it("verifies Svix-signed webhooks and maps bounces, complaints, opens and clicks", async () => {
    const now = Math.floor(Date.now() / 1000);
    const payload = JSON.stringify({
      type: "email.bounced",
      created_at: new Date().toISOString(),
      data: {
        email_id: "re-1",
        to: ["u@x.com"],
        bounce: { type: "Permanent", message: "no such user" },
      },
    });
    const headers = svixSign(secret, "msg_1", now, payload);

    expect(r.verifyWebhook(payload, headers)).toBe(true);
    const [bounce] = await r.parseWebhook(JSON.parse(payload), payload, headers);
    expect(bounce).toMatchObject({
      providerMessageId: "re-1",
      status: "bounced",
      bounceType: "hard",
      recipient: "u@x.com",
    });

    const click = JSON.stringify({
      type: "email.clicked",
      data: { email_id: "re-2", to: ["u@x.com"], click: { link: "https://acme.test" } },
    });
    const [c] = await r.parseWebhook(null, click, svixSign(secret, "msg_2", now, click));
    expect(c).toMatchObject({ status: "clicked", metadata: { url: "https://acme.test" } });

    const delivered = JSON.stringify({ type: "email.delivered", data: { email_id: "re-3" } });
    expect(
      await r.parseWebhook(null, delivered, svixSign(secret, "msg_3", now, delivered)),
    ).toEqual([]);
  });

  it("rejects a forged, replayed-from-long-ago or unsigned webhook", async () => {
    const payload = JSON.stringify({
      type: "email.complained",
      data: { email_id: "re-1", to: ["u@x.com"] },
    });
    const forged = svixSign(
      `whsec_${randomBytes(24).toString("base64")}`,
      "m",
      Math.floor(Date.now() / 1000),
      payload,
    );
    expect(r.verifyWebhook(payload, forged)).toBe(false);
    expect(
      r.verifyWebhook(
        payload,
        svixSign(secret, "m", Math.floor(Date.now() / 1000) - 3600, payload),
      ),
    ).toBe(false);
    expect(r.verifyWebhook(payload, {})).toBe(false);
    expect(await r.parseWebhook(JSON.parse(payload), payload, forged)).toEqual([]);
    expect(
      new ResendTransport({ apiKey: "k", from: "f" }).verifyWebhook(
        payload,
        svixSign(secret, "m", Math.floor(Date.now() / 1000), payload),
      ),
    ).toBe(false);
  });
});

// ─── Twilio (webhook side; sending goes through Twilio's own HTTPS client) ──

/** Twilio's documented request signature: HMAC-SHA1 over URL + sorted params. */
function twilioSign(authToken: string, url: string, params: Record<string, string>) {
  const data =
    url +
    Object.keys(params)
      .sort()
      .map((k) => k + params[k])
      .join("");
  return createHmac("sha1", authToken).update(data).digest("base64");
}

describe("TwilioTransport webhooks", () => {
  const url = "https://api.acme.test/webhooks/twilio";
  const t = new TwilioTransport({
    accountSid: "AC1",
    authToken: "secret",
    from: "+1000",
    statusCallbackUrl: url,
  });

  it("mounts at the callback URL's path", () => {
    expect(t.webhookPath).toBe("/webhooks/twilio");
    expect(
      () =>
        new TwilioTransport({
          accountSid: "a",
          authToken: "b",
          from: "c",
          statusCallbackUrl: "not a url",
        }),
    ).toThrow();
  });

  it("verifies Twilio's signature over every posted field", async () => {
    const params = {
      MessageSid: "SM1",
      MessageStatus: "undelivered",
      To: "+1555",
      ErrorCode: "30005",
      NewField: "x",
    };
    const raw = new URLSearchParams(params).toString();
    const sig = twilioSign("secret", url, params);

    expect(await t.verifyWebhook(raw, { "x-twilio-signature": sig })).toBe(true);
    expect(
      await t.verifyWebhook(raw.replace("30005", "30006"), { "x-twilio-signature": sig }),
    ).toBe(false);
    expect(await t.verifyWebhook(raw, {})).toBe(false);

    const [e] = await t.parseWebhook({}, raw, { "x-twilio-signature": sig });
    expect(e).toMatchObject({
      providerMessageId: "SM1",
      status: "bounced",
      bounceType: "hard",
      recipient: "+1555",
    });
  });

  it("treats a STOP reply as an unsubscribe and ignores progress reports", async () => {
    const stop = { MessageSid: "SM2", MessageStatus: "failed", To: "+1555", ErrorCode: "21610" };
    const raw = new URLSearchParams(stop).toString();
    const [e] = await t.parseWebhook({}, raw, {
      "x-twilio-signature": twilioSign("secret", url, stop),
    });
    expect(e!.status).toBe("unsubscribed");

    const sent = { MessageSid: "SM3", MessageStatus: "sent" };
    const raw2 = new URLSearchParams(sent).toString();
    expect(
      await t.parseWebhook({}, raw2, { "x-twilio-signature": twilioSign("secret", url, sent) }),
    ).toEqual([]);
  });

  it("refuses to send without a destination or a body", async () => {
    expect((await t.send(task({ destination: undefined }))).success).toBe(false);
    expect((await t.send(task({ destination: "+1", content: { subject: "only" } }))).success).toBe(
      false,
    );
  });
});

// ─── Vonage ─────────────────────────────────────────────────────────────────

/**
 * Signs a status webhook the way Vonage documents: an HS256 JWT keyed by the
 * signature secret, whose `payload_hash` claim is the SHA-256 of the body.
 */
function vonageSign(secret: string, rawBody: string) {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "HS256", typ: "JWT" });
  const payload = encode({
    iat: Math.floor(Date.now() / 1000),
    jti: randomUUID(),
    iss: "Vonage",
    api_key: "key",
    payload_hash: createHash("sha256").update(rawBody).digest("hex"),
  });
  const signature = createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url");
  return { authorization: `Bearer ${header}.${payload}.${signature}` };
}

describe("VonageTransport", () => {
  const v = new VonageTransport({
    apiKey: "key",
    apiSecret: "secret",
    from: "+447700900001",
    signatureSecret: "signature-secret",
  });
  const sms = (overrides: Partial<NotificationDispatchedPayload> = {}) =>
    task({
      channel: "sms",
      destination: "+447700900000",
      content: { text: "Your code is 1" },
      ...overrides,
    });

  it("sends through the Messages API with basic auth, numbers without the +", async () => {
    net.on("api.nexmo.com", () => ({ status: 202, json: { message_uuid: "uuid-1" } }));
    const r = await v.send(sms());
    expect(r).toEqual({ success: true, providerMessageId: "uuid-1" });
    const req = net.requests[0]!;
    expect(req.method).toBe("POST");
    expect(req.path).toBe("/v1/messages");
    expect(req.headers.authorization).toBe(`Basic ${Buffer.from("key:secret").toString("base64")}`);
    expect(req.json()).toEqual({
      message_type: "text",
      channel: "sms",
      to: "447700900000",
      from: "447700900001",
      text: "Your code is 1",
    });
  });

  it("flags a refused number, retries an outage or a dropped connection, and gives up on a hung API within the task's timeout", async () => {
    net.on("api.nexmo.com", () => ({
      status: 422,
      json: {
        type: "https://developer.vonage.com/api-errors/messages#1170",
        title: "Invalid recipient",
        detail: "The `to` parameter is invalid.",
      },
    }));
    expect(await v.send(sms())).toEqual({
      success: false,
      invalidToken: true,
      retryable: false,
      error: "The `to` parameter is invalid.",
    });

    net.on("api.nexmo.com", () => ({ status: 500, text: "upstream error" }));
    const outage = await v.send(sms());
    expect(outage).toMatchObject({ success: false, invalidToken: false, error: "HTTP 500" });
    expect(outage.retryable).toBeUndefined();

    net.on("api.nexmo.com", () => "hang-up");
    const dropped = await v.send(sms());
    expect(dropped.success).toBe(false);
    expect(dropped.retryable).toBeUndefined();

    net.on("api.nexmo.com", () => ({ delayMs: 3_000, status: 202, json: {} }));
    const started = Date.now();
    const hung = await v.send(sms({ deliveryOptions: { maxAttempts: 3, timeoutMs: 300 } }));
    expect(hung.success).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("accepts only webhooks signed with the signature secret and bound to their body", () => {
    const raw = JSON.stringify({ message_uuid: "uuid-1", status: "delivered" });
    expect(v.webhookPath).toBe("/webhooks/vonage");
    expect(v.verifyWebhook(raw, vonageSign("signature-secret", raw))).toBe(true);
    expect(v.verifyWebhook(raw, vonageSign("another-secret", raw))).toBe(false);
    expect(
      v.verifyWebhook(raw.replace("delivered", "rejected"), vonageSign("signature-secret", raw)),
    ).toBe(false);
    expect(v.verifyWebhook(raw, {})).toBe(false);
  });

  it("maps rejected and undeliverable statuses, ignoring the rest", async () => {
    const receive = async (body: Record<string, unknown>) => {
      const raw = JSON.stringify({ to: "447700900000", channel: "sms", ...body });
      return v.parseWebhook(JSON.parse(raw), raw, vonageSign("signature-secret", raw));
    };
    const rejected = (code: number) => ({
      status: "rejected",
      error: { type: `https://developer.vonage.com/api-errors/messages#${code}`, title: "x" },
    });

    const events = [
      ...(await receive({ message_uuid: "a", ...rejected(1190) })),
      ...(await receive({ message_uuid: "b", ...rejected(1240) })),
      ...(await receive({ message_uuid: "c", ...rejected(1260) })),
      ...(await receive({ message_uuid: "d", status: "undeliverable" })),
      ...(await receive({ message_uuid: "e", status: "submitted" })),
      ...(await receive({ message_uuid: "f", status: "delivered" })),
    ];
    expect(events.map((e) => [e.providerMessageId, e.status, e.recipient, e.bounceType])).toEqual([
      ["a", "bounced", "+447700900000", "hard"],
      ["b", "unsubscribed", "+447700900000", undefined],
      ["c", "bounced", "+447700900000", "soft"],
      ["d", "bounced", "+447700900000", "soft"],
    ]);
  });
});

// ─── ntfy ───────────────────────────────────────────────────────────────────

describe("NtfyTransport", () => {
  const n = new NtfyTransport({ accessToken: "tk_test_token" });
  const push = (
    overrides: Partial<NotificationDispatchedPayload> & { content?: Record<string, unknown> } = {},
  ) =>
    task({
      channel: "push",
      destination: "notifkit-alerts_42",
      priority: "high",
      content: { title: "Commande expédiée 📦", body: "Order #9481 is on its way." },
      ...overrides,
    });
  const published = (topic: string) => ({
    json: { id: "sPs71M8A2T", time: 1764000000, event: "message", topic },
  });

  it("publishes the body to the topic, the title as encoded words, with priority and token", async () => {
    net.on("ntfy.sh", () => published("notifkit-alerts_42"));
    const r = await n.send(push());
    expect(r).toEqual({ success: true, providerMessageId: "sPs71M8A2T" });
    const req = net.requests[0]!;
    expect(req.method).toBe("POST");
    expect(req.path).toBe("/notifkit-alerts_42");
    expect(req.body).toBe("Order #9481 is on its way.");
    expect(req.headers["content-type"]).toBe("text/plain; charset=utf-8");
    expect(req.headers["x-priority"]).toBe("4");
    expect(req.headers.authorization).toBe("Bearer tk_test_token");
    // What reached the server is plain ASCII; decoded, it is the title.
    const title = req.headers["x-title"] as string;
    expect(title).toMatch(/^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
    expect(Buffer.from(title.slice(10, -2), "base64").toString("utf8")).toBe(
      "Commande expédiée 📦",
    );
  });

  it("publishes to a self-hosted server under its path", async () => {
    const selfHosted = new NtfyTransport({ serverUrl: "https://push.example.com/ntfy/" });
    net.on("push.example.com", () => published("ops"));
    await selfHosted.send(push({ destination: "ops", content: { body: "disk 91%" } }));
    expect(net.requests[0]!.path).toBe("/ntfy/ops");
    expect(net.requests[0]!.headers.authorization).toBeUndefined();
    expect(net.requests[0]!.headers["x-title"]).toBeUndefined();
  });

  it("never builds a URL from a destination that is not a topic", async () => {
    net.on("ntfy.sh", () => published("x"));
    for (const bad of ["../v1/account", "a/b", "fcm:APA91bHun4MxP5egoKMwt2KZ"]) {
      expect(await n.send(push({ destination: bad }))).toMatchObject({
        success: false,
        retryable: false,
      });
    }
    expect(net.requests).toEqual([]);
  });

  it("does not follow a redirect, which would turn the publish into a GET answered with a page", async () => {
    // What ntfy.sh does with POST /docs.
    net.on("ntfy.sh", (req) =>
      req.method === "POST"
        ? { status: 302, headers: { location: "https://ntfy.sh/docs/" } }
        : { text: "<!DOCTYPE html><html>docs</html>" },
    );
    expect(await n.send(push({ destination: "docs" }))).toMatchObject({
      success: false,
      retryable: false,
      error: expect.stringContaining("redirected the publish to https://ntfy.sh/docs/"),
    });
    expect(net.requests.map((r) => r.method)).toEqual(["POST"]);
  });

  it("sends at most 4,095 bytes, which ntfy keeps as the message rather than an attachment", async () => {
    net.on("ntfy.sh", () => published("notifkit-alerts_42"));
    await n.send(push({ content: { body: "a".repeat(4096) } }));
    expect(Buffer.byteLength(net.requests[0]!.body)).toBe(4095);
    expect(net.requests[0]!.body.endsWith("…")).toBe(true);
  });

  it("never publishes as UnifiedPush, so a 410 is a 4xx like any other", async () => {
    // ntfy answers 410 only to a publish it reads as UnifiedPush.
    net.on("ntfy.sh", (req) =>
      req.headers["x-unifiedpush"] || req.headers["content-encoding"] === "aes128gcm"
        ? {
            status: 410,
            json: {
              code: 41002,
              http: 410,
              error: "UnifiedPush topic has had no subscriber for too long, subscription expired",
            },
          }
        : published("upAbCdEfGhIjKl"),
    );
    expect(await n.send(push({ destination: "upAbCdEfGhIjKl" }))).toMatchObject({ success: true });

    net.on("ntfy.sh", () => ({ status: 410, json: { code: 41002, http: 410, error: "gone" } }));
    const gone = await n.send(push({ destination: "upAbCdEfGhIjKl" }));
    expect(gone).toMatchObject({ success: false, retryable: false });
    expect(gone.invalidToken).toBeUndefined();
  });

  it("retries an outage, and gives up on a hung server within the task's timeout", async () => {
    net.on("ntfy.sh", () => ({ status: 500, text: "upstream error" }));
    const outage = await n.send(push());
    expect(outage).toEqual({ success: false, error: "ntfy error 500: HTTP 500" });

    net.on("ntfy.sh", () => ({ delayMs: 3_000, json: { id: "late" } }));
    const started = Date.now();
    const hung = await n.send(push({ deliveryOptions: { maxAttempts: 3, timeoutMs: 300 } }));
    expect(hung.success).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("ConsoleTransport", () => {
  it("delivers after the configured latency and returns a message id", async () => {
    const c = new ConsoleTransport({ channel: "sms", latencyMs: "50-60" });
    const started = Date.now();
    const r = await c.send(task());
    expect(Date.now() - started).toBeGreaterThanOrEqual(45);
    expect(r.success).toBe(true);
    expect(r.providerMessageId).toMatch(/^console-/);
    expect(new ConsoleTransport().channel).toBe("push");
  });
});

// ─── Web Push ───────────────────────────────────────────────────────────────

describe("WebPushTransport", () => {
  const vapid = generateVAPIDKeys();
  const wp = new WebPushTransport({
    vapidSubject: "mailto:push@example.com",
    vapidPublicKey: vapid.publicKey,
    vapidPrivateKey: vapid.privateKey,
  });
  const FCM = "fcm.googleapis.com";
  const MOZILLA = "updates.push.services.mozilla.com";
  const push = (destination: string, overrides: Parameters<typeof task>[0] = {}) =>
    task({
      channel: "push",
      destination,
      priority: "high",
      content: {
        title: "Commande expédiée 📦",
        body: "Order #9481 is on its way.",
        data: { url: "/orders/9481" },
      },
      ...overrides,
    });

  it("sends a message the browser can decrypt, signed for the push service, and keeps its Location", async () => {
    const browser = fakeBrowser(`https://${FCM}/fcm/send/dQw4w9WgXcQ:APA91bE-test`);
    const location = "https://fcm.googleapis.com/0:1764000000000000%7a1b2c3d";
    net.on(FCM, () => ({ status: 201, headers: { location } }));
    const sent = push(browser.destination);

    expect(await wp.send(sent)).toEqual({ success: true, providerMessageId: location });

    const req = net.requests[0]!;
    expect(req.method).toBe("POST");
    expect(req.path).toBe("/fcm/send/dQw4w9WgXcQ:APA91bE-test");
    expect(req.headers["content-encoding"]).toBe("aes128gcm");
    expect(req.headers["content-type"]).toBe("application/octet-stream");
    expect(req.headers["content-length"]).toBe(String(req.bytes.length));
    expect(req.headers.ttl).toBe("2419200");
    expect(req.headers.urgency).toBe("high");
    expect(JSON.parse(decryptPushMessage(req.bytes, browser))).toEqual({
      title: "Commande expédiée 📦",
      body: "Order #9481 is on its way.",
      data: { url: "/orders/9481", eventId: sent.enrichedEventId, taskId: sent.taskId },
    });
    const token = readVapidHeader(req.headers.authorization as string, vapid.publicKey);
    expect(token.valid).toBe(true);
    expect(token.claims).toMatchObject({
      aud: "https://fcm.googleapis.com",
      sub: "mailto:push@example.com",
    });
  });

  it("flags a subscription Mozilla's push service says has expired", async () => {
    net.on(MOZILLA, () => ({
      status: 410,
      json: {
        code: 410,
        errno: 106,
        error: "Gone",
        message: "Request did not validate subscription has expired",
        more_info: "https://mozilla-services.github.io/autopush-rs/errors.html",
      },
    }));
    const browser = fakeBrowser(`https://${MOZILLA}/wpush/v2/gAAAAABk-test-subscription`);

    expect(await wp.send(push(browser.destination))).toEqual({
      success: false,
      invalidToken: true,
      retryable: false,
      error: "Web Push error 410: Request did not validate subscription has expired",
    });
  });

  it("reaches each push service browsers subscribe with", async () => {
    const services = [
      [FCM, "/fcm/send/dQw4w9WgXcQ:APA91bE-test"],
      [MOZILLA, "/wpush/v2/gAAAAABk-test"],
      ["wns2-par02p.notify.windows.com", "/w/?token=BQYAAAB-test"],
      ["web.push.apple.com", "/QGuQyavXutnMHI-test"],
    ] as const;
    for (const [host] of services) net.on(host, () => ({ status: 201 }));

    for (const [host, path] of services) {
      const browser = fakeBrowser(`https://${host}${path}`);
      expect(await wp.send(push(browser.destination))).toMatchObject({ success: true });
      const req = net.requests.at(-1)!;
      expect(`${req.host}${req.path}`).toBe(`${host}${path}`);
      expect(JSON.parse(decryptPushMessage(req.bytes, browser)).title).toBe("Commande expédiée 📦");
    }
  });

  it("never sends to a destination that is not a subscription, nor to an endpoint that is not a push service", async () => {
    for (const host of [FCM, "push.example.com", "fcm.googleapis.com.attacker.example"]) {
      net.on(host, () => ({ status: 201 }));
    }
    for (const bad of [
      "fMEP0vJqS0:APA91bHun4MxP5egoKMwt2KZ",
      "acme-alerts-usr123",
      fakeBrowser(`http://${FCM}/fcm/send/abc`).destination,
      fakeBrowser("https://push.example.com/send/abc").destination,
      fakeBrowser("https://fcm.googleapis.com.attacker.example/fcm/send/abc").destination,
    ]) {
      expect(await wp.send(push(bad))).toMatchObject({ success: false, retryable: false });
    }
    expect(net.requests).toEqual([]);
  });

  it("does not follow a redirect, which would send the message somewhere the browser does not listen", async () => {
    net.on(FCM, (req) =>
      req.path === "/fcm/send/abc"
        ? { status: 307, headers: { location: `https://${FCM}/elsewhere` } }
        : { status: 201 },
    );

    expect(
      await wp.send(push(fakeBrowser(`https://${FCM}/fcm/send/abc`).destination)),
    ).toMatchObject({
      success: false,
      retryable: false,
      error: "Web Push error 307: HTTP 307",
    });
    expect(net.requests.map((r) => r.path)).toEqual(["/fcm/send/abc"]);
  });

  it("retries an outage, and gives up on a hung push service within the task's timeout", async () => {
    const destination = fakeBrowser(`https://${FCM}/fcm/send/abc`).destination;
    net.on(FCM, () => ({ status: 500, text: "" }));
    const outage = await wp.send(push(destination));
    expect(outage).toMatchObject({
      success: false,
      invalidToken: false,
      error: "Web Push error 500: HTTP 500",
    });
    expect(outage.retryable).toBeUndefined();

    net.on(FCM, () => ({ delayMs: 3_000, status: 201 }));
    const started = Date.now();
    const hung = await wp.send(
      push(destination, { deliveryOptions: { maxAttempts: 3, timeoutMs: 300 } }),
    );
    expect(hung.success).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

// ─── OneSignal ──────────────────────────────────────────────────────────────

describe("OneSignalTransport", () => {
  const ONESIGNAL = "api.onesignal.com";
  const APP_ID = "9a3e6f2c-1b4d-4c8e-9f7a-2d5b6c8e1f30";
  const SUBSCRIPTION = "1dd608f2-c6a1-11e3-851d-000c2940e62c";
  const os = new OneSignalTransport({ appId: APP_ID, apiKey: "os_v2_app_testkeytestkey" });
  const push = (overrides: Parameters<typeof task>[0] = {}) =>
    task({
      channel: "push",
      destination: SUBSCRIPTION,
      priority: "high",
      content: { title: "Commande expédiée 📦", body: "Order #9481 is on its way." },
      ...overrides,
    });

  /**
   * A stand-in for OneSignal that keeps idempotency keys as OneSignal does: a
   * request with a key it has seen gets the same message back, marked as a
   * replay, instead of a new one. With `slowFirst`, the first answer comes
   * after the send has given up, though the message was created.
   */
  function idempotentOneSignal({ slowFirst = false } = {}) {
    const messages = new Map<string, string>();
    let slow = slowFirst;
    net.on(ONESIGNAL, (req) => {
      const key = req.json().idempotency_key as string;
      const replayed = messages.has(key);
      if (!replayed) messages.set(key, randomUUID());
      const headers: Record<string, string> = replayed ? { "idempotent-replayed": "true" } : {};
      const reply = { json: { id: messages.get(key), external_id: null }, headers };
      if (!slow) return reply;
      slow = false;
      return { ...reply, delayMs: 1_000 };
    });
    return messages;
  }

  it("creates the message with the key, for the one subscription, as OneSignal receives it", async () => {
    idempotentOneSignal();
    const sent = push();

    const r = await os.send(sent);

    expect(r).toMatchObject({ success: true, providerMessageId: expect.any(String) });
    const req = net.requests[0]!;
    expect(req.method).toBe("POST");
    expect(req.path).toBe("/notifications?c=push");
    expect(req.headers.authorization).toBe("Key os_v2_app_testkeytestkey");
    expect(req.headers["content-type"]).toBe("application/json");
    expect(req.json()).toMatchObject({
      app_id: APP_ID,
      target_channel: "push",
      include_subscription_ids: [SUBSCRIPTION],
      headings: { en: "Commande expédiée 📦" },
      contents: { en: "Order #9481 is on its way." },
      data: { eventId: sent.enrichedEventId, taskId: sent.taskId },
      priority: 10,
    });
  });

  it("gets the same message back when a timed-out send is retried, instead of a second one", async () => {
    const messages = idempotentOneSignal({ slowFirst: true });
    const sent = push({ deliveryOptions: { maxAttempts: 3, timeoutMs: 300 } });

    const timedOut = await os.send(sent);
    expect(timedOut.success).toBe(false);
    expect(timedOut.retryable).toBeUndefined();
    const retried = await os.send(sent);

    expect(net.requests).toHaveLength(2);
    expect(messages.size).toBe(1);
    expect(retried).toEqual({ success: true, providerMessageId: [...messages.values()][0] });
  });

  it("flags a subscription OneSignal answers 200 for but sends nothing to", async () => {
    net.on(ONESIGNAL, () => ({
      json: { id: "", errors: ["All included players are not subscribed"] },
    }));
    expect(await os.send(push())).toEqual({
      success: false,
      invalidToken: true,
      retryable: false,
      error: "OneSignal did not send: All included players are not subscribed",
    });

    net.on(ONESIGNAL, () => ({
      json: { id: randomUUID(), errors: { invalid_player_ids: [SUBSCRIPTION] } },
    }));
    expect(await os.send(push())).toMatchObject({
      success: false,
      invalidToken: true,
      retryable: false,
    });
  });

  it("never sends to a destination that is not a subscription id", async () => {
    idempotentOneSignal();
    for (const bad of [
      "fMEP0vJqS0:APA91bHun4MxP5egoKMwt2KZ",
      "acme-alerts-usr123",
      JSON.stringify({ endpoint: "https://fcm.googleapis.com/fcm/send/abc" }),
    ]) {
      expect(await os.send(push({ destination: bad }))).toMatchObject({
        success: false,
        retryable: false,
      });
    }
    expect(net.requests).toEqual([]);
  });

  it("does not follow a redirect, and gives up on a hung API within the task's timeout", async () => {
    net.on(ONESIGNAL, (req) =>
      req.method === "POST"
        ? { status: 307, headers: { location: "https://onesignal.com/api/v1/notifications" } }
        : { json: { id: "x" } },
    );
    expect(await os.send(push())).toMatchObject({ success: false, retryable: false });
    expect(net.requests.map((r) => r.method)).toEqual(["POST"]);

    net.on(ONESIGNAL, () => ({ delayMs: 3_000, json: { id: "late" } }));
    const started = Date.now();
    const hung = await os.send(push({ deliveryOptions: { maxAttempts: 3, timeoutMs: 300 } }));
    expect(hung.success).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

// ─── Mailgun ────────────────────────────────────────────────────────────────

describe("MailgunTransport", () => {
  const MAILGUN = "api.mailgun.net";
  const DOMAIN = "sandbox0123456789abcdef.mailgun.org";
  const mg = new MailgunTransport({
    apiKey: "key-testkeytestkey",
    domain: DOMAIN,
    from: `Acme <postmaster@${DOMAIN}>`,
  });
  const mail = (overrides: Parameters<typeof task>[0] = {}) =>
    task({
      channel: "email",
      destination: "ada@example.com",
      content: {
        subject: "Commande expédiée 📦",
        text: "Votre commande n°9481 est en route.\nMerci <3",
      },
      ...overrides,
    });
  const queued = (id: string) => ({
    json: { id: `<${id}@${DOMAIN}>`, message: "Queued. Thank you." },
  });

  it("sends the email form-encoded with basic auth, as Mailgun receives it", async () => {
    net.on(MAILGUN, () => queued("20261203093000.0123456789abcdef"));
    const headers = {
      "List-Unsubscribe": "<https://notifkit.example/v1/unsubscribe?token=abc>",
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    };

    const r = await mg.send(
      mail({ deliveryOptions: { maxAttempts: 3, timeoutMs: 2_000, headers } }),
    );

    expect(r).toEqual({
      success: true,
      providerMessageId: `20261203093000.0123456789abcdef@${DOMAIN}`,
    });
    const req = net.requests[0]!;
    expect(req.method).toBe("POST");
    expect(req.path).toBe(`/v3/${DOMAIN}/messages`);
    expect(req.headers.authorization).toBe(
      `Basic ${Buffer.from("api:key-testkeytestkey").toString("base64")}`,
    );
    expect(req.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(req.body))).toEqual({
      from: `Acme <postmaster@${DOMAIN}>`,
      to: "ada@example.com",
      subject: "Commande expédiée 📦",
      text: "Votre commande n°9481 est en route.\nMerci <3",
      html: "<p>Votre commande n°9481 est en route.<br>Merci &lt;3</p>",
      "h:List-Unsubscribe": headers["List-Unsubscribe"],
      "h:List-Unsubscribe-Post": headers["List-Unsubscribe-Post"],
    });
  });

  it("sends to the EU region's API", async () => {
    const eu = new MailgunTransport({
      apiKey: "key-testkeytestkey",
      domain: "mg.example.eu",
      from: "Acme <no-reply@mg.example.eu>",
      baseUrl: "https://api.eu.mailgun.net",
    });
    net.on("api.eu.mailgun.net", () => queued("eu-message"));

    expect(await eu.send(mail())).toMatchObject({ success: true });
    expect(net.requests[0]!.host).toBe("api.eu.mailgun.net");
    expect(net.requests[0]!.path).toBe("/v3/mg.example.eu/messages");
  });

  it("flags an address Mailgun can't parse, but not one the sandbox may not send to", async () => {
    net.on(MAILGUN, () => ({
      status: 400,
      json: { message: "to parameter is not a valid address. please check documentation" },
    }));
    expect(await mg.send(mail({ destination: "ada@example" }))).toMatchObject({
      success: false,
      invalidToken: true,
      retryable: false,
    });

    net.on(MAILGUN, () => ({
      status: 403,
      json: {
        message: `Domain ${DOMAIN} is not allowed to send: Free accounts are for test purposes only. Please upgrade or add the address to your authorized recipients.`,
      },
    }));
    const refused = await mg.send(mail());
    expect(refused).toMatchObject({ success: false, retryable: false });
    expect(refused.invalidToken).toBeUndefined();
  });

  it("never sends to a destination that is not one address", async () => {
    net.on(MAILGUN, () => queued("x"));
    for (const bad of [
      "ada@example.com, eve@example.com",
      "Ada <ada@example.com>",
      "ada@example.com\r\nBcc: eve@example.com",
    ]) {
      expect(await mg.send(mail({ destination: bad }))).toMatchObject({
        success: false,
        invalidToken: true,
      });
    }
    expect(net.requests).toEqual([]);
  });

  it("does not follow a redirect, retries an outage, and gives up on a hung API within the task's timeout", async () => {
    net.on(MAILGUN, (req) =>
      req.method === "POST"
        ? { status: 301, headers: { location: "https://api.eu.mailgun.net/v3/x/messages" } }
        : queued("x"),
    );
    expect(await mg.send(mail())).toMatchObject({ success: false, retryable: false });
    expect(net.requests.map((r) => r.method)).toEqual(["POST"]);

    net.on(MAILGUN, () => ({ status: 500, json: { message: "Internal Server Error" } }));
    const outage = await mg.send(mail());
    expect(outage).toEqual({ success: false, error: "Mailgun error 500: Internal Server Error" });

    net.on(MAILGUN, () => ({ delayMs: 3_000, ...queued("late") }));
    const started = Date.now();
    const hung = await mg.send(mail({ deliveryOptions: { maxAttempts: 3, timeoutMs: 300 } }));
    expect(hung.success).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

// ─── Postmark ───────────────────────────────────────────────────────────────

describe("PostmarkTransport", () => {
  const POSTMARK = "api.postmarkapp.com";
  const pm = new PostmarkTransport({
    serverToken: "00000000-0000-4000-8000-postmarktest",
    from: "Acme <no-reply@example.com>",
  });
  const mail = (overrides: Parameters<typeof task>[0] = {}) =>
    task({
      channel: "email",
      destination: "ada@example.com",
      content: {
        subject: "Commande expédiée 📦",
        text: "Votre commande n°9481 est en route.\nMerci <3",
        replyTo: "support@example.com",
      },
      ...overrides,
    });
  const sent = (id: string) => ({
    json: {
      To: "ada@example.com",
      SubmittedAt: "2026-12-14T10:00:00Z",
      MessageID: id,
      ErrorCode: 0,
      Message: "OK",
    },
  });
  const refused = (code: number, message: string) => ({
    status: 422,
    json: { ErrorCode: code, Message: message },
  });

  it("sends the email as JSON with the server token, as Postmark receives it", async () => {
    net.on(POSTMARK, () => sent("b7bc2f4a-e38e-4336-af7d-e6c392c2f817"));
    const headers = {
      "List-Unsubscribe": "<https://notifkit.example/v1/unsubscribe?token=abc>",
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    };

    const r = await pm.send(
      mail({ deliveryOptions: { maxAttempts: 3, timeoutMs: 2_000, headers } }),
    );

    expect(r).toEqual({ success: true, providerMessageId: "b7bc2f4a-e38e-4336-af7d-e6c392c2f817" });
    const req = net.requests[0]!;
    expect(req.method).toBe("POST");
    expect(req.path).toBe("/email");
    expect(req.headers["x-postmark-server-token"]).toBe("00000000-0000-4000-8000-postmarktest");
    expect(req.headers.accept).toBe("application/json");
    expect(req.json()).toEqual({
      From: "Acme <no-reply@example.com>",
      To: "ada@example.com",
      Subject: "Commande expédiée 📦",
      TextBody: "Votre commande n°9481 est en route.\nMerci <3",
      HtmlBody: "<p>Votre commande n°9481 est en route.<br>Merci &lt;3</p>",
      ReplyTo: "support@example.com",
      Headers: [
        { Name: "List-Unsubscribe", Value: headers["List-Unsubscribe"] },
        { Name: "List-Unsubscribe-Post", Value: headers["List-Unsubscribe-Post"] },
      ],
      MessageStream: "outbound",
    });
  });

  it("flags an address Postmark can't parse, but not an inactive one or a pending account's limit", async () => {
    net.on(POSTMARK, () => refused(300, "Invalid 'To' address: 'ada@example'."));
    expect(await pm.send(mail({ destination: "ada@example" }))).toMatchObject({
      success: false,
      invalidToken: true,
      retryable: false,
    });

    for (const [code, message] of [
      [406, "You tried to send to recipient(s) that have been marked as inactive."],
      [
        412,
        "While your account is pending approval, all recipient addresses must share the same domain as the 'From' address. The domain of the 'From' address is 'example.com', but you are attempting to send email to the following domain(s): 'example.org'.",
      ],
    ] as const) {
      net.on(POSTMARK, () => refused(code, message));
      const r = await pm.send(mail());
      expect(r).toMatchObject({ success: false, retryable: false });
      expect(r.invalidToken).toBeUndefined();
    }
  });

  it("never sends to a destination that is not one address", async () => {
    net.on(POSTMARK, () => sent("x"));
    for (const bad of [
      "ada@example.com, eve@example.com",
      "Ada <ada@example.com>",
      "ada@example.com\r\nBcc: eve@example.com",
    ]) {
      expect(await pm.send(mail({ destination: bad }))).toMatchObject({
        success: false,
        invalidToken: true,
      });
    }
    expect(net.requests).toEqual([]);
  });

  it("does not follow a redirect, retries an outage, and gives up on a hung API within the task's timeout", async () => {
    net.on(POSTMARK, (req) =>
      req.method === "POST"
        ? { status: 301, headers: { location: "https://api.postmarkapp.com/email/batch" } }
        : sent("x"),
    );
    expect(await pm.send(mail())).toMatchObject({ success: false, retryable: false });
    expect(net.requests.map((r) => r.method)).toEqual(["POST"]);

    net.on(POSTMARK, () => ({
      status: 500,
      json: { ErrorCode: 101, Message: "An unexpected error occurred." },
    }));
    expect(await pm.send(mail())).toEqual({
      success: false,
      error: "Postmark error 500: An unexpected error occurred. (ErrorCode 101)",
    });

    net.on(POSTMARK, () => ({ delayMs: 3_000, ...sent("late") }));
    const started = Date.now();
    const hung = await pm.send(mail({ deliveryOptions: { maxAttempts: 3, timeoutMs: 300 } }));
    expect(hung.success).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

// ─── Which failures are worth retrying ─────────────────────────────────────
//
// `retryable: false` tells delivery that sending again cannot help: it fails
// the task at once, and the circuit breaker does not count it against the
// provider. A request the provider refused as wrong (4xx) is that; a timeout,
// a rate limit, a 5xx or a dropped connection is not.

type Reply = Parameters<FakeInternet["on"]>[1];
const permanent = { success: false, retryable: false };
const notPermanent = (r: { success: boolean; retryable?: boolean }) =>
  r.success === false && r.retryable !== false;

describe("which failures are worth retrying", () => {
  describe("Telegram", () => {
    const t = new TelegramTransport({ botToken: "123:abc" });
    const reply =
      (status: number, description: string): Reply =>
      () => ({
        status,
        json: { ok: false, error_code: status, description },
      });

    it("gives up on a request Telegram refused, or a chat that is gone", async () => {
      net.on("api.telegram.org", reply(400, "Bad Request: message is too long"));
      expect(await t.send(task({ destination: "1" }))).toMatchObject(permanent);
      net.on("api.telegram.org", reply(403, "Forbidden: bot was blocked by the user"));
      expect(await t.send(task({ destination: "1" }))).toMatchObject({
        ...permanent,
        invalidToken: true,
      });
      expect(await t.send(task({ destination: undefined }))).toMatchObject(permanent);
    });

    it("tries again after a rate limit, a server error or a dropped connection", async () => {
      net.on("api.telegram.org", reply(429, "Too Many Requests: retry after 5"));
      expect(notPermanent(await t.send(task({ destination: "1" })))).toBe(true);
      net.on("api.telegram.org", () => ({ status: 502, text: "<html>Bad Gateway</html>" }));
      expect(notPermanent(await t.send(task({ destination: "1" })))).toBe(true);
      net.on("api.telegram.org", () => "hang-up");
      expect(notPermanent(await t.send(task({ destination: "1" })))).toBe(true);
    });
  });

  describe("Discord", () => {
    const d = new DiscordTransport();
    const hook = "https://discord.com/api/webhooks/1/abc";

    it("gives up on a request Discord refused, or a webhook that is gone", async () => {
      net.on("discord.com", () => ({
        status: 400,
        json: { message: "Cannot send an empty message" },
      }));
      expect(await d.send(task({ destination: hook }))).toMatchObject(permanent);
      net.on("discord.com", () => ({ status: 404, json: { message: "Unknown Webhook" } }));
      expect(await d.send(task({ destination: hook }))).toMatchObject({
        ...permanent,
        invalidToken: true,
      });
      expect(await d.send(task({ destination: "https://evil.com/x" }))).toMatchObject(permanent);
    });

    it("tries again after a rate limit or a server error", async () => {
      net.on("discord.com", () => ({
        status: 429,
        json: { message: "You are being rate limited." },
      }));
      expect(notPermanent(await d.send(task({ destination: hook })))).toBe(true);
      net.on("discord.com", () => ({ status: 503, text: "unavailable" }));
      expect(notPermanent(await d.send(task({ destination: hook })))).toBe(true);
    });
  });

  describe("ntfy", () => {
    const n = new NtfyTransport();
    const error =
      (status: number, code: number, message: string): Reply =>
      () => ({
        status,
        json: { code, http: status, error: message, link: "https://ntfy.sh/docs/publish/" },
      });

    it("gives up on a request ntfy refused, without flagging the topic", async () => {
      for (const [status, code, message] of [
        [401, 40101, "unauthorized"],
        [403, 40301, "forbidden"],
        [410, 41002, "UnifiedPush topic has had no subscriber for too long"],
      ] as const) {
        net.on("ntfy.sh", error(status, code, message));
        const refused = await n.send(task({ destination: "alerts" }));
        expect(refused).toMatchObject(permanent);
        expect(refused.invalidToken).toBeUndefined();
      }
      net.on("ntfy.sh", error(400, 40010, "invalid request: topic name is not allowed"));
      expect(await n.send(task({ destination: "docs" }))).toMatchObject(permanent);
      expect(await n.send(task({ destination: undefined }))).toMatchObject(permanent);
    });

    it("tries again after a rate limit, a server error or a dropped connection", async () => {
      net.on("ntfy.sh", error(429, 42901, "limit reached: too many requests"));
      const limited = await n.send(task({ destination: "alerts" }));
      expect(notPermanent(limited)).toBe(true);
      expect(limited.throttled).toBe(true);
      net.on("ntfy.sh", () => ({ status: 502, text: "<html>Bad Gateway</html>" }));
      expect(notPermanent(await n.send(task({ destination: "alerts" })))).toBe(true);
      net.on("ntfy.sh", () => "hang-up");
      expect(notPermanent(await n.send(task({ destination: "alerts" })))).toBe(true);
    });
  });

  describe("Slack", () => {
    // The Web API answers almost every error with HTTP 200 and a code.
    const s = new SlackTransport({ botToken: "xoxb" });
    const webhook = new SlackTransport({ webhookUrl: "https://hooks.slack.com/services/T/B/x" });

    it("gives up on a request Slack refused", async () => {
      for (const error of ["is_archived", "invalid_blocks", "msg_too_long", "invalid_auth"]) {
        net.on("slack.com", () => ({ json: { ok: false, error } }));
        expect(await s.send(task({ destination: "C" }))).toMatchObject(permanent);
      }
      net.on("hooks.slack.com", () => ({ status: 400, text: "invalid_payload" }));
      expect(await webhook.send(task({ destination: undefined }))).toMatchObject(permanent);
      expect(await new SlackTransport().send(task({ destination: "C1" }))).toMatchObject(permanent);
    });

    it("tries again after a rate limit, an outage on Slack's side or a dropped connection", async () => {
      for (const error of ["ratelimited", "internal_error", "service_unavailable"]) {
        net.on("slack.com", () => ({ json: { ok: false, error } }));
        expect(notPermanent(await s.send(task({ destination: "C" })))).toBe(true);
      }
      net.on("hooks.slack.com", () => ({ status: 500, text: "oops" }));
      expect(notPermanent(await webhook.send(task({ destination: undefined })))).toBe(true);
      net.on("hooks.slack.com", () => "hang-up");
      expect(notPermanent(await webhook.send(task({ destination: undefined })))).toBe(true);
    });
  });

  describe("WhatsApp", () => {
    const w = new WhatsAppTransport({ phoneNumberId: "PN1", accessToken: "tok" });
    const send = () => w.send(task({ destination: "+1555", content: { text: "x" } }));
    const graphError =
      (status: number, code: number): Reply =>
      () => ({
        status,
        json: { error: { code, message: `error ${code}` } },
      });

    it("gives up on a request Meta refused", async () => {
      net.on("graph.facebook.com", graphError(400, 131009)); // parameter value is not valid
      expect(await send()).toMatchObject(permanent);
      expect(await w.send(task({ destination: undefined }))).toMatchObject(permanent);
    });

    it("tries again after a rate limit, even the ones Meta sends as a 400", async () => {
      for (const code of [4, 80007, 130429, 131048, 131056]) {
        net.on("graph.facebook.com", graphError(400, code));
        expect(notPermanent(await send())).toBe(true);
      }
      net.on("graph.facebook.com", graphError(429, 130429));
      expect(notPermanent(await send())).toBe(true);
      net.on("graph.facebook.com", graphError(500, 131000));
      expect(notPermanent(await send())).toBe(true);
    });
  });

  describe("Resend", () => {
    const r = new ResendTransport({ apiKey: "re_test", from: "a@acme.test" });
    const rejection =
      (statusCode: number, name: string): Reply =>
      () => ({
        status: statusCode,
        json: { statusCode, name, message: name },
      });

    it("gives up on a request Resend refused", async () => {
      net.on("api.resend.com", rejection(422, "validation_error"));
      expect(await r.send(task({ destination: "nope" }))).toMatchObject(permanent);
      net.on("api.resend.com", rejection(403, "invalid_from_address"));
      expect(await r.send(task({ destination: "u@x.com" }))).toMatchObject(permanent);
      expect(await r.send(task({ destination: undefined }))).toMatchObject(permanent);
    });

    it("tries again after a rate limit, a server error or a dropped connection", async () => {
      net.on("api.resend.com", rejection(429, "rate_limit_exceeded"));
      expect(notPermanent(await r.send(task({ destination: "u@x.com" })))).toBe(true);
      net.on("api.resend.com", rejection(500, "internal_server_error"));
      expect(notPermanent(await r.send(task({ destination: "u@x.com" })))).toBe(true);
      net.on("api.resend.com", () => "hang-up");
      expect(notPermanent(await r.send(task({ destination: "u@x.com" })))).toBe(true);
    });
  });

  describe("Web Push", () => {
    const vapid = generateVAPIDKeys();
    const wp = new WebPushTransport({
      vapidSubject: "mailto:push@example.com",
      vapidPublicKey: vapid.publicKey,
      vapidPrivateKey: vapid.privateKey,
    });
    const FCM = "fcm.googleapis.com";
    const push = () =>
      task({
        channel: "push",
        destination: fakeBrowser(`https://${FCM}/fcm/send/abc:APA91b-test`).destination,
      });

    it("gives up on a push the service refused, and flags the subscription only when it is gone", async () => {
      for (const [status, text] of [
        [400, "invalid JWT provided\n"],
        [401, "authorization header must be specified.\n"],
        [
          403,
          "the VAPID credentials in the authorization header do not correspond to the credentials used to create the subscriptions.\n",
        ],
        [413, "payload too large\n"],
        // What FCM answers to a message over 4,096 bytes.
        [400, "binary data passed in the request must be less than 4096 bytes.\n"],
      ] as const) {
        net.on(FCM, () => ({ status, text }));
        expect(await wp.send(push())).toMatchObject({ ...permanent, invalidToken: false });
      }
      for (const status of [404, 410]) {
        net.on(FCM, () => ({ status, text: "push subscription has unsubscribed or expired.\n" }));
        expect(await wp.send(push())).toMatchObject({ ...permanent, invalidToken: true });
      }
    });

    it("tries again after a rate limit, a server error or a dropped connection", async () => {
      net.on(FCM, () => ({ status: 429, text: "Too Many Requests\n" }));
      const limited = await wp.send(push());
      expect(notPermanent(limited)).toBe(true);
      expect(limited.throttled).toBe(true);
      net.on(FCM, () => ({ status: 502, text: "<html>Bad Gateway</html>" }));
      expect(notPermanent(await wp.send(push()))).toBe(true);
      net.on(FCM, () => "hang-up");
      expect(notPermanent(await wp.send(push()))).toBe(true);
    });
  });

  describe("OneSignal", () => {
    const ONESIGNAL = "api.onesignal.com";
    const os = new OneSignalTransport({
      appId: "9a3e6f2c-1b4d-4c8e-9f7a-2d5b6c8e1f30",
      apiKey: "os_v2_app_testkeytestkey",
    });
    const push = () =>
      task({ channel: "push", destination: "1dd608f2-c6a1-11e3-851d-000c2940e62c" });
    const rejection =
      (status: number, message: string): Reply =>
      () => ({ status, json: { errors: [message] } });

    it("gives up on a request OneSignal refused, without flagging the subscription", async () => {
      for (const [status, message] of [
        [400, "Message Notifications must have English language content"],
        [
          401,
          "Access denied.  Please include an 'Authorization: ...' header with a valid API key (https://documentation.onesignal.com/docs/en/keys-and-ids#api-keys).",
        ],
        [403, "This API is not available for applications on your plan."],
      ] as const) {
        net.on(ONESIGNAL, rejection(status, message));
        const refused = await os.send(push());
        expect(refused).toMatchObject(permanent);
        expect(refused.invalidToken).toBeUndefined();
      }
    });

    it("tries again after a rate limit, a server error or a dropped connection", async () => {
      net.on(ONESIGNAL, () => ({
        status: 429,
        json: { errors: ["API rate limit exceeded."] },
        headers: { "retry-after": "1" },
      }));
      const limited = await os.send(push());
      expect(notPermanent(limited)).toBe(true);
      expect(limited.throttled).toBe(true);
      net.on(ONESIGNAL, () => ({ status: 503, text: "" }));
      expect(notPermanent(await os.send(push()))).toBe(true);
      net.on(ONESIGNAL, () => "hang-up");
      expect(notPermanent(await os.send(push()))).toBe(true);
    });
  });
  describe("Mailgun", () => {
    const MAILGUN = "api.mailgun.net";
    const mg = new MailgunTransport({
      apiKey: "key-testkeytestkey",
      domain: "mg.example.com",
      from: "Acme <no-reply@mg.example.com>",
    });
    const mail = () => task({ channel: "email", destination: "ada@example.com" });

    it("gives up on a request Mailgun refused, without flagging the address", async () => {
      for (const reply of [
        { status: 401, text: "Forbidden" },
        { status: 404, json: { message: "Domain not found: mg.example.com" } },
        {
          status: 400,
          json: { message: "from parameter is not a valid address. please check documentation" },
        },
      ]) {
        net.on(MAILGUN, () => reply);
        const refused = await mg.send(mail());
        expect(refused).toMatchObject(permanent);
        expect(refused.invalidToken).toBeUndefined();
      }
    });

    it("tries again after a rate limit, a server error or a dropped connection", async () => {
      net.on(MAILGUN, () => ({ status: 429, json: { message: "Too many requests" } }));
      const limited = await mg.send(mail());
      expect(notPermanent(limited)).toBe(true);
      expect(limited.throttled).toBe(true);
      net.on(MAILGUN, () => ({ status: 503, text: "" }));
      expect(notPermanent(await mg.send(mail()))).toBe(true);
      net.on(MAILGUN, () => "hang-up");
      expect(notPermanent(await mg.send(mail()))).toBe(true);
    });
  });
  describe("Postmark", () => {
    const POSTMARK = "api.postmarkapp.com";
    const pm = new PostmarkTransport({
      serverToken: "00000000-0000-4000-8000-postmarktest",
      from: "no-reply@example.com",
    });
    const mail = () => task({ channel: "email", destination: "ada@example.com" });
    const rejection =
      (status: number, code: number, message: string): Reply =>
      () => ({ status, json: { ErrorCode: code, Message: message } });

    it("gives up on a request Postmark refused, without flagging the address", async () => {
      for (const reply of [
        rejection(401, 10, "Request does not contain a valid Server token."),
        rejection(
          422,
          400,
          "The 'From' address you supplied is not a Sender Signature on your account.",
        ),
        rejection(422, 406, "You tried to send to recipient(s) that have been marked as inactive."),
        rejection(422, 300, "Provide either email TextBody or HtmlBody or both."),
      ]) {
        net.on(POSTMARK, reply);
        const refused = await pm.send(mail());
        expect(refused).toMatchObject(permanent);
        expect(refused.invalidToken).toBeUndefined();
      }
    });

    it("tries again after a rate limit, a server error or a dropped connection", async () => {
      net.on(POSTMARK, rejection(429, 429, "Rate limit exceeded"));
      const limited = await pm.send(mail());
      expect(notPermanent(limited)).toBe(true);
      expect(limited.throttled).toBe(true);
      net.on(POSTMARK, rejection(503, 100, "Maintenance"));
      expect(notPermanent(await pm.send(mail()))).toBe(true);
      net.on(POSTMARK, () => "hang-up");
      expect(notPermanent(await pm.send(mail()))).toBe(true);
    });
  });
});

// ─── A provider end to end ─────────────────────────────────────────────────

describe("Resend inside notifkit", () => {
  const infra = useInfra();
  let app: Running;
  const secret = `whsec_${randomBytes(24).toString("base64")}`;

  beforeAll(async () => {
    app = await startNotifkit(infra, {
      services: ["api", "enricher", "engine", "delivery", "events"],
      providers: [
        new ResendTransport({
          apiKey: "re_live",
          from: "no-reply@acme.test",
          webhookSecret: secret,
        }),
      ],
      env: { RATE_LIMIT_PER_HOUR: "100000" },
    });
  }, 120_000);
  afterAll(async () => {
    await app?.stop();
  }, 60_000);

  it("delivers through Resend's API, then suppresses the address when Resend reports a hard bounce", async () => {
    let n = 0;
    net.on("api.resend.com", () => ({ json: { id: `re-${++n}` } }));
    const p = await app.project();
    await p.api("PUT", "/v1/templates", {
      templates: [
        { id: "t", channel: "email", content: { subject: "Hi {{name}}", text: "Hello" } },
      ],
    });
    await p.api("POST", "/v1/users", { id: "u", email: "gone@x.com" });
    await p.api("POST", "/v1/notify", { user: "u", template: "t", data: { name: "Al" } });

    await waitFor("sent to Resend", () => net.requests.some((r) => r.host === "api.resend.com"));
    const sent = net.requests.find((r) => r.host === "api.resend.com")!.json();
    expect(sent).toMatchObject({ to: "gone@x.com", subject: "Hi Al", from: "no-reply@acme.test" });
    await waitFor("logged", async () => {
      const rows =
        await infra.sql`SELECT 1 FROM message_logs WHERE provider_message_id = 're-1' AND status = 'delivered'`;
      return rows.length === 1;
    });

    const payload = JSON.stringify({
      type: "email.bounced",
      data: { email_id: "re-1", to: ["gone@x.com"], bounce: { type: "Permanent" } },
    });
    const res = await apiClient(app.baseUrl)("POST", "/webhooks/resend", payload, {
      "content-type": "application/json",
      ...svixSign(secret, "msg_e2e", Math.floor(Date.now() / 1000), payload),
    });
    expect(res.status).toBe(200);

    const suppressions = await p.api("GET", "/v1/suppressions");
    expect(suppressions.body.suppressions.map((s: any) => [s.target, s.reason])).toEqual([
      ["gone@x.com", "bounced"],
    ]);
  });
});
