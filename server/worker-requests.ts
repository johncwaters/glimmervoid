import type { Worker } from 'node:worker_threads';

import { errorMessage } from '../shared/text.ts';

interface SuccessfulReply {
  requestId: number;
  ok: true;
}

interface FailedReply {
  requestId: number;
  ok: false;
  error: string;
}

interface PendingRequest<Answer> {
  resolve: (answer: Answer) => void;
  reject: (error: Error) => void;
}

interface WorkerRequestsOptions<Answer extends SuccessfulReply> {
  workerLabel: string;
  startWorker: () => Worker;
  parseReply: (message: unknown) => Answer | FailedReply | null;
}

interface WorkerRequests<Body extends object, Answer> {
  request(body: Body): Promise<Answer>;
  stop(): Promise<void>;
  stopWhenIdle(): Promise<void>;
}

function requestIdOf(message: unknown): number | null {
  const requestId: unknown = typeof message === 'object' && message !== null ? Reflect.get(message, 'requestId') : null;
  return typeof requestId === 'number' ? requestId : null;
}

function settlePending<Answer extends SuccessfulReply>(pending: PendingRequest<Answer>, reply: Answer | FailedReply | null, unreadableReason: string): void {
  if (reply?.ok) {
    pending.resolve(reply);
    return;
  }
  pending.reject(new Error(reply?.error ?? unreadableReason));
}

function createWorkerRequests<Body extends object, Answer extends SuccessfulReply>({ workerLabel, startWorker, parseReply }: WorkerRequestsOptions<Answer>): WorkerRequests<Body, Answer> {
  const pendingByRequestId = new Map<number, PendingRequest<Answer>>();
  const answersInFlight = new Set<Promise<Answer>>();
  let nextRequestId = 1;
  let worker: Worker | null = null;

  function rejectPending(error: Error): void {
    for (const pending of pendingByRequestId.values()) pending.reject(error);
    pendingByRequestId.clear();
  }

  function failWorker(failedWorker: Worker, error: Error): void {
    if (worker !== failedWorker) return;
    worker = null;
    rejectPending(error);
  }

  function settle(answeringWorker: Worker, message: unknown): void {
    const requestId = requestIdOf(message);
    const pending = requestId === null ? undefined : pendingByRequestId.get(requestId);
    if (requestId === null || !pending) return;
    pendingByRequestId.delete(requestId);
    if (pendingByRequestId.size === 0) answeringWorker.unref();
    settlePending(pending, parseReply(message), `${workerLabel} sent a reply that could not be read`);
  }

  function runningWorker(): Worker {
    if (worker) return worker;
    const started = startWorker();
    started.on('error', (error: unknown) => failWorker(started, error instanceof Error ? error : new Error(errorMessage(error))));
    started.on('exit', (exitCode) => failWorker(started, new Error(`${workerLabel} stopped with exit code ${exitCode}`)));
    started.on('message', (message: unknown) => settle(started, message));
    worker = started;
    return started;
  }

  function request(body: Body): Promise<Answer> {
    const running = runningWorker();
    const requestId = nextRequestId;
    nextRequestId += 1;
    const answer = new Promise<Answer>((resolve, reject) => {
      running.postMessage({ ...body, requestId });
      pendingByRequestId.set(requestId, { resolve, reject });
      running.ref();
    });
    answersInFlight.add(answer);
    const forgetAnswer = () => { answersInFlight.delete(answer); };
    answer.then(forgetAnswer, forgetAnswer);
    return answer;
  }

  async function stop(): Promise<void> {
    const stopping = worker;
    worker = null;
    rejectPending(new Error(`${workerLabel} was stopped`));
    if (stopping) await stopping.terminate();
  }

  async function stopWhenIdle(): Promise<void> {
    while (answersInFlight.size > 0) await Promise.allSettled([...answersInFlight]);
    await stop();
  }

  return { request, stop, stopWhenIdle };
}

export { createWorkerRequests, requestIdOf };
