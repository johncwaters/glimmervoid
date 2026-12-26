import { once } from 'node:events';
import net from 'node:net';
import type { Socket } from 'node:net';
import { errorMessage } from '../../shared/text.ts';
import { HOOK_PATH_PREFIX, UNHEARD_HOOK_HEADER } from '../core/hook-relay-core.ts';

const LOOPBACK_HOST = '127.0.0.1';
const MAX_KEPT_BYTES = 8 * 1024 * 1024;
const MAX_WAITING_CALLS = 4096;
const HOOK_REPORT_START = `POST ${HOOK_PATH_PREFIX}`;
const LINE_END = '\r\n';
const REFUSAL = ['HTTP/1.1 503 Service Unavailable', 'Connection: close', 'Content-Length: 0', '', ''].join(LINE_END);
const UNHEARD_ANSWER_TIMEOUT_MS = 1500;
const OPEN_CALLS_GRACE_MS = 1000;

interface WaitingCall {
  caller: Socket;
  chunks: Buffer[];
  isCallerGone: boolean;
  stopWatching: () => void;
}

function isHookReport({ chunks }: WaitingCall): boolean {
  return Buffer.concat(chunks).toString('latin1', 0, HOOK_REPORT_START.length) === HOOK_REPORT_START;
}

async function connectToServer(port: number): Promise<Socket | null> {
  const upstream = net.connect({ port, host: LOOPBACK_HOST, noDelay: true });
  upstream.on('error', () => upstream.destroy());
  return once(upstream, 'connect').then(() => upstream, () => null);
}

function join(caller: Socket, upstream: Socket): void {
  caller.pipe(upstream);
  upstream.pipe(caller);
  caller.once('close', () => upstream.destroy());
  upstream.once('close', () => caller.destroySoon());
}

function refuse(caller: Socket, reason: string): void {
  console.warn(`[terminal-keeper] refused a call that would have waited: ${reason}`);
  caller.write(REFUSAL);
  caller.destroySoon();
}

function markedUnheard({ chunks }: WaitingCall): Buffer {
  const report = Buffer.concat(chunks);
  const headersStart = report.indexOf(LINE_END) + LINE_END.length;
  return Buffer.concat([report.subarray(0, headersStart), Buffer.from(`${UNHEARD_HOOK_HEADER}: 1${LINE_END}`), report.subarray(headersStart)]);
}

async function waitForUnheardAnswer(upstream: Socket): Promise<void> {
  try {
    await once(upstream, 'data', { signal: AbortSignal.timeout(UNHEARD_ANSWER_TIMEOUT_MS) });
  } catch (error) {
    console.warn(`[terminal-keeper] a hook report that waited got no answer: ${errorMessage(error)}`);
  } finally {
    upstream.destroy();
  }
}

function createWaitingCalls() {
  const calls = new Set<WaitingCall>();
  let keptBytes = 0;

  function release(call: WaitingCall): void {
    if (!calls.delete(call)) return;
    call.stopWatching();
    keptBytes -= call.chunks.reduce((total, { length }) => total + length, 0);
  }

  function keep(call: WaitingCall, bytes: Buffer): void {
    call.chunks.push(bytes);
    keptBytes += bytes.length;
    if (keptBytes <= MAX_KEPT_BYTES) return;
    release(call);
    refuse(call.caller, `waiting calls hold more than ${MAX_KEPT_BYTES} bytes`);
  }

  function noteCallerGone(call: WaitingCall): void {
    call.isCallerGone = true;
    if (!isHookReport(call)) release(call);
    call.caller.end();
  }

  return {
    release,
    has: (call: WaitingCall) => calls.has(call),
    isFull: () => calls.size >= MAX_WAITING_CALLS,
    next(): WaitingCall | null {
      const [call = null] = calls;
      return call;
    },
    add(caller: Socket): void {
      const onData = (bytes: Buffer): void => keep(call, bytes);
      const onGone = (): void => noteCallerGone(call);
      const stopWatching = (): void => { caller.off('data', onData).off('end', onGone).off('close', onGone).pause(); };
      const call: WaitingCall = { caller, chunks: [], isCallerGone: false, stopWatching };
      calls.add(call);
      caller.on('data', onData).once('end', onGone).once('close', onGone);
    },
  };
}

async function forwardCall(call: WaitingCall, upstream: Socket, patience: Promise<unknown>): Promise<void> {
  if (call.isCallerGone) {
    upstream.write(markedUnheard(call));
    await Promise.race([waitForUnheardAnswer(upstream), patience]);
    return;
  }
  for (const bytes of call.chunks) upstream.write(bytes);
  join(call.caller, upstream);
}

function createOpenCalls() {
  const upstreams = new Set<Socket>();

  return {
    add(upstream: Socket): void {
      upstreams.add(upstream);
      upstream.once('close', () => upstreams.delete(upstream));
    },
    async finish(): Promise<void> {
      const allClosed = Promise.all([...upstreams].map((upstream) => new Promise<void>((resolve) => { upstream.once('close', () => resolve()); })));
      await Promise.race([allClosed, once(AbortSignal.timeout(OPEN_CALLS_GRACE_MS), 'abort')]);
    },
  };
}

async function listenOnFreePort(listener: net.Server): Promise<number> {
  await once(listener.listen(0, LOOPBACK_HOST), 'listening');
  const address = listener.address();
  if (address === null || typeof address === 'string') throw new Error('the agent door has no port');
  return address.port;
}

function createAgentDoor() {
  const waitingCalls = createWaitingCalls();
  const callers = new Set<Socket>();
  const openCalls = createOpenCalls();
  let serverPort: number | null = null;
  let isForwarding = false;

  async function forwardInOrder(): Promise<void> {
    const patience = once(AbortSignal.timeout(UNHEARD_ANSWER_TIMEOUT_MS), 'abort');
    for (let call = waitingCalls.next(); call !== null && serverPort !== null; call = waitingCalls.next()) {
      const triedPort = serverPort;
      const upstream = await connectToServer(triedPort);
      if (upstream === null && serverPort === triedPort) return;
      if (upstream === null) continue;
      if (!waitingCalls.has(call) || serverPort !== triedPort) {
        upstream.destroy();
        continue;
      }
      openCalls.add(upstream);
      waitingCalls.release(call);
      await forwardCall(call, upstream, patience);
    }
  }

  function forwardWaitingCalls(): void {
    if (isForwarding) return;
    isForwarding = true;
    forwardInOrder()
      .catch((error: unknown) => console.warn(`[terminal-keeper] a waiting call could not be passed on: ${errorMessage(error)}`))
      .finally(() => { isForwarding = false; });
  }

  const listener = net.createServer({ allowHalfOpen: true, noDelay: true }, (caller) => {
    caller.on('error', () => caller.destroy());
    if (waitingCalls.isFull()) {
      refuse(caller, `${MAX_WAITING_CALLS} calls wait already`);
      return;
    }
    callers.add(caller);
    caller.once('close', () => callers.delete(caller));
    waitingCalls.add(caller);
    forwardWaitingCalls();
  });

  return {
    listen: () => listenOnFreePort(listener),
    setServer(port: number | null): void {
      serverPort = port;
      forwardWaitingCalls();
    },
    async hold(): Promise<void> {
      serverPort = null;
      await openCalls.finish();
    },
    close(): void {
      serverPort = null;
      listener.close();
      for (const caller of callers) caller.destroy();
    },
  };
}

export { createAgentDoor };
