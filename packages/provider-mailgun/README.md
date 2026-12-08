# @notifkit/provider-mailgun

[Mailgun](https://www.mailgun.com) email transport for
[notifkit](https://github.com/devkitshq/notifkit), with signature-verified
delivery webhooks. No SDK: a send is one HTTP request.

```bash
npm install @notifkit/provider-mailgun
```

Or start a new app already wired to Mailgun:

```bash
npm create notifkit@latest my-app -- -p mailgun
```

```ts
import { NotifkitServer } from "notifkit";
import { MailgunTransport } from "@notifkit/provider-mailgun";

const server = new NotifkitServer({
  services: ["all"],
  providers: [
    new MailgunTransport({
      apiKey: process.env.MAILGUN_API_KEY!,
      domain: "mg.example.com",
      from: "Acme <no-reply@mg.example.com>",
      webhookSigningKey: process.env.MAILGUN_WEBHOOK_SIGNING_KEY,
    }),
  ],
});
```

## Options

| Option                 | Required | Description                                                                                                                |
| ---------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------- |
| `apiKey`               | yes      | A Mailgun API key, sent as basic auth `api:<key>`.                                                                         |
| `domain`               | yes      | The sending domain as Mailgun lists it (`mg.example.com`, or a sandbox domain).                                            |
| `from`                 | yes      | Sender for any template without its own `from`, on the sending domain.                                                     |
| `baseUrl`              | no       | `https://api.mailgun.net` by default. Accounts in the EU region use `https://api.eu.mailgun.net`.                          |
| `webhookSigningKey`    | no       | The HTTP webhook signing key (Settings → API security), not the API key. The webhook route is only mounted when it is set. |
| `webhookMaxAgeSeconds` | no       | How old a webhook's signed timestamp may be. 15 minutes by default.                                                        |
| `limits`               | no       | Local send rate. Defaults to `{ limit: 1000, windowSeconds: 10 }`.                                                         |
| `logger`               | no       | A notifkit `Logger`.                                                                                                       |

The key, domain, sender and base URL are checked when the transport is created,
so a missing one fails at startup rather than on every send.

A sandbox domain only sends to the addresses you add as authorized recipients,
up to five. Anyone else is refused with a 403.

## What is sent

One `POST {baseUrl}/v3/{domain}/messages`, form-encoded:

- **to**: the contact's address. Anything other than one plain address (a list,
  a display name, a line break) is refused without a request.
- **from**: the template's `from`, or the transport's.
- **subject**: the template's `subject` (or `title`), `Notification` without one.
- **text** and **html**: the template's `text` (or `body`) and `html` (or
  `htmlBody`). A text-only template gets an HTML part built from its text,
  escaped.
- **h:Reply-To** from the template's `replyTo`, and the headers notifkit adds
  (`List-Unsubscribe` and `List-Unsubscribe-Post` on topic-bearing mail) as
  `h:` fields.

Mailgun answers with the message id, recorded without its angle brackets as the
`providerMessageId`, the way webhook events give it.

## Failed sends

- **A 400 that names the `to` address**, or a destination that isn't an
  address: the contact is flagged.
- **Other 4xx** (401 for the key, 403 for a sandbox recipient that isn't
  authorized, 404 for an unknown domain): permanent, not retried, not flagged.
- **429**: waits for capacity. **Timeouts, network errors and 5xx**: retried.
- **Redirects** are not followed, and a 200 without a message id is not a
  success.

Mailgun has no idempotency key for sends, so a retry after a timeout can send
the email twice, as with most providers.

## Webhooks

Set `webhookSigningKey`, then in Mailgun (Sending → Webhooks) point the events
you want at `https://<your notifkit>/webhooks/mailgun`:

| Mailgun event                                           | notifkit status                                            |
| ------------------------------------------------------- | ---------------------------------------------------------- |
| Permanent failure, reason `bounce` or `suppress-bounce` | `bounced`, hard: the address is suppressed                 |
| Any other failure                                       | `bounced`, soft: recorded only                             |
| Spam complaint                                          | `complained`                                               |
| Unsubscribe                                             | `unsubscribed`                                             |
| Opened, clicked                                         | `opened`, `clicked` (with the URL), if tracking is enabled |
| Accepted, delivered, and others                         | ignored                                                    |

Only a mailbox that is gone suppresses the address. Mailgun also marks a failure
permanent when it stops retrying (reason `old`) or when the receiving server
blocked the message (`espblock`, `generic`): the address may still work, so
those are soft bounces, as temporary failures are.

Each webhook is checked before it is read: the HMAC-SHA256 of its timestamp and
token, keyed with the signing key, must match its signature. As Mailgun
recommends, a timestamp older than `webhookMaxAgeSeconds` is refused too, so an
old captured webhook can't be played again. This never drops Mailgun's own
retries after a failed delivery: Mailgun signs each retry anew, with a fresh
timestamp. A webhook replayed inside the window changes nothing, since notifkit
stores each event and each suppression once.

Requires `notifkit` as a peer dependency. Documentation:
[notifkit.dev/docs](https://notifkit.dev/docs/). MIT licensed.
