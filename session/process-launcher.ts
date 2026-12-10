import cp from 'node:child_process';
import type { ChildProcess, ExecException, ExecFileOptions, SpawnOptions } from 'node:child_process';
import { LauncherRequest, PROCESS_LAUNCHER_PROTOCOL_VERSION } from '../shared/contracts/process-launcher.ts';
import type { LauncherReply, LaunchFailure } from '../shared/contracts/process-launcher.ts';

const childrenByLaunchId = new Map<string, ChildProcess>();

function reply(message: LauncherReply): void {
  if (!process.connected) return;
  process.send?.(message);
}

const FORWARDED_FAILURE_FIELDS = ['code', 'errno', 'syscall', 'path', 'signal', 'killed', 'cmd'] as const;

function failureOf(error: ExecException | NodeJS.ErrnoException): LaunchFailure {
  const failure: LaunchFailure = { message: error.message, name: error.name };
  for (const field of FORWARDED_FAILURE_FIELDS) {
    if (field in error) Object.assign(failure, { [field]: Reflect.get(error, field) });
  }
  return failure;
}

function track(launchId: string, child: ChildProcess): void {
  childrenByLaunchId.set(launchId, child);
  reply({ type: 'spawned', launchId, pid: child.pid ?? null });
  child.on('exit', (code, signal) => reply({ type: 'exit', launchId, code, signal }));
  child.stdin?.on('error', (error) => reply({ type: 'stdin-error', launchId, failure: failureOf(error) }));
}

function base64Of(output: string | Buffer, encoding: string): string {
  if (typeof output !== 'string') return output.toString('base64');
  return Buffer.from(output, encoding as BufferEncoding).toString('base64');
}

function runExec(request: Extract<LauncherRequest, { type: 'exec' }>): void {
  const outputEncoding = request.options.encoding ?? 'buffer';
  const child = cp.execFile(request.file, request.args, { ...request.options, encoding: outputEncoding } as ExecFileOptions, (error, stdout, stderr) => {
    childrenByLaunchId.delete(request.launchId);
    reply({
      type: 'exec-done',
      launchId: request.launchId,
      failure: error ? failureOf(error) : null,
      stdout: base64Of(stdout, outputEncoding),
      stderr: base64Of(stderr, outputEncoding),
    });
  });
  track(request.launchId, child);
  if (request.input === null) return;
  child.stdin?.end(request.input);
}

function runSpawn(request: Extract<LauncherRequest, { type: 'spawn' }>): void {
  const child = cp.spawn(request.file, request.args, request.options as SpawnOptions);
  track(request.launchId, child);
  child.on('error', (error) => reply({ type: 'spawn-error', launchId: request.launchId, failure: failureOf(error) }));
  for (const streamName of ['stdout', 'stderr'] as const) {
    const stream = child[streamName];
    if (!stream) continue;
    stream.on('data', (chunk: Buffer) => reply({ type: 'output', launchId: request.launchId, streamName, chunk: chunk.toString('base64') }));
    stream.on('end', () => reply({ type: 'output-end', launchId: request.launchId, streamName }));
  }
  child.on('close', (code, signal) => {
    childrenByLaunchId.delete(request.launchId);
    reply({ type: 'close', launchId: request.launchId, code, signal });
  });
}

function handleRequest(request: LauncherRequest): void {
  if (request.type === 'exec') {
    runExec(request);
    return;
  }
  if (request.type === 'spawn') {
    runSpawn(request);
    return;
  }
  const child = childrenByLaunchId.get(request.launchId);
  if (!child) return;
  if (request.type === 'signal') {
    child.kill(request.signal as NodeJS.Signals | number);
    return;
  }
  if (request.type === 'stdin-end') {
    child.stdin?.end();
    return;
  }
  child.stdin?.write(Buffer.from(request.chunk, 'base64'));
}

function replyUnreadable(message: unknown): void {
  const launchId = typeof message === 'object' && message !== null ? Reflect.get(message, 'launchId') : undefined;
  if (typeof launchId !== 'string') return;
  reply({ type: 'spawn-error', launchId, failure: { message: 'the process launcher could not read this launch request', name: 'Error', code: 'ERR_INVALID_ARG_VALUE' } });
}

process.on('message', (message: unknown) => {
  const parsedRequest = LauncherRequest.safeParse(message);
  if (!parsedRequest.success) {
    replyUnreadable(message);
    return;
  }
  try {
    handleRequest(parsedRequest.data);
  } catch (error) {
    reply({ type: 'spawn-error', launchId: parsedRequest.data.launchId, failure: failureOf(error as NodeJS.ErrnoException) });
  }
});
process.on('disconnect', () => process.exit(0));
reply({ type: 'ready', launchId: '', protocolVersion: PROCESS_LAUNCHER_PROTOCOL_VERSION });
