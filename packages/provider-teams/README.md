# @notifkit/provider-teams

Microsoft Teams transport for [notifkit](https://github.com/devkitshq/notifkit).
Posts an Adaptive Card to a Teams channel through a Workflows webhook and
reports deleted workflows back so notifkit can deactivate the contact.

```bash
npm install @notifkit/provider-teams
```

```ts
import { NotifkitServer } from "notifkit";
import { TeamsTransport } from "@notifkit/provider-teams";

const server = new NotifkitServer({
  services: ["all"],
  providers: [new TeamsTransport()],
});
```

## Getting a webhook URL

Office 365 connectors (the old Teams "Incoming Webhook") were retired in May
2026, so their URLs no longer work. Create a Workflows webhook instead:

1. In Teams, open the target channel's **⋯** menu and choose **Workflows**
   (or open the **Workflows** app).
2. Pick the **Send webhook alerts to a channel** template. Choose
   **Anyone** as who can trigger it: notifkit sends no auth token.
3. Select the team and channel, then **Save**.
4. Copy the webhook URL from the workflow's details page. It looks like
   `https://….logic.azure.com/workflows/…` or
   `https://….api.powerplatform.com/powerautomate/automations/direct/workflows/…`.

The URL _is_ the destination, so register it as the contact target directly:

```ts
await notifkit.addContact("usr_123", {
  channel: "teams",
  target: "https://default1234.12.environment.api.powerplatform.com/powerautomate/...",
});
```

Then register a template on the `teams` channel and send:

```ts
await notifkit.syncTemplates({
  templates: [
    {
      id: "order-shipped",
      channel: "teams",
      content: { subject: "Order shipped", text: "Order #{{orderId}} is on its way." },
    },
  ],
});

await notifkit.notify({
  user: "usr_123",
  template: "order-shipped",
  channels: ["teams"],
  data: { orderId: "9481" },
});
```

The subject becomes a bold first line and the text a second one. A template's
content may instead set `card` to a full
[Adaptive Card](https://learn.microsoft.com/en-us/adaptive-cards/authoring-cards/getting-started),
which is sent as is. Only `https:` URLs on Microsoft's Power Automate hosts
are accepted. Requires `notifkit` as a peer dependency.
Documentation: [notifkit.dev/docs](https://notifkit.dev/docs/). MIT licensed.
