import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  HEARTBEAT_INDEX_KEY,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_KEY_PREFIX,
  HEARTBEAT_TTL_SECONDS,
  startHeartbeat,
  type HeartbeatOptions,
} from "../../../src/observability/heartbeat.js";

// ---------------------------------------------------------------------------
// Fake Redis: `multi()` records the chained commands of each transaction and
// `exec()` resolves, rejects or waits as the test says.
// ---------------------------------------------------------------------------

type Command = [name: string, ...args: unknown[]];

interface Transaction {
  commands: Command[];
  exec: ReturnType<typeof vi.fn>;
}

interface FakeRedis {
  transactions: Transaction[];
  /** Behaviour of the next `exec()` calls; default resolves. */
  execImpl: () => Promise<unknown>;
  multi: () => unknown;
}

function makeFakeRedis(): FakeRedis {
  const fake: FakeRedis = {
    transactions: [],
    execImpl: async () => [],
    multi() {
      const tx: Transaction = { commands: [], exec: vi.fn(() => fake.execImpl()) };
      fake.transactions.push(tx);
      const chain: Record<string, unknown> = {};
      for (const name of ["set", "zadd", "zremrangebyscore", "del", "zrem"]) {
        chain[name] = (...args: unknown[]) => {
          tx.commands.push([name, ...args]);
          return chain;
        };
      }
      chain.exec = tx.exec;
      return chain;
    },
  };
  return fake;
}

function makeLogger() {
  return { info: vi.fn(), warn: vi.fn() };
}

const ID = "6f0c1d0e-6f0a-4a3e-9d55-2f1f0f6f7a11";
const KEY = `${HEARTBEAT_KEY_PREFIX}${ID}`;
const T0 = new Date("2026-12-09T14:00:00.000Z");

function options(redis: FakeRedis, logger = makeLogger()): HeartbeatOptions {
  return {
    redis: redis as unknown as HeartbeatOptions["redis"],
    version: "0.1.0",
    contractVersion: "1.2.0",
    logger,
    instanceId: ID,
  };
}

/** Value written by the SET of a beat transaction. */
function beatValue(tx: Transaction): Record<string, unknown> {
  const set = tx.commands.find(([name]) => name === "set");
  expect(set).toBeDefined();
  return JSON.parse(set![2] as string) as Record<string, unknown>;
}

/** Let pending promise callbacks run (the fake `exec()` settles in microtasks). */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

describe("startHeartbeat", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("writes at once: SET with EX 45 and the five fields, then ZADD of the index", async () => {
    const redis = makeFakeRedis();
    const hb = startHeartbeat(options(redis));
    await flush();

    expect(redis.transactions).toHaveLength(1);
    const tx = redis.transactions[0]!;
    const set = tx.commands[0]!;
    expect(set[0]).toBe("set");
    expect(set[1]).toBe(KEY);
    expect(set.slice(3)).toEqual(["EX", 45]);
    expect(HEARTBEAT_TTL_SECONDS).toBe(45);

    const value = beatValue(tx);
    expect(Object.keys(value).sort()).toEqual(
      ["beat_at", "contract_version", "instance_id", "started_at", "version"].sort(),
    );
    expect(value).toEqual({
      instance_id: ID,
      version: "0.1.0",
      contract_version: "1.2.0",
      started_at: T0.toISOString(),
      beat_at: T0.toISOString(),
    });

    expect(tx.commands[1]).toEqual(["zadd", HEARTBEAT_INDEX_KEY, T0.getTime(), ID]);
    expect(HEARTBEAT_INDEX_KEY).toBe("harness:heartbeat:index");
    expect(tx.exec).toHaveBeenCalledTimes(1);

    await hb.stop();
  });

  it("writes again every 15 seconds; started_at stays, beat_at advances", async () => {
    const redis = makeFakeRedis();
    const hb = startHeartbeat(options(redis));
    await flush();

    expect(HEARTBEAT_INTERVAL_MS).toBe(15_000);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(redis.transactions).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(redis.transactions).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(redis.transactions).toHaveLength(3);

    const second = beatValue(redis.transactions[1]!);
    const third = beatValue(redis.transactions[2]!);
    expect(second.started_at).toBe(T0.toISOString());
    expect(third.started_at).toBe(T0.toISOString());
    expect(second.beat_at).toBe(new Date(T0.getTime() + 15_000).toISOString());
    expect(third.beat_at).toBe(new Date(T0.getTime() + 30_000).toISOString());
    expect(redis.transactions[2]!.commands[1]).toEqual([
      "zadd",
      HEARTBEAT_INDEX_KEY,
      T0.getTime() + 30_000,
      ID,
    ]);

    await hb.stop();
  });

  it("each beat prunes index entries older than one hour", async () => {
    const redis = makeFakeRedis();
    const hb = startHeartbeat(options(redis));
    await flush();
    await vi.advanceTimersByTimeAsync(15_000);

    expect(redis.transactions[0]!.commands[2]).toEqual([
      "zremrangebyscore",
      HEARTBEAT_INDEX_KEY,
      "-inf",
      T0.getTime() - 3_600_000,
    ]);
    expect(redis.transactions[1]!.commands[2]).toEqual([
      "zremrangebyscore",
      HEARTBEAT_INDEX_KEY,
      "-inf",
      T0.getTime() + 15_000 - 3_600_000,
    ]);

    await hb.stop();
  });

  it("stop() clears the timer, waits for a write in flight, then sends DEL and ZREM", async () => {
    const redis = makeFakeRedis();
    let release!: () => void;
    redis.execImpl = () =>
      new Promise((resolve) => {
        release = () => resolve([]);
      });
    const hb = startHeartbeat(options(redis));

    let stopped = false;
    const stopping = hb.stop().then(() => {
      stopped = true;
    });
    await flush();
    // The first beat is still in flight: no removal yet.
    expect(stopped).toBe(false);
    expect(redis.transactions).toHaveLength(1);

    redis.execImpl = async () => [];
    release();
    await stopping;

    expect(redis.transactions).toHaveLength(2);
    expect(redis.transactions[1]!.commands).toEqual([
      ["del", KEY],
      ["zrem", HEARTBEAT_INDEX_KEY, ID],
    ]);
    expect(redis.transactions[1]!.exec).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS * 4);
    expect(redis.transactions).toHaveLength(2);
  });

  it("a failing write logs one warn, none while it keeps failing, one info when it recovers; nothing throws", async () => {
    const redis = makeFakeRedis();
    const logger = makeLogger();
    redis.execImpl = () => Promise.reject(new Error("connection refused"));

    const hb = startHeartbeat(options(redis, logger));
    await flush();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ instance_id: ID, err: expect.any(Error) }),
      expect.any(String),
    );

    await vi.advanceTimersByTimeAsync(15_000);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(redis.transactions).toHaveLength(3);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.info).not.toHaveBeenCalled();

    redis.execImpl = async () => [];
    await vi.advanceTimersByTimeAsync(15_000);
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ instance_id: ID }),
      expect.any(String),
    );

    await vi.advanceTimersByTimeAsync(15_000);
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledTimes(1);

    await hb.stop();
  });

  it("stop() with Redis down resolves without throwing", async () => {
    const redis = makeFakeRedis();
    redis.execImpl = () => Promise.reject(new Error("connection refused"));
    const hb = startHeartbeat(options(redis));

    await expect(hb.stop()).resolves.toBeUndefined();
    expect(redis.transactions.at(-1)!.commands).toEqual([
      ["del", KEY],
      ["zrem", HEARTBEAT_INDEX_KEY, ID],
    ]);
  });

  it("without instanceId the id is a fresh UUID on each call", async () => {
    const redis = makeFakeRedis();
    const { instanceId: _omit, ...rest } = options(redis);
    const a = startHeartbeat(rest);
    const b = startHeartbeat(rest);

    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    expect(a.instanceId).toMatch(uuid);
    expect(b.instanceId).toMatch(uuid);
    expect(a.instanceId).not.toBe(b.instanceId);
    expect(redis.transactions[0]!.commands[0]![1]).toBe(`${HEARTBEAT_KEY_PREFIX}${a.instanceId}`);

    await a.stop();
    await b.stop();
  });
});
