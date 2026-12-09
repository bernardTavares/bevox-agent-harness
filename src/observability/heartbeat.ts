/**
 * The heartbeat of a harness instance: a key in the queue's Redis, written
 * every 15 seconds and valid for 45, plus an index of instance ids. A reader
 * lists the ids in the index and takes as alive those whose key exists.
 */
import { randomUUID } from "node:crypto";

import type { Redis } from "ioredis";

export const HEARTBEAT_INTERVAL_MS = 15_000;
export const HEARTBEAT_TTL_SECONDS = 45;
export const HEARTBEAT_KEY_PREFIX = "harness:heartbeat:";
export const HEARTBEAT_INDEX_KEY = "harness:heartbeat:index";
/** An index entry of an instance that stopped beating this long ago is removed. */
const INDEX_PRUNE_AFTER_MS = 60 * 60 * 1000;

export interface HeartbeatLogger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
}

export interface HeartbeatOptions {
  redis: Pick<Redis, "multi">;
  version: string;
  contractVersion: string;
  logger: HeartbeatLogger;
  instanceId?: string;
  now?: () => Date;
}

export interface Heartbeat {
  instanceId: string;
  /** Stops beating and removes the key and the index entry. Never throws. */
  stop(): Promise<void>;
}

export function startHeartbeat(options: HeartbeatOptions): Heartbeat {
  const now = options.now ?? (() => new Date());
  const instanceId = options.instanceId ?? randomUUID();
  const startedAt = now().toISOString();
  const key = `${HEARTBEAT_KEY_PREFIX}${instanceId}`;
  let failing = false;

  const beat = async (): Promise<void> => {
    const at = now();
    const value = JSON.stringify({
      instance_id: instanceId,
      version: options.version,
      contract_version: options.contractVersion,
      started_at: startedAt,
      beat_at: at.toISOString(),
    });
    try {
      await options.redis
        .multi()
        .set(key, value, "EX", HEARTBEAT_TTL_SECONDS)
        .zadd(HEARTBEAT_INDEX_KEY, at.getTime(), instanceId)
        .zremrangebyscore(HEARTBEAT_INDEX_KEY, "-inf", at.getTime() - INDEX_PRUNE_AFTER_MS)
        .exec();
      if (failing) {
        failing = false;
        options.logger.info({ instance_id: instanceId }, "heartbeat: writing again");
      }
    } catch (err) {
      if (!failing) {
        failing = true;
        options.logger.warn({ err, instance_id: instanceId }, "heartbeat: could not write");
      }
    }
  };

  let inFlight = beat();
  const timer = setInterval(() => {
    inFlight = beat();
  }, HEARTBEAT_INTERVAL_MS);
  timer.unref();

  return {
    instanceId,
    async stop(): Promise<void> {
      clearInterval(timer);
      await inFlight;
      try {
        await options.redis.multi().del(key).zrem(HEARTBEAT_INDEX_KEY, instanceId).exec();
      } catch (err) {
        options.logger.warn(
          { err, instance_id: instanceId },
          "heartbeat: could not remove the key",
        );
      }
    },
  };
}
