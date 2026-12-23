import type { IncomingMessage, ServerResponse } from "node:http";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { NotificationChannelSchema, PUBSUB_CHANNELS } from "@/contracts/index.js";
import { projectConnections as connections, userContacts, users } from "@/db/schema.js";
import {
  connectionKey,
  decryptCredentials,
  encryptCredentials,
  markConnectionBroken,
  ownedConnection,
} from "@/repositories/connection.js";
import { transportRegistry } from "@/transport/index.js";
import { HttpError, readJsonBody, sendJson, sendNoContent, sendValidationError } from "../http.js";
import type { RouteContext } from "../router.js";
import { type Deps, getQueryParam, invalidateUsers, isUuid } from "./shared.js";

const ConnectSchema = z.object({ code: z.string().min(1), redirectUri: z.string().url() });
const connectionFields = {
  id: connections.id,
  provider: connections.provider,
  teamId: connections.teamId,
  botUserId: connections.botUserId,
  displayName: connections.displayName,
  broken: connections.broken,
};

export function createConnectionsHandlers(deps: Deps) {
  const { db, redis, connectionSecret } = deps;

  function providerFailure(
    err: unknown,
    provider: string,
    projectId: string,
    operation: string,
  ): never {
    const cause = err instanceof Error ? err.cause : err;
    const reason =
      typeof cause === "string" && /^[a-z0-9_]{1,80}$/.test(cause)
        ? cause
        : err instanceof Error
          ? err.name
          : "unknown";
    deps.logger.warn({ projectId, provider, reason }, operation);
    throw new HttpError(502, operation);
  }

  function requireSecret() {
    if (!connectionSecret)
      throw new HttpError(
        503,
        "connections_disabled",
        "Set CONNECTION_SECRET to enable connections",
      );
    return connectionSecret;
  }

  async function connect(
    req: IncomingMessage,
    res: ServerResponse,
    ctx: RouteContext,
  ): Promise<void> {
    const key = requireSecret();
    const projectId = ctx.projectId!;
    const provider = NotificationChannelSchema.safeParse(ctx.params.provider);
    if (!provider.success) throw new HttpError(404, "unsupported_provider");
    const hook = transportRegistry.get(provider.data)?.connection;
    if (!hook) throw new HttpError(404, "unsupported_provider");
    const parsed = ConnectSchema.safeParse(await readJsonBody(req));
    if (!parsed.success) return sendValidationError(res, parsed.error);
    const { credentials, teamId, botUserId, displayName } = await hook
      .connect(parsed.data)
      .catch((err: unknown) =>
        providerFailure(err, provider.data, projectId, "connection_exchange_failed"),
      );
    const values = {
      botUserId,
      displayName,
      credentials: encryptCredentials(key, projectId, credentials),
      broken: false,
    };
    const [row] = await db
      .insert(connections)
      .values({ projectId, provider: provider.data, teamId, ...values })
      .onConflictDoUpdate({
        target: [connections.projectId, connections.provider, connections.teamId],
        set: values,
      })
      .returning(connectionFields);
    await redis.native.publish(
      PUBSUB_CHANNELS.CONNECTION_INVALIDATED,
      connectionKey(projectId, provider.data, row!.id),
    );
    sendJson(res, 200, row);
  }

  async function listConnections(
    _req: IncomingMessage,
    res: ServerResponse,
    ctx: RouteContext,
  ): Promise<void> {
    requireSecret();
    sendJson(res, 200, {
      connections: await db
        .select(connectionFields)
        .from(connections)
        .where(eq(connections.projectId, ctx.projectId!)),
    });
  }

  async function listDestinations(
    _req: IncomingMessage,
    res: ServerResponse,
    ctx: RouteContext,
  ): Promise<void> {
    const key = requireSecret();
    const projectId = ctx.projectId!;
    const id = ctx.params.id!;
    if (!isUuid(id)) throw new HttpError(404, "connection_not_found");
    const [row] = await db.select().from(connections).where(ownedConnection(projectId, id));
    if (!row) throw new HttpError(404, "connection_not_found");
    const hook = transportRegistry.get(row.provider)?.connection;
    if (!hook || row.broken) throw new HttpError(409, "connection_unavailable");
    const credentials = decryptCredentials(key, projectId, row.credentials);
    const page = await hook
      .destinations(credentials, getQueryParam(ctx, "cursor"))
      .catch((err: unknown) =>
        providerFailure(err, row.provider, projectId, "destinations_failed"),
      );
    if ("brokenConnection" in page) {
      await markConnectionBroken(db, redis.native, projectId, row.provider, id, row.credentials);
      providerFailure(page.error, row.provider, projectId, "destinations_failed");
    }
    sendJson(res, 200, page);
  }

  async function deleteConnection(
    _req: IncomingMessage,
    res: ServerResponse,
    ctx: RouteContext,
  ): Promise<void> {
    requireSecret();
    const projectId = ctx.projectId!;
    const id = ctx.params.id!;
    if (!isUuid(id)) throw new HttpError(404, "connection_not_found");
    const { provider, affected } = await db.transaction(async (tx) => {
      const [row] = await tx
        .select({ provider: connections.provider })
        .from(connections)
        .where(ownedConnection(projectId, id))
        .for("update");
      if (!row) throw new HttpError(404, "connection_not_found");
      const affected = await tx
        .selectDistinct({ userId: users.externalId })
        .from(users)
        .innerJoin(userContacts, eq(userContacts.userId, users.id))
        .where(eq(userContacts.connectionId, id));
      await tx
        .update(userContacts)
        .set({ enabled: false, connectionId: null })
        .where(eq(userContacts.connectionId, id));
      await tx.delete(connections).where(ownedConnection(projectId, id));
      return { provider: row.provider, affected };
    });
    await redis.native.publish(
      PUBSUB_CHANNELS.CONNECTION_INVALIDATED,
      connectionKey(projectId, provider, id),
    );
    if (affected.length)
      await invalidateUsers(
        deps,
        projectId,
        affected.map((r) => r.userId),
      );
    sendNoContent(res);
  }

  return { connect, listConnections, listDestinations, deleteConnection };
}
