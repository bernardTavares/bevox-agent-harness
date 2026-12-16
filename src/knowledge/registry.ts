/**
 * Module-singleton accessors for the handles of the knowledge queues: the
 * worker of the requests queue, the worker of the batch queue and the queue
 * of the results. Bootstrap sets them when `KNOWLEDGE_REQUESTS_ENABLED=true`;
 * shutdown reads them to close the three. Mirrors `src/evals/registry.ts`.
 */
import type { Queue, Worker } from "bullmq";

import type { KnowledgeResult } from "./messages.js";

let _worker: Worker | null = null;
let _batchWorker: Worker | null = null;
let _resultsQueue: Queue<KnowledgeResult> | null = null;

export function setKnowledgeWorker(worker: Worker | null): void {
  _worker = worker;
}
export function getKnowledgeWorker(): Worker | null {
  return _worker;
}

export function setKnowledgeBatchWorker(worker: Worker | null): void {
  _batchWorker = worker;
}
export function getKnowledgeBatchWorker(): Worker | null {
  return _batchWorker;
}

export function setKnowledgeResultsQueue(queue: Queue<KnowledgeResult> | null): void {
  _resultsQueue = queue;
}
export function getKnowledgeResultsQueue(): Queue<KnowledgeResult> | null {
  return _resultsQueue;
}

/** Test helper — clears the three handles. */
export function resetKnowledgeRegistryForTests(): void {
  _worker = null;
  _batchWorker = null;
  _resultsQueue = null;
}
