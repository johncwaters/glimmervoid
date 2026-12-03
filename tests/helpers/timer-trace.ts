import { ChildProcess } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import timers from 'node:timers';

const FIRST_PRUNE_AT_TIMER_COUNT = 1000;
const STACK_FRAMES_SHOWN = 8;

interface RememberedTimer {
  delayMs: unknown;
  createdAt: Error;
}

type TimerCallback = (...callbackArgs: unknown[]) => void;
type TimerStarter = (callback: TimerCallback, delayMs?: number, ...callbackArgs: unknown[]) => NodeJS.Timeout;

const rememberedTimers = new Map<NodeJS.Timeout, RememberedTimer>();
let pruneAtTimerCount = FIRST_PRUNE_AT_TIMER_COUNT;

function isHoldingProcessOpen(timer: NodeJS.Timeout): boolean {
  return timer.hasRef() && (timer as NodeJS.Timeout & { _destroyed?: boolean })._destroyed !== true;
}

function forgetTimersNoLongerHoldingProcess(): void {
  for (const timer of rememberedTimers.keys()) {
    if (!isHoldingProcessOpen(timer)) rememberedTimers.delete(timer);
  }
  pruneAtTimerCount = Math.max(FIRST_PRUNE_AT_TIMER_COUNT, rememberedTimers.size * 2);
}

function rememberTimer(timer: NodeJS.Timeout, delayMs: unknown): NodeJS.Timeout {
  if (rememberedTimers.size >= pruneAtTimerCount) forgetTimersNoLongerHoldingProcess();
  rememberedTimers.set(timer, { delayMs, createdAt: new Error('timer created') });
  return timer;
}

function tracedTimerStarter(untracedStarter: TimerStarter): TimerStarter {
  const tracedStarter: TimerStarter = (callback, delayMs, ...callbackArgs) => rememberTimer(untracedStarter(callback, delayMs, ...callbackArgs), delayMs);
  return Object.defineProperties(tracedStarter, Object.getOwnPropertyDescriptors(untracedStarter));
}

function creationFramesOf(createdAt: Error): string {
  return (createdAt.stack ?? '').split('\n').slice(3, 3 + STACK_FRAMES_SHOWN).join('\n');
}

function describeHandle(handle: unknown): string | null {
  if (handle instanceof ChildProcess) return `child process ${handle.pid}: ${handle.spawnargs.join(' ')}`;
  if (handle === process.stdin || handle === process.stdout || handle === process.stderr) return null;
  if (handle instanceof net.Server) return `server listening on ${JSON.stringify(handle.address())}`;
  if (handle instanceof net.Socket) return `socket ${handle.localAddress}:${handle.localPort} to ${handle.remoteAddress}:${handle.remotePort}`;
  return `handle ${(handle as { constructor?: { name?: string } } | null)?.constructor?.name ?? typeof handle}`;
}

function describeOpenHandles(): string[] {
  const lines = [`open resources: ${process.getActiveResourcesInfo().join(', ')}`];
  for (const [timer, remembered] of rememberedTimers) {
    if (isHoldingProcessOpen(timer)) lines.push(`timer of ${String(remembered.delayMs)} ms created at:\n${creationFramesOf(remembered.createdAt)}`);
  }
  const activeHandles = (process as NodeJS.Process & { _getActiveHandles(): unknown[] })._getActiveHandles();
  for (const handle of activeHandles) {
    const description = describeHandle(handle);
    if (description !== null) lines.push(description);
  }
  return lines;
}

const tracedSetTimeout = tracedTimerStarter(timers.setTimeout as TimerStarter);
const tracedSetInterval = tracedTimerStarter(timers.setInterval as TimerStarter);
globalThis.setTimeout = tracedSetTimeout as typeof globalThis.setTimeout;
globalThis.setInterval = tracedSetInterval as typeof globalThis.setInterval;
timers.setTimeout = tracedSetTimeout as typeof timers.setTimeout;
timers.setInterval = tracedSetInterval as typeof timers.setInterval;
syncBuiltinESMExports();

export { describeOpenHandles };
