# @notifkit/provider-postmark

[Postmark](https://postmarkapp.com) email transport for
[notifkit](https://github.com/devkitshq/notifkit), with bounce and spam
complaint webhooks. No SDK: a send is one HTTP request.

```bash
npm install @notifkit/provider-postmark
```

```ts
import { NotifkitServer } from "notifkit";
import { PostmarkTransport } from "@notifkit/provider-postmark";

const server = new NotifkitServer({
  services: ["all"],
  providers: [
    new PostmarkTransport({
      serverToken: process.env.POSTMARK_SERVER_TOKEN!,
      from: "Acme <no-reply@example.com>",
      webhookUsername: process.env.POSTMARK_WEBHOOK_USERNAME,
      webhookPassword: process.env.POSTMARK_WEBHOOK_PASSWORD,
    }),
  ],
});
```

## Options

| Option            | Required | Description                                                                                                                |
| ----------------- | -------- | -------------------------------------------------------------------------------------------------------------------------- |
| `serverToken`     | yes      | The Server API token, sent as `X-Postmark-Server-Token`.                                                                   |
| `from`            | yes      | Sender for any template without its own `from`: a confirmed sender signature, as an address or `Name <address>`.           |
| `messageStream`   | no       | The message stream to send through, `outbound` by default.                                                                 |
| `webhookUsername` | no       | Basic-auth user name Postmark sends with each webhook. Set it with `webhookPassword`: the route is only mounted with both. |
| `webhookPassword` | no       | Basic-auth password Postmark sends with each webhook.                                                                      |
| `limits`          | no       | Local send rate. Defaults to `{ limit: 1000, windowSeconds: 10 }`.                                                         |
| `logger`          | no       | A notifkit `Logger`.                                                                                                       |

The token, sender and webhook credentials are checked when the transport is
created, so a missing one fails at startup rather than on every send.

A new Postmark account is pending approval: until Postmark approves it, every
recipient must be on the same domain as the sender, and links are not tracked.

## What is sent

One `POST https://api.postmarkapp.com/email`:

- **To**: the contact's address. Anything other than one plain address (a list,
  a display name, a line break) is refused without a request.
- **From** and **ReplyTo**: the template's `from` and `replyTo`, or the
  transport's sender.
- **Subject**: the template's `subject` (or `title`), `Notification` without one.
- **TextBody** and **HtmlBody**: the template's `text` (or `body`) and `html`
  (or `htmlBody`). A text-only template gets an HTML part built from its text,
  escaped.
- **Headers**: the ones notifkit adds (`List-Unsubscribe` and
  `List-Unsubscribe-Post` on topic-bearing mail).
- **MessageStream**: `messageStream`.

Postmark answers with the `MessageID`, recorded as the `providerMessageId`.

## Failed sends

- **ErrorCode 300 naming `To`** (an address Postmark can't parse), or a
  destination that isn't an address: the contact is flagged.
- **ErrorCode 406**, an inactive recipient: Postmark already suppressed the
  address after a hard bounce, a complaint or a manual block. The send is
  permanent, and the webhook that caused the suppression is what flags it.
- **Other refusals** (401 for the token, 412 for a recipient outside the
  sender's domain while the account is pending, 422 for anything else in the
  request): permanent, not retried, not flagged.
- **429**: waits for capacity. **Timeouts, network errors and 5xx**: retried.
- **Redirects** are not followed, and a reply without a `MessageID` is not a
  success.

Postmark has no idempotency key for sends, so a retry after a timeout can send
the email twice, as with most providers.

## Webhooks

Postmark doesn't sign webhooks, so the route trusts only requests carrying the
basic-auth credentials you configured. In Postmark (Servers → your server →
Webhooks), add a webhook for
`https://<username>:<password>@<your notifkit>/webhooks/postmark` and pick the
events you want:

| Postmark record                                                                     | notifkit status                            |
| ----------------------------------------------------------------------------------- | ------------------------------------------ |
| Bounce, type `HardBounce` or `BadEmailAddress`                                      | `bounced`, hard: the address is suppressed |
| Bounce, other delivery failures (`SoftBounce`, `Transient`, `DnsError`, `Blocked`…) | `bounced`, soft: recorded only             |
| Bounce, type `SpamComplaint`; Spam complaint                                        | `complained`                               |
| Bounce, type `Unsubscribe`                                                          | `unsubscribed`                             |
| Subscription change: the recipient suppressed sending                               | `unsubscribed`                             |
| Open, Click                                                                         | `opened`, `clicked` (with the URL)         |
| Delivery, auto-replies and other notices                                            | ignored                                    |

Only a mailbox that is gone suppresses the address: a full mailbox, a DNS error
or a block of this sender says nothing about whether it still works. A
subscription change after a hard bounce or a complaint is ignored, since that
bounce or complaint has its own webhook.

Postmark sends Open and Click records only when open and link tracking are on
for the server, in its settings (Servers → your server → Settings → Tracking).

Requires `notifkit` as a peer dependency. Documentation:
[notifkit.dev/docs](https://notifkit.dev/docs/). MIT licensed.
