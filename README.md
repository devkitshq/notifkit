<div align="center">

# notifkit

**You shouldn't have to build a notification system.**

Self-hosted notification infrastructure for product notifications. One API call handles push, email, SMS and chat (plus webhooks or anything else through a small transport you write), with preferences, quiet hours, retries, fallback, scheduling, workflows, an admin dashboard, and delivery logs built in.

[![npm version](https://img.shields.io/npm/v/notifkit.svg?style=flat-square&color=6366f1)](https://www.npmjs.com/package/notifkit) [![npm downloads](https://img.shields.io/npm/dm/notifkit.svg?style=flat-square&color=6366f1)](https://www.npmjs.com/package/notifkit) [![Coverage](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/devkitshq/notifkit/badges/coverage.json&style=flat-square)](https://github.com/devkitshq/notifkit/actions/workflows/ci.yml) [![TypeScript](https://img.shields.io/badge/TypeScript-5.0+-3178c6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Node.js](https://img.shields.io/badge/node-%3E%3D22.0.0-339933.svg?style=flat-square)](https://nodejs.org) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg?style=flat-square)](./LICENSE)

[Documentation](https://notifkit.dev/docs/) · [Quickstart](https://notifkit.dev/docs/quickstart.html) · [Examples](https://notifkit.dev/docs/examples.html) · [Production support](#production-support) · [notifkit.dev](https://notifkit.dev)

</div>

Like Novu, Knock or Courier, except it runs on the PostgreSQL and Redis you already have, your workflows live in your code, and there is no per-message bill.

```ts
await notifkit.notify({
  user: "usr_123",
  template: "order-shipped",
  channels: ["push", "email"],
  fallback: true,
});
```

That call tries push, then email if push fails. Preferences, consent, quiet hours, retries, deduplication, throttling, template rendering, and delivery tracking all happen behind it.

## Why would I need notifkit?

- **Notification code is everywhere.** Every service calls its own email, SMS and push SDKs. notifkit puts all of it behind one `notify()` call.
- **A provider goes down and messages vanish.** Then you write retries, fallback and recovery yourself. notifkit retries, switches channel with `fallback: true`, and keeps failures in a dead-letter queue you can replay.
- **Users get the same message twice.** API retries, webhook redeliveries and worker restarts all cause duplicate sends. notifkit deduplicates with 24-hour idempotency keys.
- **Opt-outs live in five places.** Preferences, consent and quiet hours drift apart across providers. notifkit checks them once, before every send.
- **"Send a reminder in 3 days, unless they've already paid" needs a queue, a cron job and a state table.** In notifkit it's a TypeScript workflow that survives restarts.
- **"Did the password reset go out?" turns into a log hunt.** The dashboard shows every message's delivery status, every failure, and queue health.

## Quickstart

You need Node 22+ and Docker running. In development notifkit starts throwaway PostgreSQL and Redis containers for you.

```bash
npm create notifkit@latest my-app   # or: npx notifkit create my-app
cd my-app
npm run dev                         # leave it running
```

In a second terminal:

```bash
npm run setup                       # create a project, save its API key to .env
npm run send                        # send a test notification
```

The default provider prints notifications to the server terminal, so you need no provider account to try it. Pass `--provider resend`, `twilio` or `fcm` to start with a real one. See [create-notifkit](./packages/create-notifkit) for the options.

To add notifkit to an app you already have, or to see what each generated file does, follow the [full quickstart](https://notifkit.dev/docs/quickstart.html). For production, see [Deployment](https://notifkit.dev/docs/deployment.html).

## How it compares

|                  | notifkit                    | Novu                                           |
| :--------------- | :-------------------------- | :--------------------------------------------- |
| Self-hosted      | Yes                         | Yes                                            |
| Storage          | PostgreSQL + Redis          | MongoDB + Redis                                |
| Workflows        | TypeScript in your codebase | Code via a bridge endpoint, or a visual editor |
| Channel fallback | Built in: `fallback: true`  | Built from workflow step conditions            |
| In-app inbox UI  | No                          | Yes                                            |
| Admin dashboard  | Yes                         | Yes                                            |
| MCP server       | Yes                         | Yes                                            |
| License          | MIT, no paid edition        | MIT core, commercial enterprise modules        |

**Knock and Courier** are hosted SaaS. Both have a free tier of about 10k notifications a month; past that, Knock's Starter plan is $250/month for 50k plus $5 per extra 1,000, and Courier bills per send. notifkit costs whatever your Postgres and Redis cost. _(Pricing checked October 2026. See their pricing pages for current numbers.)_

If you need an in-app inbox or 75 provider adapters today, Novu is the more complete choice. Choose notifkit if you want reliability features like provider fallback without a commercial license, a small codebase you can read, and published failure testing.

Longer comparisons: [Novu](https://notifkit.dev/docs/vs/novu.html) · [Knock](https://notifkit.dev/docs/vs/knock.html) · [Courier](https://notifkit.dev/docs/vs/courier.html)

## What it handles

| The question                                | What notifkit does                                                  |
| :------------------------------------------ | :------------------------------------------------------------------ |
| "What happens when a provider goes down?"   | Circuit breakers, exponential backoff, DLQ replay                   |
| "What if a worker dies mid-send?"           | Consumer groups reclaim and replay in-flight messages               |
| "Will a retried request send twice?"        | Same `X-Idempotency-Key` within 24 hours is delivered once          |
| "What if push fails?"                       | Falls back to the next channel you listed: SMS, then email          |
| "What if the user is asleep?"               | Quiet hours in the user's timezone; the send waits for the window   |
| "What about OTPs during a marketing blast?" | `critical` runs on its own lane and skips quiet hours               |
| "What if they unsubscribed?"                | RFC 8058 one-click unsubscribe; bounces and complaints suppress too |
| "Can several apps share one deployment?"    | Projects, each with its own API keys, data and rate limit           |
| "Can my Python or Go service use it?"       | Yes. It is a REST API; the TypeScript SDK is optional               |

## Providers

Bring your own provider accounts. First-party packages:

- [`@notifkit/provider-resend`](./packages/provider-resend): transactional email via Resend
- [`@notifkit/provider-smtp`](./packages/provider-smtp): email through any SMTP server, via nodemailer
- [`@notifkit/provider-ses`](./packages/provider-ses): email via AWS SES, with bounces and complaints through SNS
- [`@notifkit/provider-mailgun`](./packages/provider-mailgun): email via Mailgun, with signature-verified delivery webhooks
- [`@notifkit/provider-postmark`](./packages/provider-postmark): email via Postmark, with bounce and spam complaint webhooks
- [`@notifkit/provider-web-push`](./packages/provider-web-push): browser push notifications via Web Push (VAPID), without Firebase
- [`@notifkit/provider-fcm`](./packages/provider-fcm): push notifications via Firebase Cloud Messaging
- [`@notifkit/provider-ntfy`](./packages/provider-ntfy): push notifications to an ntfy topic, on ntfy.sh or a self-hosted server
- [`@notifkit/provider-onesignal`](./packages/provider-onesignal): push notifications to OneSignal subscriptions, mobile and web, through the OneSignal REST API
- [`@notifkit/provider-twilio`](./packages/provider-twilio): SMS via Twilio, with signature-verified delivery status callbacks
- [`@notifkit/provider-vonage`](./packages/provider-vonage): SMS via the Vonage Messages API, with signature-verified status webhooks
- [`@notifkit/provider-slack`](./packages/provider-slack): Slack messages via Incoming Webhooks or the Web API
- [`@notifkit/provider-teams`](./packages/provider-teams): Microsoft Teams messages via a Workflows webhook
- [`@notifkit/provider-telegram`](./packages/provider-telegram): messages via a Telegram bot
- [`@notifkit/provider-discord`](./packages/provider-discord): messages via a Discord webhook
- [`@notifkit/provider-whatsapp`](./packages/provider-whatsapp): messages via Meta's WhatsApp Cloud API
- [`@notifkit/provider-console`](./packages/provider-console): prints instead of sending, for development and tests

For anything else, implement a `Transport`:

```ts
class MyTransport implements Transport {
  async send(message) {
    // Send through SES, Postmark, APNs,
    // SendGrid, a custom webhook, or anything else.
  }
}
```

## In-app messages

The `in-app` channel needs no provider and no contact: notifkit stores each message, and your app fetches and displays it.

```ts
await notifkit.notify({ user: "usr_1", template: "welcome", channels: ["email", "in-app"] });

const { messages, unreadCount } = await notifkit.getUserMessages("usr_1", { read: false });
await notifkit.markMessageRead("usr_1", messages[0].id);
```

Lists and bulk calls take the same filters, all of which must match: `read`, `templateId`, `since` and `until` (ISO times), `content` (JSON the message content must contain, such as `{"tags":["billing"]}`) and `ids` (up to 100, comma-separated over REST). An unknown or malformed filter is refused with 400.

Call these from your backend; API keys must not reach the browser. Over REST: `GET /v1/users/:id/messages`, `POST /v1/users/:id/messages/read` to mark all (or the filtered ones) read, `POST /v1/users/:id/messages/:messageId/read` or `/unread`, and `DELETE /v1/users/:id/messages/:messageId`, or `DELETE /v1/users/:id/messages` to delete all (or the filtered ones). Messages are kept until `INBOX_RETENTION_DAYS` (unset keeps them forever).

The first time a message is marked read, notifkit logs an `opened` event for it, so in-app reads show in the delivery logs and count toward campaign open rates. Marking it unread and read again logs nothing more.

If you register your own `in-app` transport, it is used instead. When services run as separate processes, pass it to the enricher, engine, scheduler and delivery services alike: the first three use it to decide whether a user without an in-app contact goes to the built-in inbox.

### From the browser

The browser can use its own inbox without an API key: the same routes under `/v1/inbox/:userId` instead of `/v1/users/:id`, sending the project id in `x-project-id`.

Without an inbox secret, anyone who knows a project id and a user id can read that inbox, and the project id is not hidden (unsubscribe links carry it). Set a secret in production:

```ts
// a client made with ADMIN_API_KEY; the secret needs 32+ characters
await admin.updateProject(projectId, { inboxSecret: process.env.INBOX_SECRET });

// your backend, for the signed-in user
import { inboxUserHash } from "notifkit";
const userHash = inboxUserHash(process.env.INBOX_SECRET, user.id);
```

The browser then sends `x-user-hash: <userHash>` with each call; requests without the right hash get 401. The hash is a hex HMAC-SHA256 of the user id, so any backend language can compute it. Set `inboxSecret: null` to turn the check off again.

## Run it from your AI agent

Connect the notifkit MCP server to Claude Code, Cursor, or any MCP client:

```bash
claude mcp add notifkit \
  --env NOTIFKIT_URL=http://localhost:3000 \
  --env NOTIFKIT_API_KEY=nk_live_... \
  -- npx -y @notifkit/mcp
```

Then ask things like "why didn't usr_9182 get their password reset?" or "how did yesterday's spring-sale campaign do?". [MCP docs →](https://notifkit.dev/docs/mcp.html)

Already have notification code scattered across your app? Point your coding agent at `https://notifkit.dev/llms-full.txt` and ask it to refactor that code into notifkit calls.

## Admin dashboard

Templates, workflows, and routing live in your code. The dashboard at `/admin` is an optional ops console: a live activity feed, delivery logs, queue depth per priority lane, workflow runs step by step, dead-letter replay, scheduled-send cancellation, and project and API key management.

To sign in, set `ADMIN_EMAIL` and `ADMIN_PASSWORD` before starting the server, then open `http://localhost:3000/admin`.

## Documentation

Everything lives at **[notifkit.dev/docs](https://notifkit.dev/docs/)**: [concepts](https://notifkit.dev/docs/concepts.html), [routing and fallback](https://notifkit.dev/docs/guides/routing.html), [preferences](https://notifkit.dev/docs/guides/preferences.html), [workflows](https://notifkit.dev/docs/guides/workflows.html), [architecture](https://notifkit.dev/docs/architecture.html), [operations](https://notifkit.dev/docs/operations.html) and the [API reference](https://notifkit.dev/docs/reference.html).

## Priority support

Need help running notifkit in production? We can deploy it on your infrastructure, implement workflows for your business, and give you priority support. Email [contact@devkitshq.com](mailto:contact@devkitshq.com?subject=notifkit%20production%20support).

## Contributing

Issues and pull requests are welcome.

```bash
npm install
npm run build
npm run build:dashboard
npm test
```

The test suite starts its own PostgreSQL and Redis containers, so Docker is the only thing you need running.

Questions, bugs, or ideas: [contact@devkitshq.com](mailto:contact@devkitshq.com), or open an issue. If notifkit saved you from building notification plumbing, a [star](https://github.com/devkitshq/notifkit) helps other developers find it.

## Contributors

<a href="https://github.com/devkitshq/notifkit/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=devkitshq/notifkit" alt="Contributors" />
</a>

## License

MIT. Use it for anything, including commercially. Every feature is in this repository: there is no paid edition and no hosted tier.
