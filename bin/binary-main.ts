import fs from 'node:fs';
import { ADAPTER_SCRIPT_RUN_ENTRY, BINARY_RUN_SUBCOMMAND, relayExecutableBeside } from '../server/core/runtime-paths.ts';

const UNKNOWN_RUN_ENTRY_EXIT_CODE = 2;
const SESSION_RUN_ENTRY_NAMES = new Set(['hook-relay', 'command-hook-relay', 'statusline-relay', 'hook-tool-relay', 'mcp-bridge', 'posthog-read-gate']);
const PACKAGE_BIN_RUN_ENTRY_NAMES = new Set(['cc-safety-net']);

interface EntryRun {
  entryFile: string | null;
  scriptArguments: readonly string[];
}

async function entryRunOf(entryName: string, entryArguments: readonly string[]): Promise<EntryRun> {
  if (entryName === ADAPTER_SCRIPT_RUN_ENTRY) {
    const [scriptPath = '', ...scriptArguments] = entryArguments;
    return { entryFile: scriptPath === '' ? null : scriptPath, scriptArguments };
  }
  const { relayPath, resolvePackageBin } = await import('../server/runtime-paths.ts');
  if (SESSION_RUN_ENTRY_NAMES.has(entryName)) return { entryFile: relayPath(entryName), scriptArguments: entryArguments };
  if (PACKAGE_BIN_RUN_ENTRY_NAMES.has(entryName)) return { entryFile: resolvePackageBin(entryName, entryName), scriptArguments: entryArguments };
  return { entryFile: null, scriptArguments: entryArguments };
}

async function runEntryInProcess(entryName: string, entryArguments: readonly string[]): Promise<void> {
  const { entryFile, scriptArguments } = await entryRunOf(entryName, entryArguments);
  if (!entryFile) {
    process.stderr.write(`glimmervoid: no run entry named ${entryName}, or it was given no script path\n`);
    process.exit(UNKNOWN_RUN_ENTRY_EXIT_CODE);
  }
  process.argv = [process.execPath, entryFile, ...scriptArguments];
  const { pathToFileURL } = await import('node:url');
  await import(pathToFileURL(entryFile).href);
}

async function routeNodePtyToExtractedCopy(): Promise<void> {
  const { extractNodePtyFromBinary } = await import('../server/runtime-paths.ts');
  const extractedEntry = extractNodePtyFromBinary();
  if (!extractedEntry) return;
  const { registerHooks } = await import('node:module');
  const { pathToFileURL } = await import('node:url');
  const extractedEntryUrl = pathToFileURL(extractedEntry).href;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier !== 'node-pty') return nextResolve(specifier, context);
      return { url: extractedEntryUrl, format: 'commonjs', shortCircuit: true };
    },
  });
}

async function routeNodePtyOrReport(): Promise<void> {
  try {
    await routeNodePtyToExtractedCopy();
  } catch (err) {
    process.stderr.write(`glimmervoid: node-pty stays inside the binary, terminals may not spawn: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}

async function runCli(): Promise<void> {
  await routeNodePtyOrReport();
  await import('./glimmervoid.ts');
}

async function forwardRunToRelay(relayArguments: string[]): Promise<never> {
  const { spawn } = await import('../server/child-process-safe.ts');
  const relayProcess = spawn(relayExecutableBeside(process.execPath), relayArguments, { stdio: 'inherit' });
  const relayExitCode = await new Promise<number>((resolve) => {
    relayProcess.on('error', () => resolve(RELAY_UNREACHABLE_EXIT_CODE));
    relayProcess.on('close', (exitCode: number | null) => resolve(exitCode ?? RELAY_UNREACHABLE_EXIT_CODE));
  });
  process.exit(relayExitCode);
}

const RELAY_UNREACHABLE_EXIT_CODE = 2;
const relayArguments = process.argv.slice(2);
const isRunSubcommand = relayArguments[0] === BINARY_RUN_SUBCOMMAND;
const hasRelayBesideExecutable = fs.existsSync(relayExecutableBeside(process.execPath));
if (isRunSubcommand && hasRelayBesideExecutable) await forwardRunToRelay(relayArguments);
if (isRunSubcommand) await runEntryInProcess(relayArguments[1] ?? '', relayArguments.slice(2));
if (!isRunSubcommand) await runCli();
