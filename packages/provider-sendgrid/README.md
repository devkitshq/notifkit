# @notifkit/provider-sendgrid

SendGrid email transport for [notifkit](https://github.com/devkitshq/notifkit).
Sends through the SendGrid v3 Mail Send API with native `fetch` and verifies
Signed Event Webhook signatures using Node's built-in `node:crypto` ECDSA
verification, so bounces, spam reports and unsubscribes feed back into
notifkit's suppression list automatically.

```bash
npm install @notifkit/provider-sendgrid
```

```ts
import { NotifkitServer } from "notifkit";
import { SendGridTransport } from "@notifkit/provider-sendgrid";

const server = new NotifkitServer({
  services: ["all"],
  providers: [
    new SendGridTransport({
      apiKey: process.env.SENDGRID_API_KEY!,
      from: "notifications@example.com",
      webhookPublicKey: process.env.SENDGRID_WEBHOOK_PUBLIC_KEY,
    }),
  ],
});
```

## Options

- `apiKey` (required): SendGrid API key with Mail Send permission.
- `from` (required): default sender address (`"notifications@example.com"` or `"App <notifications@example.com>"`). A template may override `from` and `replyTo` per message.
- `webhookPublicKey` (optional): ECDSA public key from SendGrid's Event Webhook Signed Event Verification settings (either full PEM or raw base64 SPKI string). Required to accept incoming webhooks at `/webhooks/sendgrid`.
- `baseUrl` (optional): API base URL, defaults to `"https://api.sendgrid.com"` (set `"https://api.eu.sendgrid.com"` for EU data residency).
- `limits` (optional): provider rate limit `{ limit, windowSeconds }`, defaults to `{ limit: 1000, windowSeconds: 10 }`.
- `logger` (optional): notifkit-compatible logger.

## Destination format

`task.destination` must be a single recipient email address (for example `"user@example.com"`).

Requires `notifkit` as a peer dependency. Documentation: [notifkit.dev/docs](https://notifkit.dev/docs/). MIT licensed.
