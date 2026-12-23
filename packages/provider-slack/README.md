# @notifkit/provider-slack

Slack transport for [notifkit](https://github.com/devkitshq/notifkit). Registers
against the `slack` channel and posts through either a Slack bot token
(`chat.postMessage`) or a plain Incoming Webhook URL — whichever a recipient's
stored contact target resolves to.

```bash
npm install @notifkit/provider-slack
```

```ts
import { NotifkitServer } from "notifkit";
import { SlackTransport } from "@notifkit/provider-slack";

const server = new NotifkitServer({
  services: ["all"],
  providers: [
    new SlackTransport({
      botToken: process.env.SLACK_BOT_TOKEN, // xoxb-...
    }),
  ],
});
```

## Whichever credential you have

`SlackTransport` picks up whatever you give it — there's no one required
shape:

| Option                      | What it's for                                                                                                                            |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `botToken` (or `token`)     | A bot/user OAuth token (`xoxb-...`/`xoxp-...`). Needed for `chat.postMessage` sends to a channel or user ID.                             |
| `webhookUrl`                | A default Incoming Webhook URL, used when a message names no destination of its own. Lets a single-channel setup skip contacts entirely. |
| `appId`                     | Purely descriptive — shows up in log lines so you can tell multiple Slack app installations apart. Doesn't affect sending.               |
| `clientId` / `clientSecret` | Exchange a Slack OAuth code for a workspace bot token.                                                                                   |

A recipient's `slack` contact target (or a template's own `channel`
override, or the transport's `webhookUrl` fallback) decides how the message
is actually delivered:

- A Slack **channel ID** (`C0123456789`) or **user ID** (`U0123456789`, for a
  DM) is sent via `chat.postMessage` using `botToken`/`token`.
- A full **Incoming Webhook URL** (`https://hooks.slack.com/services/...`) is
  posted to directly — no token required, so a single-channel integration
  needs nothing but that URL.

A template may also pin its own channel with a `channel` field in its
content, the same way other transports let a template override their default
sender — useful for routing everything to one shared room (e.g.
`system-alerts`) regardless of the recipient's own contact target.

### Connect multiple workspaces

Apply the database migration and upgrade every API instance and worker before
enabling connections on the API. Older workers can drop the connection ID and
send through the global Slack token. Configure delivery workers first.

Set the same random `CONNECTION_SECRET` (at least 32 characters) on the API and
delivery workers. Keep it stable so workers can decrypt existing tokens.
Register the Slack transport with `clientId` and `clientSecret` on the API.
The highest-priority Slack transport handles connections. Its `botToken` is
optional and serves contacts without a connection.

1. Request `chat:write`, `chat:write.public`, `channels:read` and `groups:read`
   in Add to Slack. Redirect back to your app and validate OAuth `state`
   against the installing admin's session.
2. From your backend, use the project API key to
   `POST /v1/connections/slack` with `{ code, redirectUri }`. Reinstalling the
   same workspace replaces the token and keeps its connection ID.
3. Use `GET /v1/connections/:id/destinations` to list channels. Pass
   `nextCursor` as the next request's `cursor` query parameter.
4. Call `POST /v1/users/:id/contacts` with
   `{ "channel": "slack", "target": "C123", "connectionId": "<connection ID>" }`.
   Use a Slack ID for connected contacts. Incoming webhooks work independently.

`GET /v1/connections` lists workspace metadata and flags revoked credentials
with `broken: true`. `DELETE /v1/connections/:id` removes the token and disables
linked contacts. Re-add the contacts explicitly to resume delivery.

### Message content

Templates render into `text` (or `body`) and, optionally, a Slack
[Block Kit](https://api.slack.com/block-kit) `blocks` array:

```ts
await notifkit.syncTemplates({
  templates: [
    {
      id: "deploy-failed",
      channel: "webhook",
      content: {
        text: "Deploy failed for {{service}}",
        blocks: [
          {
            type: "section",
            text: { type: "mrkdwn", text: "*Deploy failed* for `{{service}}`" },
          },
        ],
      },
    },
  ],
});
```

A destination Slack reports as gone (`channel_not_found`, `is_archived`,
`user_not_found`, …) is returned as an invalid token, so notifkit stops
retrying it and can flag the contact. Requires `notifkit` as a peer
dependency. Documentation: [notifkit.dev/docs](https://notifkit.dev/docs/).
MIT licensed.
