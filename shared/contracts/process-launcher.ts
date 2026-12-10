import { z } from 'zod';

const launchId = z.string();
const signalName = z.string().nullable();
const exitCode = z.number().int().nullable();
const outputStreamName = z.enum(['stdout', 'stderr']);
const stdioSlot = z.enum(['pipe', 'ignore']);

export const PROCESS_LAUNCHER_PROTOCOL_VERSION = 1;

export const LaunchOptions = z.object({
  cwd: z.string().optional(),
  encoding: z.string().refine((encoding) => encoding === 'buffer' || Buffer.isEncoding(encoding)).optional(),
  env: z.record(z.string(), z.string()).optional(),
  timeout: z.number().optional(),
  maxBuffer: z.number().optional(),
  killSignal: z.union([z.string(), z.number()]).optional(),
  shell: z.union([z.boolean(), z.string()]).optional(),
  argv0: z.string().optional(),
  uid: z.number().optional(),
  gid: z.number().optional(),
  detached: z.boolean().optional(),
  windowsHide: z.boolean().optional(),
  windowsVerbatimArguments: z.boolean().optional(),
  stdio: z.union([stdioSlot, z.array(stdioSlot.optional()).max(3)]).optional(),
}).strict();
export type LaunchOptions = z.infer<typeof LaunchOptions>;

export const LaunchFailure = z.object({
  message: z.string(),
  name: z.string(),
  code: z.union([z.string(), z.number()]).nullable().optional(),
  errno: z.number().nullable().optional(),
  syscall: z.string().nullable().optional(),
  path: z.string().nullable().optional(),
  signal: signalName.optional(),
  killed: z.boolean().nullable().optional(),
  cmd: z.string().nullable().optional(),
});
export type LaunchFailure = z.infer<typeof LaunchFailure>;

export const LauncherRequest = z.discriminatedUnion('type', [
  z.object({ type: z.literal('exec'), launchId, file: z.string(), args: z.array(z.string()), options: LaunchOptions, input: z.string().nullable() }),
  z.object({ type: z.literal('spawn'), launchId, file: z.string(), args: z.array(z.string()), options: LaunchOptions }),
  z.object({ type: z.literal('signal'), launchId, signal: z.union([z.string(), z.number()]) }),
  z.object({ type: z.literal('stdin'), launchId, chunk: z.string() }),
  z.object({ type: z.literal('stdin-end'), launchId }),
]);
export type LauncherRequest = z.infer<typeof LauncherRequest>;

export const LauncherReply = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready'), launchId, protocolVersion: z.number().int() }),
  z.object({ type: z.literal('spawned'), launchId, pid: z.number().int().nullable() }),
  z.object({ type: z.literal('exit'), launchId, code: exitCode, signal: signalName }),
  z.object({ type: z.literal('close'), launchId, code: exitCode, signal: signalName }),
  z.object({ type: z.literal('exec-done'), launchId, failure: LaunchFailure.nullable(), stdout: z.string(), stderr: z.string() }),
  z.object({ type: z.literal('spawn-error'), launchId, failure: LaunchFailure }),
  z.object({ type: z.literal('stdin-error'), launchId, failure: LaunchFailure }),
  z.object({ type: z.literal('output'), launchId, streamName: outputStreamName, chunk: z.string() }),
  z.object({ type: z.literal('output-end'), launchId, streamName: outputStreamName }),
]);
export type LauncherReply = z.infer<typeof LauncherReply>;
