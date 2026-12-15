import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { NotifkitServer, NotifkitClient, inboxUserHash } from "../../dist/index.mjs";

process.env.ADMIN_EMAIL ||= "admin@example.com";
process.env.ADMIN_PASSWORD ||= "admin123";
process.env.ADMIN_USERNAME ||= "admin";
process.env.ADMIN_API_KEY ||= "nk_live_admin_secret_key";

const NOTIFKIT_PORT = Number(process.env.PORT || 3000);
const APP_PORT = Number(process.env.APP_PORT || 4000);
const NOTIFKIT_URL = `http://localhost:${NOTIFKIT_PORT}`;
const INBOX_SECRET = process.env.INBOX_SECRET || "example_inbox_secret_change_me_0123456789";
const PROJECT_NAME = "in-app-inbox-example";
const USERS = ["usr_alex", "usr_sam"];

const TEMPLATES = [
  {
    id: "new_comment",
    channel: "in-app",
    content: {
      title: "{{author}} commented on {{doc}}",
      body: "{{text}}",
      url: "/docs/{{doc}}",
      tags: ["social"],
    },
  },
  {
    id: "invoice_ready",
    channel: "in-app",
    content: {
      title: "Invoice {{number}} is ready",
      body: "Your invoice for {{amount}} is available to download.",
      url: "/billing/{{number}}",
      tags: ["billing"],
    },
  },
  {
    id: "deploy_finished",
    channel: "in-app",
    content: {
      title: "Deploy of {{service}} {{status}}",
      body: "Build #{{build}} finished in {{seconds}}s.",
      url: "/deploys/{{build}}",
      tags: ["ops"],
    },
  },
];

const SAMPLES = {
  new_comment: () => ({
    author: pick(["Priya", "Jonas", "Mei", "Diego"]),
    doc: pick(["Q3-roadmap", "pricing-v2", "onboarding"]),
    text: pick(["Looks good, ship it.", "Can we revisit section 2?", "Left a few nits inline."]),
  }),
  invoice_ready: () => ({
    number: `INV-${1000 + Math.floor(Math.random() * 9000)}`,
    amount: `$${(Math.random() * 400 + 20).toFixed(2)}`,
  }),
  deploy_finished: () => ({
    service: pick(["api", "web", "worker"]),
    status: pick(["succeeded", "succeeded", "failed"]),
    build: Math.floor(Math.random() * 900 + 100),
    seconds: Math.floor(Math.random() * 200 + 30),
  }),
};

function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}

async function adminFetch(path, init = {}) {
  const res = await fetch(`${NOTIFKIT_URL}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${process.env.ADMIN_API_KEY}`,
      "Content-Type": "application/json",
    },
  });
  if (!res.ok) throw new Error(`${init.method || "GET"} ${path} -> ${res.status} ${await res.text()}`);
  return res.json();
}

async function bootstrap() {
  const { projects } = await adminFetch("/v1/projects");
  const projectId =
    projects.find((p) => p.name === PROJECT_NAME)?.id ??
    (await adminFetch("/v1/projects", { method: "POST", body: JSON.stringify({ name: PROJECT_NAME }) })).id;

  const client = new NotifkitClient({
    baseUrl: NOTIFKIT_URL,
    apiKey: process.env.ADMIN_API_KEY,
    headers: { "x-project-id": projectId },
  });

  await client.updateProject(projectId, { inboxSecret: INBOX_SECRET });
  await client.syncTemplates(TEMPLATES);
  for (const id of USERS) await client.addUser(id);

  return { projectId, client };
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
  });
}

function startApp({ projectId, client }) {
  const send = (res, status, body) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };

  createServer(async (req, res) => {
    const url = new URL(req.url, `http://localhost:${APP_PORT}`);
    try {
      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(await readFile(new URL("./index.html", import.meta.url)));
        return;
      }

      if (req.method === "GET" && url.pathname === "/session") {
        const user = url.searchParams.get("user");
        if (!USERS.includes(user)) return send(res, 400, { error: "unknown user" });
        return send(res, 200, {
          notifkitUrl: NOTIFKIT_URL,
          projectId,
          userId: user,
          userHash: inboxUserHash(INBOX_SECRET, user),
          users: USERS,
          templates: TEMPLATES.map((t) => t.id),
        });
      }

      if (req.method === "POST" && url.pathname === "/notify") {
        const { user, template } = await readJson(req);
        if (!USERS.includes(user) || !SAMPLES[template]) {
          return send(res, 400, { error: "unknown user or template" });
        }
        const result = await client.notify({
          user,
          template,
          channels: ["in-app"],
          data: SAMPLES[template](),
        });
        return send(res, 202, result);
      }

      send(res, 404, { error: "not_found" });
    } catch (err) {
      console.error(err);
      send(res, 500, { error: err.message });
    }
  }).listen(APP_PORT);
}

async function main() {
  const server = new NotifkitServer({
    services: ["all"],
    port: NOTIFKIT_PORT,
    logLevel: process.env.LOG_LEVEL || "warn",
    redisUrl: process.env.REDIS_URL,
    databaseUrl: process.env.DATABASE_URL,
    autoMigrate: true,
  });

  await server.start();
  const ctx = await bootstrap();
  startApp(ctx);

  console.log(`\nnotifkit API     ${NOTIFKIT_URL}`);
  console.log(`dashboard        ${NOTIFKIT_URL}/admin  (${process.env.ADMIN_EMAIL} / ${process.env.ADMIN_PASSWORD})`);
  console.log(`inbox demo app   http://localhost:${APP_PORT}`);
  console.log(`project id       ${ctx.projectId}\n`);
}

main().catch((err) => {
  console.error("Failed to start:", err);
  process.exit(1);
});
