import { expect, it, vi } from "vitest";
import type { Redis } from "ioredis";
import type { Db } from "@/db/index.js";
import { ConnectionCache, connectionKey, encryptCredentials } from "@/repositories/connection.js";
import { SlackTransport } from "../packages/provider-slack/src/index.js";
import { createConnectionHandlers } from "@/services/api/handlers/connections.js";
import type { Deps } from "@/services/api/handlers/shared.js";
import { transportRegistry } from "@/transport/index.js";
import type { IncomingMessage, ServerResponse } from "node:http";

const projectId = "project";
const id = "3e47efbf-31cb-4571-8df5-bbd3fe2beb99";
const secret = "connection-test-secret";
const credentials = encryptCredentials(secret, projectId, { botToken: "test-token" });

function database(where: ReturnType<typeof vi.fn>) {
  return { select: () => ({ from: () => ({ where }) }) } as unknown as Db;
}

it.each(["reinstall", "delete"])(
  "shares one fresh lookup after %s interrupts a read",
  async (change) => {
    const where = vi
      .fn()
      .mockResolvedValueOnce([{ ciphertext: credentials }])
      .mockResolvedValueOnce(
        change === "delete"
          ? []
          : [{ ciphertext: encryptCredentials(secret, projectId, { botToken: "new" }) }],
      );
    const cache = new ConnectionCache(database(where), {} as Redis, secret);
    const hook = new SlackTransport().connection;
    const build = vi.spyOn(hook, "build");
    const read = () => cache.resolve(projectId, "slack", id, hook);
    const pending = [read(), read()];
    cache.invalidate(connectionKey(projectId, "slack", id));
    const [first, second] = await Promise.all(pending);
    expect(first).toBe(second);
    expect(where).toHaveBeenCalledTimes(2);
    if (change === "delete") expect(first).toBeUndefined();
    else {
      expect(build).toHaveBeenLastCalledWith({ botToken: "new" });
      expect(first?.transport).toBe(build.mock.results.at(-1)?.value);
    }
  },
);

it.each(["connect", "listDestinations"] as const)(
  "logs only the Slack error code on %s failure",
  async (operation) => {
    const warn = vi.fn();
    const deps = {
      logger: { warn },
      db: database(vi.fn().mockResolvedValue([{ provider: "slack", credentials }])),
    } as unknown as Deps;
    const transport = new SlackTransport({ clientId: "client", clientSecret: "secret" });
    const reason = operation === "connect" ? "bad_redirect_uri" : "missing_scope";
    const registry = vi.spyOn(transportRegistry, "get").mockReturnValue(transport);
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ ok: false, error: reason, access_token: "test-token" }));
    try {
      const req = {
        on(event: string, cb: (chunk?: Buffer) => void) {
          if (event === "data")
            cb(
              Buffer.from(
                JSON.stringify({ code: "private-code", redirectUri: "https://example.org/oauth" }),
              ),
            );
          if (event === "end") cb();
        },
      } as IncomingMessage;
      const handler = createConnectionHandlers(deps, secret)[operation];
      await expect(
        handler(req, {} as ServerResponse, {
          projectId,
          params: { provider: "slack", id },
          query: new URLSearchParams(),
        }),
      ).rejects.toMatchObject({
        status: 502,
        code: operation === "connect" ? "connection_exchange_failed" : "destinations_failed",
      });
      expect(warn).toHaveBeenCalledWith(
        { provider: "slack", projectId, reason },
        expect.any(String),
      );
    } finally {
      fetch.mockRestore();
      registry.mockRestore();
    }
  },
);
