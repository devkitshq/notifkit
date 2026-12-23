import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Db } from "@/db/index.js";
import { projectConnections as connections } from "@/db/schema.js";
import type { Redis } from "ioredis";
import { PUBSUB_CHANNELS, type NotificationChannel } from "@/contracts/index.js";
import type { Transport } from "@/transport/index.js";
import { LRUCache } from "@/shared/index.js";

function key(secret: string) {
  return createHash("sha256").update(secret).digest();
}

export function encryptCredentials(
  secret: string,
  projectId: string,
  credentials: Record<string, string>,
) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(secret), iv);
  cipher.setAAD(Buffer.from(projectId.toLowerCase()));
  const data = Buffer.concat([cipher.update(JSON.stringify(credentials)), cipher.final()]);
  return "v1:" + Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64");
}

export function decryptCredentials(
  secret: string,
  projectId: string,
  ciphertext: string,
): Record<string, string> {
  if (!ciphertext.startsWith("v1:")) throw new Error("Unknown connection key version");
  const data = Buffer.from(ciphertext.slice(3), "base64");
  const cipher = createDecipheriv("aes-256-gcm", key(secret), data.subarray(0, 12));
  cipher.setAAD(Buffer.from(projectId.toLowerCase()));
  cipher.setAuthTag(data.subarray(12, 28));
  return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString());
}

export function connectionKey(projectId: string, provider: NotificationChannel, id: string) {
  return [projectId, provider, id].join(":").toLowerCase();
}

export function ownedConnection(projectId: string, id: string) {
  return and(eq(connections.projectId, projectId), eq(connections.id, id));
}

export async function markConnectionBroken(
  db: Db,
  redis: Redis,
  projectId: string,
  provider: NotificationChannel,
  id: string,
  ciphertext: string,
) {
  const [updated] = await db
    .update(connections)
    .set({ broken: true })
    .where(and(ownedConnection(projectId, id), eq(connections.credentials, ciphertext)))
    .returning({ id: connections.id });
  if (updated)
    await redis.publish(
      PUBSUB_CHANNELS.CONNECTION_INVALIDATED,
      connectionKey(projectId, provider, id),
    );
  return !!updated;
}

interface Installed {
  transport: Transport;
  markBroken(): Promise<{ replaced: boolean }>;
}

export class ConnectionCache {
  private readonly cache = new LRUCache<string, Promise<Installed | undefined>>(2000, 30_000);

  constructor(
    private db: Db,
    private redis: Redis,
    private secret: string,
  ) {}

  invalidate(key: string) {
    this.cache.delete(key);
  }

  async resolve(
    projectId: string,
    provider: NotificationChannel,
    id: string,
    hook: NonNullable<Transport["connection"]>,
  ) {
    const cacheKey = connectionKey(projectId, provider, id);
    for (let attempt = 0; attempt < 2; attempt++) {
      let pending = this.cache.get(cacheKey);
      if (!pending) {
        pending = this.load(projectId, provider, id, hook, cacheKey);
        this.cache.set(cacheKey, pending);
      }
      try {
        const installed = await pending;
        if (this.cache.get(cacheKey) === pending) return installed;
      } catch (err) {
        if (this.cache.get(cacheKey) === pending) this.cache.delete(cacheKey);
        throw err;
      }
    }
    throw new Error("Connection changed during both lookups");
  }

  private async load(
    projectId: string,
    provider: NotificationChannel,
    id: string,
    hook: NonNullable<Transport["connection"]>,
    cacheKey: string,
  ) {
    const [row] = await this.db
      .select({ ciphertext: connections.credentials })
      .from(connections)
      .where(
        and(
          ownedConnection(projectId, id),
          eq(connections.provider, provider),
          eq(connections.broken, false),
        ),
      );
    if (!row) return;
    return {
      transport: hook.build(decryptCredentials(this.secret, projectId, row.ciphertext)),
      markBroken: async () => {
        const updated = await markConnectionBroken(
          this.db,
          this.redis,
          projectId,
          provider,
          id,
          row.ciphertext,
        );
        this.invalidate(cacheKey);
        if (!updated) {
          const replacement = await this.resolve(projectId, provider, id, hook);
          return { replaced: !!replacement };
        }
        return { replaced: false };
      },
    };
  }
}
