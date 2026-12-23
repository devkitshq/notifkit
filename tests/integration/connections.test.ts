import { afterAll, beforeAll, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { STREAMS, buildStreamEvent } from "@/contracts/index.js";
import { SlackTransport } from "../../packages/provider-slack/src/index.js";
import { registerTransport } from "@/transport/index.js";
import { useInfra, waitFor } from "./support/infra.js";
import { startFakeInternet, type FakeInternet } from "./support/fake-internet.js";
import { startNotifkit, type Running } from "./support/pipeline.js";

const infra = useInfra();
let app: Running;
let net: FakeInternet;

beforeAll(async () => {
  net = await startFakeInternet();
  registerTransport(
    new SlackTransport({ clientId: "client", clientSecret: "secret", botToken: "global" }),
    10,
  );
  app = await startNotifkit(infra, {
    providers: [new SlackTransport({ botToken: "backup" })],
    env: { CONNECTION_SECRET: "a-long-random-connection-secret-for-tests" },
  });
});

afterAll(async () => {
  await app?.stop();
  await net?.close();
}, 60000);

async function queueSend(projectId: string, connectionId: string) {
  const taskId = randomUUID();
  const event = buildStreamEvent(
    "notification.dispatched",
    {
      projectId,
      taskId,
      enrichedEventId: randomUUID(),
      recipientId: "u",
      channel: "slack",
      priority: "normal",
      destination: "C1",
      connectionId,
      deliveryOptions: {},
      renderedContent: { content: { text: "queued" } },
    },
    "engine",
  );
  await infra.redis.xadd(
    STREAMS.OUTBOUND_NORMAL,
    "*",
    "data",
    JSON.stringify({ ...event, id: randomUUID(), timestamp: new Date().toISOString() }),
  );
  return taskId;
}

it("isolates workspaces through installation, delivery, revocation, reinstall and deletion", async () => {
  const { api, id: projectId } = await app.project();
  const other = await app.project();
  const sends: string[] = [];
  net.on("slack.com", (req) => {
    if (req.path === "/api/oauth.v2.access") {
      const code = new URLSearchParams(req.body).get("code")!;
      return {
        json: {
          ok: true,
          team: { id: code.split("-")[0], name: "Test" },
          bot_user_id: "B1",
          access_token: "token-" + code,
        },
      };
    }
    if (req.path.startsWith("/api/conversations.list")) {
      return {
        json: {
          ok: true,
          channels: [{ id: "C1", name: "news", topic: "hidden" }],
          response_metadata: { next_cursor: "next" },
        },
      };
    }
    sends.push(req.headers.authorization!);
    return {
      json:
        req.headers.authorization === "Bearer token-T1-dead"
          ? { ok: false, error: "token_revoked" }
          : { ok: true, ts: "1" },
    };
  });
  async function connect(code: string) {
    const result = await api("POST", "/v1/connections/slack", {
      code,
      redirectUri: "https://app.example.com/oauth",
    });
    expect(result.status).toBe(200);
    expect(result.body).not.toHaveProperty("credentials");
    return result.body.id;
  }
  const id = await connect("T1");
  const second = await connect("T2");
  expect(second).not.toBe(id);
  const [row] = await infra.sql`select credentials from project_connections where id = ${id}`;
  expect(row!.credentials).toMatch(/^v1:/);
  expect(row!.credentials).not.toContain("token-T1");
  const path = "/v1/connections/" + id;
  expect((await other.api("GET", path + "/destinations")).status).toBe(404);
  expect((await other.api("DELETE", path)).status).toBe(404);
  expect((await api("GET", path + "/destinations?cursor=start")).body).toEqual({
    destinations: [{ id: "C1", name: "news" }],
    nextCursor: "next",
  });
  expect(net.requests.at(-1)!.path).toContain("cursor=start");
  expect(net.requests.at(-1)!.headers.authorization).toBe("Bearer token-T1");
  const contact = { channel: "slack", target: "C1", connectionId: id };
  expect((await other.api("POST", "/v1/users", { id: "u", contacts: [contact] })).status).toBe(400);
  expect(
    (
      await api("POST", "/v1/users", {
        id: "u",
        contacts: [
          contact,
          { channel: "slack", target: "C2", connectionId: second },
          { channel: "slack", target: "C3" },
        ],
      })
    ).status,
  ).toBe(201);
  expect(
    (await api("POST", "/v1/users/u/contacts", { ...contact, channel: "telegram" })).status,
  ).toBe(400);
  expect((await api("POST", "/v1/users/u/contacts", contact)).status).toBe(201);
  expect(
    (
      await api("PUT", "/v1/templates", {
        templates: [{ id: "ping", channel: "slack", content: { text: "hi" } }],
      })
    ).status,
  ).toBe(200);
  async function send() {
    expect(
      (await api("POST", "/v1/notify", { user: "u", channels: ["slack"], template: "ping" }))
        .status,
    ).toBe(202);
  }
  await send();
  await waitFor("three sends", () => sends.length >= 3);
  expect(sends.sort()).toEqual(["Bearer global", "Bearer token-T1", "Bearer token-T2"]);
  const budgets = await infra.redis.keys("*rate-limit:provider:*");
  for (const workspace of [id, second]) {
    expect(budgets.some((key) => key.includes(workspace))).toBe(true);
  }
  expect(await connect("T1-dead")).toBe(id);
  await send();
  const list = async () => (await api("GET", "/v1/connections")).body.connections;
  await waitFor("revocation", async () =>
    (await list()).some((r: { id: string; broken: boolean }) => r.id === id && r.broken),
  );
  expect(JSON.stringify(await list())).not.toContain("token-");
  expect(await connect("T1-new")).toBe(id);
  await send();
  await waitFor("replacement", () => sends.includes("Bearer token-T1-new"));
  expect((await api("DELETE", "/v1/connections/" + id.toUpperCase())).status).toBe(204);
  expect((await api("GET", "/v1/users/u/contacts")).body.contacts).toContainEqual(
    expect.objectContaining({ target: "C1", active: false }),
  );
  await send();
  await waitFor("remaining contacts", () => sends.length >= 11);
  expect(sends.filter((s) => s === "Bearer global")).toHaveLength(4);
  expect(sends.filter((s) => s === "Bearer token-T1-dead")).toHaveLength(1);
  const taskId = await queueSend(projectId, id);
  await waitFor("queued task fails after deletion", async () => {
    const rows =
      await infra.sql`select status from message_logs where task_id=${taskId} and status='failed'`;
    return rows.length > 0;
  });
  expect(sends).toHaveLength(11);
  expect(sends).not.toContain("Bearer backup");
});

it.each(["reinstall", "delete"])(
  "handles %s while a send with the previous token is in flight",
  async (change) => {
    const { api, id: projectId } = await app.project();
    const install = (code: string) =>
      api("POST", "/v1/connections/slack", { code, redirectUri: "https://app.example.com/oauth" });
    const sends: string[] = [];
    let release!: () => void;
    const reply = new Promise<void>((resolve) => {
      release = resolve;
    });
    net.on("slack.com", async (req) => {
      if (req.path === "/api/oauth.v2.access") {
        const token = new URLSearchParams(req.body).get("code");
        return {
          json: {
            ok: true,
            team: { id: "T1", name: "Test" },
            bot_user_id: "B1",
            access_token: token,
          },
        };
      }
      sends.push(req.headers.authorization!);
      await reply;
      return { json: { ok: false, error: "token_revoked" } };
    });
    const connectionId = (await install("old")).body.id;
    const taskId = await queueSend(projectId, connectionId);
    await waitFor("old token reaches Slack", () => sends.length > 0);
    try {
      if (change === "reinstall") expect((await install("new")).body.id).toBe(connectionId);
      else expect((await api("DELETE", "/v1/connections/" + connectionId)).status).toBe(204);
    } finally {
      release();
    }
    if (change === "reinstall") {
      await waitFor("retry on replacement", async () => {
        const [row] =
          await infra.sql`select payload from scheduled_payloads where task_id=${taskId}`;
        return (
          row?.payload.connectionId === connectionId && row?.payload.deliveryAttemptCount === 1
        );
      });
      expect((await api("GET", "/v1/connections")).body.connections[0].broken).toBe(false);
    } else {
      await waitFor(
        "no retry after deletion",
        async () =>
          (
            await infra.sql`select status from message_logs where task_id=${taskId} and status='failed'`
          ).length > 0,
      );
      expect(
        await infra.sql`select task_id from scheduled_payloads where task_id=${taskId}`,
      ).toHaveLength(0);
    }
    expect(sends).toEqual(["Bearer old"]);
  },
);

it("marks a revoked installation broken during channel listing and evicts the cached transport", async () => {
  const { api, id: projectId } = await app.project();
  const sends: string[] = [];
  let error = "missing_scope";
  net.on("slack.com", (req) => {
    if (req.path === "/api/oauth.v2.access")
      return {
        json: {
          ok: true,
          team: { id: "T1", name: "Test" },
          bot_user_id: "B1",
          access_token: "bot",
        },
      };
    if (req.path.startsWith("/api/conversations.list")) return { json: { ok: false, error } };
    sends.push(req.headers.authorization!);
    return { json: { ok: true, ts: "1" } };
  });
  const { body } = await api("POST", "/v1/connections/slack", {
    code: "code",
    redirectUri: "https://app.example.com/oauth",
  });
  const list = () => api("GET", `/v1/connections/${body.id}/destinations`);
  const broken = async () => (await api("GET", "/v1/connections")).body.connections[0].broken;
  await queueSend(projectId, body.id);
  await waitFor("cache populated", () => sends.length === 1);
  expect((await list()).status).toBe(502);
  expect(await broken()).toBe(false);
  error = "token_revoked";
  expect((await list()).status).toBe(502);
  expect(await broken()).toBe(true);
  expect((await list()).status).toBe(409);
  const taskId = await queueSend(projectId, body.id);
  await waitFor(
    "cached token rejected",
    async () =>
      (await infra.sql`select status from message_logs where task_id=${taskId} and status='failed'`)
        .length > 0,
  );
  expect(sends).toEqual(["Bearer bot"]);
});
