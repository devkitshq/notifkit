import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createHmac, randomUUID } from "node:crypto";
import { useInfra, waitFor, settle } from "./support/infra.js";
import { RecordingTransport, apiClient, startNotifkit, type Api } from "./support/pipeline.js";
import { transportRegistry } from "@/transport/index.js";
import { InAppTransport } from "@/transport/in-app.js";

describe("in-app inbox", () => {
  const infra = useInfra();
  let app: Awaited<ReturnType<typeof startNotifkit>>;
  const email = new RecordingTransport("email", {
    behaviour: (task) =>
      task.destination?.startsWith("bounce")
        ? { success: false, error: "mailbox unavailable", retryable: false }
        : { success: true, providerMessageId: task.taskId },
  });

  beforeAll(async () => {
    app = await startNotifkit(infra, {
      providers: [email],
      env: { RATE_LIMIT_PER_HOUR: "100000" },
    });
  }, 120_000);

  afterAll(async () => {
    await app?.stop();
  }, 60_000);

  async function project() {
    const p = await app.project();
    const res = await p.api("PUT", "/v1/templates", {
      templates: [
        {
          id: "welcome",
          channel: "in-app",
          topic: "news",
          content: { title: "Hi {{name}}", body: "Welcome, {{name}}", url: "/start" },
        },
      ],
    });
    expect(res.status).toBe(200);
    return p;
  }

  async function addUser(api: Api, body: Record<string, unknown>) {
    expect((await api("POST", "/v1/users", body)).status).toBe(201);
  }

  async function send(api: Api, user: string, name: string, extra: Record<string, unknown> = {}) {
    const res = await api("POST", "/v1/notify", {
      user,
      template: "welcome",
      data: { name },
      channels: ["in-app"],
      ...extra,
    });
    expect(res.status).toBe(202);
  }

  async function inbox(api: Api, user: string, query = "") {
    return (await api("GET", `/v1/users/${user}/messages${query}`)).body;
  }

  async function inboxOf(api: Api, user: string, count: number) {
    let body: any;
    await waitFor(`${count} inbox messages`, async () => {
      body = await inbox(api, user);
      return body.messages?.length >= count;
    });
    return body;
  }

  it("stores the rendered message for a user with no in-app contact", async () => {
    const { api } = await project();
    await addUser(api, { id: "u1" });
    await send(api, "u1", "Ada");

    const { messages, unreadCount, nextCursor } = await inboxOf(api, "u1", 1);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      templateId: "welcome",
      content: { title: "Hi Ada", body: "Welcome, Ada", url: "/start" },
      readAt: null,
    });
    expect(messages[0].createdAt).toEqual(expect.any(String));
    expect({ unreadCount, nextCursor }).toEqual({ unreadCount: 1, nextCursor: null });
  });

  it("pages newest first without repeating or skipping", async () => {
    const { api } = await project();
    await addUser(api, { id: "u1" });
    for (const [i, name] of ["a", "b", "c"].entries()) {
      await send(api, "u1", name);
      await inboxOf(api, "u1", i + 1);
    }

    const first = await inbox(api, "u1", "?limit=2");
    const second = await inbox(api, "u1", `?limit=2&cursor=${first.nextCursor}`);
    const titles = [...first.messages, ...second.messages].map((m: any) => m.content.title);
    expect(titles).toEqual(["Hi c", "Hi b", "Hi a"]);
    expect(second.nextCursor).toBeNull();
  });

  it("marks one message read, then the rest", async () => {
    const { api } = await project();
    await addUser(api, { id: "u1" });
    for (const name of ["a", "b", "c"]) await send(api, "u1", name);
    const { messages } = await inboxOf(api, "u1", 3);

    const path = `/v1/users/u1/messages/${messages[0].id}/read`;
    const read = await api("POST", path);
    expect(read.status).toBe(200);
    // Reading it again keeps the first time.
    expect((await api("POST", path)).body).toEqual(read.body);

    const unread = await inbox(api, "u1", "?read=false");
    expect(unread.unreadCount).toBe(2);
    expect(unread.messages.map((m: any) => m.id)).not.toContain(messages[0].id);

    expect((await api("POST", "/v1/users/u1/messages/read")).body).toEqual({ updated: 2 });
    const after = await inbox(api, "u1");
    expect(after.unreadCount).toBe(0);
    expect(after.messages.find((m: any) => m.id === messages[0].id).readAt).toBe(read.body.readAt);
  });

  it("marks a read message unread again", async () => {
    const { api } = await project();
    await addUser(api, { id: "u1" });
    await send(api, "u1", "Ada");
    const { messages } = await inboxOf(api, "u1", 1);
    await api("POST", `/v1/users/u1/messages/${messages[0].id}/read`);

    const res = await api("POST", `/v1/users/u1/messages/${messages[0].id}/unread`);
    expect([res.status, res.body]).toEqual([200, { id: messages[0].id, readAt: null }]);
    expect((await inbox(api, "u1")).unreadCount).toBe(1);
    const missing = await api("POST", `/v1/users/u1/messages/${randomUUID()}/unread`);
    expect([missing.status, missing.body.error]).toEqual([404, "message_not_found"]);
  });

  describe("filters", () => {
    async function seeded() {
      const { id, api } = await project();
      await addUser(api, { id: "u1" });
      const transport = new InAppTransport(infra.db);
      for (const [templateId, content] of [
        ["welcome", { title: "old", tags: ["news"] }],
        ["welcome", { title: "read", tags: ["billing", "news"] }],
        ["invoice", { title: "invoice", tags: ["billing"] }],
      ] as const) {
        await transport.send({
          projectId: id,
          recipientId: "u1",
          taskId: randomUUID(),
          templateId,
          renderedContent: { content },
        } as any);
      }
      await infra.sql`UPDATE in_app_messages SET created_at = '2026-01-01T00:00:00Z'
        WHERE content->>'title' = 'old' AND user_id IN (SELECT id FROM users WHERE project_id = ${id})`;
      const { messages } = await inbox(api, "u1");
      const idOf = (title: string) => messages.find((m: any) => m.content.title === title).id;
      await api("POST", `/v1/users/u1/messages/${idOf("read")}/read`);
      const titles = async (query: string) =>
        (await inbox(api, "u1", query)).messages.map((m: any) => m.content.title);
      return { api, idOf, titles };
    }

    it("narrows the list by read state, template, time, content and id", async () => {
      const { idOf, titles } = await seeded();
      const billing = encodeURIComponent(JSON.stringify({ tags: ["billing"] }));
      expect(await titles("?read=false")).toEqual(["invoice", "old"]);
      expect(await titles("?read=true")).toEqual(["read"]);
      expect(await titles("?templateId=invoice")).toEqual(["invoice"]);
      expect(await titles("?since=2026-01-02T00:00:00Z")).toEqual(["invoice", "read"]);
      expect(await titles("?until=2026-01-02T00:00:00Z")).toEqual(["old"]);
      expect(await titles(`?content=${billing}`)).toEqual(["invoice", "read"]);
      expect(await titles(`?ids=${idOf("invoice")},${idOf("old")}`)).toEqual(["invoice", "old"]);
      expect(await titles(`?read=false&content=${billing}`)).toEqual(["invoice"]);
    });

    it("marks only the matching messages read", async () => {
      const { api, titles } = await seeded();
      const res = await api("POST", "/v1/users/u1/messages/read?templateId=welcome");
      expect(res.body).toEqual({ updated: 1 });
      expect(await titles("?read=false")).toEqual(["invoice"]);
    });

    it("refuses a filter it doesn't know or can't parse", async () => {
      const { api, titles } = await seeded();
      for (const query of [
        "?read=maybe",
        "?unread=true",
        "?content=nope",
        "?content=%5B1%5D",
        "?ids=nope",
        "?since=yesterday",
      ]) {
        const res = await api("GET", `/v1/users/u1/messages${query}`);
        expect([query, res.status, res.body.error]).toEqual([query, 400, "validation_error"]);
      }
      expect((await api("POST", "/v1/users/u1/messages/read?raed=true")).status).toBe(400);
      expect((await api("DELETE", "/v1/users/u1/messages?raed=true")).status).toBe(400);
      expect(await titles("?read=false")).toEqual(["invoice", "old"]);
    });

    it("deletes one message, the matching ones, or all", async () => {
      const { api, idOf, titles } = await seeded();
      const one = `/v1/users/u1/messages/${idOf("old")}`;
      expect((await api("DELETE", one)).status).toBe(204);
      expect((await api("DELETE", one)).body.error).toBe("message_not_found");
      expect((await api("DELETE", "/v1/users/u1/messages/not-a-uuid")).status).toBe(404);
      expect(await titles("")).toEqual(["invoice", "read"]);

      const some = await api("DELETE", `/v1/users/u1/messages?ids=${idOf("read")}`);
      expect(some.body).toEqual({ deleted: 1 });
      expect(await titles("")).toEqual(["invoice"]);

      expect((await api("DELETE", "/v1/users/u1/messages")).body).toEqual({ deleted: 1 });
      expect((await inbox(api, "u1")).messages).toEqual([]);
    });
  });

  it("keeps each user's and project's messages apart", async () => {
    const a = await project();
    const b = await project();
    await addUser(a.api, { id: "u1" });
    await addUser(a.api, { id: "u2" });
    await addUser(b.api, { id: "u1" });
    await send(a.api, "u1", "Ada");
    const { messages } = await inboxOf(a.api, "u1", 1);

    for (const [api, user] of [
      [a.api, "u2"],
      [b.api, "u1"],
    ] as const) {
      expect((await inbox(api, user)).messages).toEqual([]);
      const one = await api("POST", `/v1/users/${user}/messages/${messages[0].id}/read`);
      expect(one.status).toBe(404);
      const all = await api("POST", `/v1/users/${user}/messages/read`);
      expect(all.body).toEqual({ updated: 0 });
      const gone = await api("DELETE", `/v1/users/${user}/messages/${messages[0].id}`);
      expect(gone.status).toBe(404);
      expect((await api("DELETE", `/v1/users/${user}/messages`)).body).toEqual({ deleted: 0 });
    }
    expect((await inbox(a.api, "u1")).unreadCount).toBe(1);
  });

  it("answers 404 for an unknown user or message", async () => {
    const { api } = await project();
    await addUser(api, { id: "u1" });
    for (const [method, path, error] of [
      ["GET", "/v1/users/nobody/messages", "user_not_found"],
      ["POST", "/v1/users/nobody/messages/read", "user_not_found"],
      ["POST", `/v1/users/u1/messages/${randomUUID()}/read`, "message_not_found"],
      ["POST", "/v1/users/u1/messages/not-a-uuid/read", "message_not_found"],
    ] as const) {
      const res = await api(method, path);
      expect([res.status, res.body.error]).toEqual([404, error]);
    }
  });

  it("lets a read-only key list but not mark read", async () => {
    const { id, api } = await project();
    await addUser(api, { id: "u1" });
    const key = await app.admin("POST", `/v1/projects/${id}/keys`, { role: "read_only" });
    const readOnly = apiClient(app.baseUrl, key.body.apiKey);
    expect((await readOnly("GET", "/v1/users/u1/messages")).status).toBe(200);
    expect((await readOnly("POST", "/v1/users/u1/messages/read")).status).toBe(403);
    expect((await readOnly("DELETE", "/v1/users/u1/messages")).status).toBe(403);
  });

  it("is reached by fallback when an earlier channel fails", async () => {
    const { api } = await project();
    await addUser(api, { id: "u1", email: "bounce@example.com" });
    await send(api, "u1", "Ada", { channels: ["email", "in-app"], fallback: true });
    expect((await inboxOf(api, "u1", 1)).messages[0].content.title).toBe("Hi Ada");
  });

  it("honours channel and topic opt-outs", async () => {
    const { api } = await project();
    await addUser(api, { id: "channel", preferences: { channels: { "in-app": false } } });
    await addUser(api, { id: "topic", preferences: { topics: { news: false } } });
    await addUser(api, { id: "control" });
    for (const user of ["channel", "topic", "control"]) await send(api, user, "Ada");

    await inboxOf(api, "control", 1);
    for (const user of ["channel", "topic"]) {
      expect((await inbox(api, user)).messages).toEqual([]);
    }
  });

  it("puts one message in the inbox however many in-app contacts the user has", async () => {
    const { api } = await project();
    await addUser(api, {
      id: "u1",
      contacts: [
        { channel: "in-app", target: "device-1" },
        { channel: "in-app", target: "device-2" },
      ],
    });
    await send(api, "u1", "Ada");
    await inboxOf(api, "u1", 1);
    await settle(1_000);
    expect((await inbox(api, "u1")).messages).toHaveLength(1);
  });

  it("deletes messages with their user", async () => {
    const { api } = await project();
    await addUser(api, { id: "u1" });
    await send(api, "u1", "Ada");
    const { messages } = await inboxOf(api, "u1", 1);
    expect((await api("DELETE", "/v1/users/u1")).status).toBe(204);
    const rows = await infra.sql`SELECT 1 FROM in_app_messages WHERE id = ${messages[0].id}`;
    expect(rows).toHaveLength(0);
  });

  it("stores a replayed task once", async () => {
    const { id, api } = await project();
    await addUser(api, { id: "u1" });
    const transport = new InAppTransport(infra.db);
    const task = {
      projectId: id,
      recipientId: "u1",
      taskId: randomUUID(),
      templateId: "welcome",
      renderedContent: { content: { title: "Hi" } },
    } as any;

    expect(await transport.send(task)).toMatchObject({ success: true });
    expect(await transport.send(task)).toMatchObject({ success: true });
    const rows = await infra.sql`SELECT 1 FROM in_app_messages WHERE task_id = ${task.taskId}`;
    expect(rows).toHaveLength(1);
  });

  it("fails without retrying when the user is gone", async () => {
    const { id } = await project();
    const result = await new InAppTransport(infra.db).send({
      projectId: id,
      recipientId: "nobody",
      taskId: randomUUID(),
      templateId: "welcome",
      renderedContent: { content: { title: "Hi" } },
    } as any);
    expect(result).toMatchObject({ success: false, error: "user not found", retryable: false });
  });

  it("gives up on content Postgres can't store, without retrying", async () => {
    const { id, api } = await project();
    await addUser(api, { id: "u1" });
    const result = await new InAppTransport(infra.db).send({
      projectId: id,
      recipientId: "u1",
      taskId: randomUUID(),
      templateId: "welcome",
      renderedContent: { content: { title: "a\u0000b" } },
    } as any);
    expect(result).toMatchObject({ success: false, retryable: false });
  });

  it("delivers a scheduled message when its time comes", async () => {
    const { api } = await project();
    await addUser(api, { id: "u1" });
    await send(api, "u1", "Ada", { sendAt: new Date(Date.now() + 2_000).toISOString() });
    let body: any;
    await waitFor(
      "scheduled inbox message",
      async () => (body = await inbox(api, "u1")).messages?.length === 1,
      20_000,
    );
    expect(body.messages[0].content.title).toBe("Hi Ada");
  }, 30_000);

  it("treats a junk cursor as the first page", async () => {
    const { api } = await project();
    await addUser(api, { id: "u1" });
    const cursor = (ts: string, id: string) =>
      Buffer.from(JSON.stringify([ts, id])).toString("base64url");
    for (const junk of [
      cursor("2026-01-01 00:00:00+00", "-".repeat(36)),
      cursor("2026-02-31 00:00:00+00", randomUUID()),
      cursor("1", randomUUID()),
    ]) {
      const res = await api("GET", `/v1/users/u1/messages?cursor=${junk}`);
      expect([res.status, res.body.messages]).toEqual([200, []]);
    }
  });

  it("shows inbox sends in the user's delivery logs", async () => {
    const { api } = await project();
    await addUser(api, { id: "u1" });
    await send(api, "u1", "Ada");
    await waitFor("in-app log", async () => {
      const { logs } = (await api("GET", "/v1/users/u1/details")).body;
      return logs?.some((l: any) => l.channel === "in-app" && l.status === "delivered");
    });
  });

  it("logs a message's first read as one opened event for its campaign", async () => {
    const { id, api } = await project();
    await addUser(api, { id: "u1" });
    await send(api, "u1", "Ada", { campaign: "spring" });
    await send(api, "u1", "Bob", { campaign: "spring" });
    const { messages } = await inboxOf(api, "u1", 2);
    const opened = () =>
      infra.sql`SELECT task_id, channel, attempt, status, template_id, campaign_id FROM message_logs WHERE project_id = ${id} AND kind = 'opened' ORDER BY task_id`;
    await waitFor("delivered logs", async () => {
      const [row] =
        await infra.sql`SELECT count(*)::int AS n FROM message_logs WHERE project_id = ${id} AND status = 'delivered'`;
      return row?.n === 2;
    });

    const one = `/v1/users/u1/messages/${messages[0].id}`;
    await api("POST", `${one}/read`);
    await api("POST", `${one}/read`);
    await api("POST", `${one}/unread`);
    await api("POST", `${one}/read`);
    expect(await opened()).toEqual([
      {
        task_id: messages[0].taskId,
        channel: "in-app",
        attempt: 0,
        status: "opened",
        template_id: "welcome",
        campaign_id: "spring",
      },
    ]);

    await api("POST", "/v1/users/u1/messages/read");
    expect((await opened()).map((r: any) => r.task_id).sort()).toEqual(
      messages.map((m: any) => m.taskId).sort(),
    );
    const stats = await api("GET", "/v1/campaigns/spring/stats");
    expect(stats.body).toMatchObject({
      totals: { delivered: 2, opened: 2, openRate: 100 },
      engagementTracked: true,
      warnings: [],
    });
  });

  describe("from the browser", () => {
    const hash = (secret: string, user: string) =>
      createHmac("sha256", secret).update(user).digest("hex");

    it("reads and marks the inbox by user id when the project has no secret", async () => {
      const { id, api } = await project();
      await addUser(api, { id: "u1" });
      await send(api, "u1", "Ada");
      const { messages } = await inboxOf(api, "u1", 1);
      const browser = apiClient(app.baseUrl, undefined, { "x-project-id": id });

      const list = await browser("GET", "/v1/inbox/u1/messages");
      expect([list.status, list.body.messages[0]?.id]).toEqual([200, messages[0].id]);
      expect((await browser("POST", `/v1/inbox/u1/messages/${messages[0].id}/read`)).status).toBe(
        200,
      );
      expect((await browser("POST", "/v1/inbox/u1/messages/read")).body).toEqual({ updated: 0 });
      expect((await browser("DELETE", `/v1/inbox/u1/messages/${messages[0].id}`)).status).toBe(204);
      expect((await browser("DELETE", "/v1/inbox/u1/messages")).body).toEqual({ deleted: 0 });
    });

    it("requires the user's hash once the project has a secret", async () => {
      const { id, api } = await project();
      const secret = "s".repeat(32);
      expect((await app.admin("PATCH", `/v1/projects/${id}`, { inboxSecret: secret })).status).toBe(
        200,
      );
      await addUser(api, { id: "u1" });
      await send(api, "u1", "Ada");
      await inboxOf(api, "u1", 1);
      const browser = apiClient(app.baseUrl, undefined, { "x-project-id": id });
      const as = (h: string) => ({ "x-user-hash": h });

      for (const headers of [{}, as(hash(secret, "u2")), as("not-a-hash")]) {
        const res = await browser("GET", "/v1/inbox/u1/messages", undefined, headers);
        expect(res.status).toBe(401);
      }
      const ok = await browser("GET", "/v1/inbox/u1/messages", undefined, as(hash(secret, "u1")));
      expect([ok.status, ok.body.messages.length]).toEqual([200, 1]);
      const read = await browser(
        "POST",
        "/v1/inbox/u1/messages/read",
        undefined,
        as(hash(secret, "u1")),
      );
      expect(read.body).toEqual({ updated: 1 });
    });

    it("rejects a missing or unknown project", async () => {
      const { api } = await project();
      await addUser(api, { id: "u1" });
      const cases: Record<string, string>[] = [
        {},
        { "x-project-id": randomUUID() },
        { "x-project-id": "nope" },
      ];
      for (const headers of cases) {
        const res = await apiClient(
          app.baseUrl,
          undefined,
          headers,
        )("GET", "/v1/inbox/u1/messages");
        expect(res.status).toBe(401);
      }
    });

    it("never hands the secret back and refuses a short one", async () => {
      const { id } = await project();
      const short = await app.admin("PATCH", `/v1/projects/${id}`, { inboxSecret: "short" });
      expect(short.status).toBe(400);
      await app.admin("PATCH", `/v1/projects/${id}`, { inboxSecret: "s".repeat(32) });
      expect(JSON.stringify((await app.admin("GET", "/v1/projects")).body)).not.toContain("sss");
    });
  });

  // Last: the registry is process-wide and has no way to unregister.
  it("leaves in-app sends to a registered provider", async () => {
    const custom = new RecordingTransport("in-app");
    transportRegistry.register(custom);
    const { id, api } = await project();
    await addUser(api, { id: "u1", contacts: [{ channel: "in-app", target: "device-1" }] });
    await send(api, "u1", "Ada");
    await waitFor("custom in-app send", async () => custom.for(id).length === 1);
    expect(custom.for(id)[0]!.destination).toBe("device-1");
    expect((await inbox(api, "u1")).messages).toEqual([]);
  });
});
