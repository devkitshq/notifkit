# In-App Inbox Example

A notification inbox in the browser, backed by notifkit's built-in `in-app` channel.

`server.js` starts two things:

- **notifkit** on `http://localhost:3000` (API, workers, dashboard).
- **Your app** on `http://localhost:4000`: serves `index.html`, signs the user hash and sends notifications with the API key.

The page talks to notifkit's `/v1/inbox/:userId/messages` routes directly. It has no API key, only the project id and an HMAC of the user id, so a user can read their own inbox and nobody else's.

## Run

You need Postgres and Redis. With Docker:

```bash
docker run -d -p 6379:6379 redis:7-alpine
docker run -d -p 5432:5432 -e POSTGRES_USER=platform -e POSTGRES_PASSWORD=platform -e POSTGRES_DB=notifkit postgres:16-alpine
```

Then, from the repository root:

```bash
npm run build
cp .env.example .env    # or set REDIS_URL and DATABASE_URL yourself
node examples/in-app-inbox/server.js
```

Open [http://localhost:4000](http://localhost:4000).

## What it shows

- **Sending**: the buttons call your backend, which runs `notify({ channels: ["in-app"] })` with one of three templates.
- **Listing**: the page polls every 3 seconds and shows the unread count in the header and the tab title.
- **Filters**: all, unread or read, and by template.
- **Actions**: click a title to mark it read, mark a message read or unread, delete it, mark everything shown read, or delete everything shown.
- **Per-user hashes**: switch between `usr_alex` and `usr_sam`. Each user gets their own hash, and a hash only opens its own user's inbox.

## How it's wired

On start, `server.js` creates (or reuses) a project named `in-app-inbox-example`, sets its `inboxSecret`, syncs the templates and creates the two users.

`GET /session` returns what the browser needs:

```js
{ notifkitUrl, projectId, userId, userHash: inboxUserHash(INBOX_SECRET, userId) }
```

The browser sends `x-project-id` and `x-user-hash` with each inbox call. In a real app, `userId` comes from your login session, not a query string, and `INBOX_SECRET` comes from your environment.
