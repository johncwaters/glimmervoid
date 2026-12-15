import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { SpeechEngineStatus, SpeechInstallTrouble, WhisperModel } from '../../shared/contracts/speech.ts';
import { execFileAsync } from '../child-process-safe.ts';
import { commandCandidatesOnPath } from '../core/node-launch-core.ts';
import { WHISPER_CATALOG, WHISPER_SERVER_PROGRAM, storedFileNameOf } from './core/speech-engine-core.ts';
import type { PinnedFile, SpeechCatalog } from './core/speech-engine-core.ts';

const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
const UNPACK_TIMEOUT_MS = 60_000;
const PROGRESS_STEP_BYTES = 1024 * 1024;
const SPEECH_FOLDER_MODE = 0o700;

type InstallPart = 'engine' | 'model';

interface SpeechInstallerOptions {
  speechDir: string;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  catalog?: SpeechCatalog;
}

interface SpeechInstaller {
  readStatus(model: WhisperModel): Promise<SpeechEngineStatus>;
  install(model: WhisperModel): Promise<SpeechEngineStatus>;
  startInstall(model: WhisperModel): Promise<SpeechEngineStatus>;
  findServerBinary(): Promise<string | null>;
  modelPathOf(model: WhisperModel): string;
  events: EventEmitter<{ status: [SpeechEngineStatus] }>;
}

interface RunningInstall {
  model: WhisperModel;
  status: SpeechEngineStatus;
  outcome: Promise<SpeechEngineStatus>;
}

function failureOf(trouble: SpeechInstallTrouble): Error {
  return Object.assign(new Error(trouble), { speechInstallTrouble: trouble });
}

function troubleOf(error: unknown): SpeechInstallTrouble {
  const trouble = (error as { speechInstallTrouble?: SpeechInstallTrouble } | null)?.speechInstallTrouble;
  return trouble ?? 'download-failed';
}

async function isFile(filePath: string, expectedBytes?: number): Promise<boolean> {
  const stats = await fs.promises.stat(filePath).catch(() => null);
  if (stats?.isFile() !== true) return false;
  return expectedBytes === undefined || stats.size === expectedBytes;
}

function tarProgramFor(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string {
  if (platform !== 'win32') return 'tar';
  return path.win32.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
}

function createSpeechInstaller({ speechDir, platform = process.platform, arch = process.arch, env = process.env, fetchFn = fetch, catalog = WHISPER_CATALOG }: SpeechInstallerOptions): SpeechInstaller {
  const events: SpeechInstaller['events'] = new EventEmitter();
  const engineArchive = catalog.engineArchiveFor(platform, arch);
  const engineDir = path.join(speechDir, engineArchive ? `${catalog.engineFolderName}-${engineArchive.sha256.slice(0, 16)}` : catalog.engineFolderName);
  const modelsDir = path.join(speechDir, 'models');
  const runningInstallByModel = new Map<WhisperModel, RunningInstall>();
  const lastTroubleByModel = new Map<WhisperModel, SpeechInstallTrouble>();
  let lastInstallSettled: Promise<unknown> = Promise.resolve();

  const modelPathOf = (model: WhisperModel) => path.join(modelsDir, storedFileNameOf(catalog.modelFileFor(model)));

  async function findServerOnPath(): Promise<string | null> {
    for (const candidate of commandCandidatesOnPath(WHISPER_SERVER_PROGRAM, env, platform)) {
      if (await isFile(candidate)) return candidate;
    }
    return null;
  }

  async function findServerBinary(): Promise<string | null> {
    if (!engineArchive) return findServerOnPath();
    const managedBinary = path.join(engineDir, ...engineArchive.serverPathInArchive.split('/'));
    return await isFile(managedBinary) ? managedBinary : null;
  }

  async function downloadPinned(pinned: PinnedFile, targetPath: string, noteReceived: (receivedBytes: number) => void): Promise<void> {
    const partialPath = `${targetPath}.partial`;
    await fs.promises.mkdir(path.dirname(targetPath), { recursive: true, mode: SPEECH_FOLDER_MODE });
    const response = await fetchFn(pinned.url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!response.ok || !response.body) throw failureOf('download-failed');
    const hash = createHash('sha256');
    const partialFile = await fs.promises.open(partialPath, 'w', 0o600);
    let receivedBytes = 0;
    let notedBytes = 0;
    try {
      for await (const chunk of response.body) {
        receivedBytes += chunk.byteLength;
        if (receivedBytes > pinned.bytes) throw failureOf('checksum-mismatch');
        hash.update(chunk);
        await partialFile.write(chunk);
        if (receivedBytes - notedBytes < PROGRESS_STEP_BYTES) continue;
        notedBytes = receivedBytes;
        noteReceived(receivedBytes);
      }
      if (receivedBytes !== pinned.bytes || hash.digest('hex') !== pinned.sha256) throw failureOf('checksum-mismatch');
      await partialFile.close();
      await fs.promises.rename(partialPath, targetPath);
    } catch (error) {
      await partialFile.close().catch(() => {});
      await fs.promises.rm(partialPath, { force: true });
      throw error;
    }
  }

  async function unpackEngine(archivePath: string): Promise<void> {
    const unpackDir = `${engineDir}.partial`;
    await fs.promises.rm(unpackDir, { recursive: true, force: true });
    await fs.promises.mkdir(unpackDir, { recursive: true, mode: SPEECH_FOLDER_MODE });
    try {
      await execFileAsync(tarProgramFor(platform, env), ['-xf', archivePath, '-C', unpackDir], { timeout: UNPACK_TIMEOUT_MS });
      await fs.promises.rm(engineDir, { recursive: true, force: true });
      await fs.promises.rename(unpackDir, engineDir);
    } catch {
      await fs.promises.rm(unpackDir, { recursive: true, force: true });
      throw failureOf('unpack-failed');
    }
  }

  async function missingPartsOf(model: WhisperModel): Promise<{ part: InstallPart; bytes: number }[]> {
    const missingParts: { part: InstallPart; bytes: number }[] = [];
    if (await findServerBinary() === null) missingParts.push({ part: 'engine', bytes: engineArchive?.bytes ?? 0 });
    if (!await isFile(modelPathOf(model), catalog.modelFileFor(model).bytes)) missingParts.push({ part: 'model', bytes: catalog.modelFileFor(model).bytes });
    return missingParts;
  }

  async function readStatus(model: WhisperModel): Promise<SpeechEngineStatus> {
    const runningInstall = runningInstallByModel.get(model);
    if (runningInstall) return runningInstall.status;
    const missingParts = await missingPartsOf(model);
    if (missingParts.length === 0) return { phase: 'ready', part: null, receivedBytes: 0, totalBytes: 0, trouble: null };
    const totalBytes = missingParts.reduce((sum, { bytes }) => sum + bytes, 0);
    const lastTrouble = lastTroubleByModel.get(model) ?? null;
    return { phase: lastTrouble ? 'failed' : 'missing', part: null, receivedBytes: 0, totalBytes, trouble: lastTrouble };
  }

  async function installMissingParts(run: RunningInstall): Promise<void> {
    const missingParts = await missingPartsOf(run.model);
    const totalBytes = missingParts.reduce((sum, { bytes }) => sum + bytes, 0);
    let finishedBytes = 0;
    const publish = (part: InstallPart, receivedBytes: number) => {
      run.status = { phase: 'installing', part, receivedBytes: finishedBytes + receivedBytes, totalBytes, trouble: null };
      events.emit('status', run.status);
    };
    for (const { part, bytes } of missingParts) {
      publish(part, 0);
      if (part === 'engine') await installEngine((receivedBytes) => publish(part, receivedBytes));
      if (part === 'model') await downloadPinned(catalog.modelFileFor(run.model), modelPathOf(run.model), (receivedBytes) => publish(part, receivedBytes));
      finishedBytes += bytes;
    }
  }

  async function installEngine(noteReceived: (receivedBytes: number) => void): Promise<void> {
    if (!engineArchive) throw failureOf('no-prebuilt-engine');
    const archivePath = path.join(speechDir, engineArchive.archiveName);
    await downloadPinned(engineArchive, archivePath, noteReceived);
    try {
      await unpackEngine(archivePath);
    } finally {
      await fs.promises.rm(archivePath, { force: true });
    }
  }

  async function runInstall(run: RunningInstall): Promise<SpeechEngineStatus> {
    lastTroubleByModel.delete(run.model);
    try {
      await installMissingParts(run);
    } catch (error) {
      lastTroubleByModel.set(run.model, troubleOf(error));
    }
    runningInstallByModel.delete(run.model);
    const status = await readStatus(run.model);
    events.emit('status', status);
    return status;
  }

  function install(model: WhisperModel): Promise<SpeechEngineStatus> {
    const runningInstall = runningInstallByModel.get(model);
    if (runningInstall) return runningInstall.outcome;
    const status: SpeechEngineStatus = { phase: 'installing', part: null, receivedBytes: 0, totalBytes: 0, trouble: null };
    const run: RunningInstall = { model, status, outcome: Promise.resolve(status) };
    runningInstallByModel.set(model, run);
    run.outcome = lastInstallSettled.then(() => runInstall(run));
    lastInstallSettled = run.outcome;
    return run.outcome;
  }

  async function startInstall(model: WhisperModel): Promise<SpeechEngineStatus> {
    void install(model);
    return readStatus(model);
  }

  return { readStatus, install, startInstall, findServerBinary, modelPathOf, events };
}

export { createSpeechInstaller };
export type { SpeechInstaller };
