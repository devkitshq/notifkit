import { describe, it, expect, vi } from "vitest";
import { maybePrune, pruneDeliveryLogs, pruneInbox } from "@/services/scheduler/retention.js";
import { createMockDb } from "./helpers/mock-db.js";

const rows = (n: number) => Array.from({ length: n }, () => ({}));
const logger = { info: vi.fn(), error: vi.fn() } as any;

describe("pruneDeliveryLogs", () => {
  it("deletes in batches until a batch comes back short, for both tables", async () => {
    const mock = createMockDb();
    mock.queueSelect(rows(5000)); // message_logs, full batch: go again
    mock.queueSelect(rows(3)); // message_logs, done
    mock.queueSelect(rows(0)); // delivery_outbox, nothing old

    expect(await pruneDeliveryLogs(mock.db, 30)).toBe(5003);
    expect(mock.db.execute).toHaveBeenCalledTimes(3);
  });
});

describe("pruneInbox", () => {
  it("deletes old in-app messages in batches", async () => {
    const mock = createMockDb();
    mock.queueSelect(rows(5000));
    mock.queueSelect(rows(7));

    expect(await pruneInbox(mock.db, 90)).toBe(5007);
    expect(mock.db.execute).toHaveBeenCalledTimes(2);
  });
});

describe("maybePrune", () => {
  it("prunes at most once per hour across processes", async () => {
    const mock = createMockDb();
    const set = vi.fn().mockResolvedValueOnce("OK").mockResolvedValue(null);
    const redis = { set } as any;

    await maybePrune(redis, mock.db, logger, { logs: 30 });
    await maybePrune(redis, mock.db, logger, { logs: 30 });

    expect(set).toHaveBeenCalledWith(expect.any(String), "1", "EX", 3600, "NX");
    expect(mock.db.execute).toHaveBeenCalledTimes(2); // one empty batch per table, first call only
  });

  it("prunes only what has a retention set", async () => {
    const mock = createMockDb();
    await maybePrune({ set: async () => "OK" } as any, mock.db, logger, { inbox: 90 });
    expect(mock.db.execute).toHaveBeenCalledTimes(1);
  });

  it("logs a failed prune instead of throwing into the poll loop", async () => {
    const mock = createMockDb();
    mock.db.execute.mockRejectedValueOnce(new Error("db down"));

    await expect(
      maybePrune({ set: async () => "OK" } as any, mock.db, logger, { logs: 30 }),
    ).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalled();
  });
});
