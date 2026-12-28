import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { z } from 'zod';

const repoRoot = path.join(import.meta.dirname, '..');
const defaultCacheDirectory = path.join(os.homedir(), '.cache', 'glimmervoid', 'nox');
const USER_AGENT = 'glimmervoid-fetch-nox';

const PinnedAsset = z.object({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();

const NoxRelease = z.object({
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  assets: z.object({
    'companion.js': PinnedAsset,
    'companion.d.ts': PinnedAsset,
  }).strict(),
}).strict();

export type NoxReleaseManifest = z.infer<typeof NoxRelease>;

const defaultRelease: NoxReleaseManifest = NoxRelease.parse(
  JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'nox-release.json'), 'utf8')),
);

type NoxAssetName = keyof NoxReleaseManifest['assets'];

interface GhDownloadRequest {
  repo: string;
  tag: string;
  assetName: NoxAssetName;
  directory: string;
}

export interface FetchNoxOptions {
  outputDir?: string;
  typesOutputPath?: string | null;
  cacheDir?: string;
  fromDir?: string | null;
  isCheckOnly?: boolean;
  token?: string | null;
  apiBaseUrl?: string;
  releaseBaseUrl?: string;
  releaseOverride?: NoxReleaseManifest;
  ghDownload?: (request: GhDownloadRequest) => void;
}

interface ResolvedFetchRequest {
  release: NoxReleaseManifest;
  outputDir: string;
  companionJsPath: string;
  companionDtsPath: string | null;
  cacheDir: string;
  isCheckOnly: boolean;
  fromDir: string | null;
  token: string | null;
  apiBaseUrl: string;
  releaseBaseUrl: string;
  ghDownload: (request: GhDownloadRequest) => void;
}

interface ParsedCliOptions {
  isDevFetch: boolean;
  isCheckOnly: boolean;
  outputDir: string | null;
  typesOutputPath: string | null;
  fromDir: string | null;
}

function fail(message: string): never {
  throw new Error(`fetch-nox: ${message}`);
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return JSON.stringify(error);
}

function redactUrl(rawUrl: string, fallbackUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return fallbackUrl;
  }
}

export function noxAssetDir(): string {
  return path.join(repoRoot, 'assets', 'nox');
}

export function noxTypesPath(): string {
  return path.join(repoRoot, 'public', 'nox', 'companion.d.ts');
}

export function noxRelease(): NoxReleaseManifest {
  return defaultRelease;
}

function sha256Of(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function verifyPinnedFile(filePath: string, expectedSha256: string): boolean {
  try {
    return sha256Of(fs.readFileSync(filePath)) === expectedSha256;
  } catch {
    return false;
  }
}

function assertPinnedBytes(assetName: string, bytes: Buffer, expectedSha256: string): void {
  const actualSha256 = sha256Of(bytes);
  if (actualSha256 !== expectedSha256) {
    fail(`${assetName} has sha256 ${actualSha256}, pinned ${expectedSha256}`);
  }
}

function ghEnvironment(): NodeJS.ProcessEnv {
  const cleanEnvironment: NodeJS.ProcessEnv = { ...process.env };
  delete cleanEnvironment.GH_TOKEN;
  delete cleanEnvironment.GITHUB_TOKEN;
  delete cleanEnvironment.GH_HOST;
  return cleanEnvironment;
}

function defaultGhDownload({ repo, tag, assetName, directory }: GhDownloadRequest): void {
  execFileSync('gh', ['release', 'download', tag, '--repo', `github.com/${repo}`, '--pattern', assetName, '--dir', directory], {
    env: ghEnvironment(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function downloadViaGitHubApi(
  assetName: NoxAssetName,
  request: ResolvedFetchRequest,
): Promise<Buffer> {
  const token = request.token;
  if (!token) fail('missing GitHub token');
  const tag = `v${request.release.version}`;
  const releaseUrl = `${request.apiBaseUrl}/repos/${request.release.repo}/releases/tags/${tag}`;
  const releaseResponse = await fetch(releaseUrl, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': USER_AGENT,
    },
  });
  if (!releaseResponse.ok) fail(`${releaseUrl} answered ${releaseResponse.status}`);
  const payload = (await releaseResponse.json()) as { assets?: Array<{ name?: string; url?: string }> };
  const asset = payload.assets?.find((entry) => entry.name === assetName && typeof entry.url === 'string');
  if (!asset?.url) fail(`${request.release.repo} ${tag} holds no asset named ${assetName}`);
  const assetResponse = await fetch(asset.url, {
    redirect: 'manual',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/octet-stream',
      'User-Agent': USER_AGENT,
    },
  });
  if (assetResponse.status >= 300 && assetResponse.status < 400) {
    const redirectLocation = assetResponse.headers.get('location');
    if (!redirectLocation) fail(`${asset.url} redirected with no Location header`);
    const resolvedRedirectUrl = new URL(redirectLocation, asset.url).href;
    const redirectedResponse = await fetch(resolvedRedirectUrl, { headers: { 'User-Agent': USER_AGENT } });
    if (!redirectedResponse.ok) fail(`${redactUrl(resolvedRedirectUrl, asset.url)} answered ${redirectedResponse.status}`);
    return Buffer.from(await redirectedResponse.arrayBuffer());
  }
  if (!assetResponse.ok) fail(`${asset.url} answered ${assetResponse.status}`);
  return Buffer.from(await assetResponse.arrayBuffer());
}

async function downloadViaPublicRelease(assetName: NoxAssetName, request: ResolvedFetchRequest): Promise<Buffer> {
  const assetUrl = `${request.releaseBaseUrl}/${request.release.repo}/releases/download/v${request.release.version}/${assetName}`;
  const response = await fetch(assetUrl, { headers: { 'User-Agent': USER_AGENT } });
  if (!response.ok) fail(`${assetUrl} answered ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

function downloadViaGhCli(assetName: NoxAssetName, downloadDirectory: string, request: ResolvedFetchRequest): Buffer {
  const ghDirectory = path.join(downloadDirectory, `gh-${randomUUID()}`);
  fs.mkdirSync(ghDirectory, { recursive: true });
  request.ghDownload({ repo: request.release.repo, tag: `v${request.release.version}`, assetName, directory: ghDirectory });
  const downloadedPath = path.join(ghDirectory, assetName);
  if (!fs.existsSync(downloadedPath)) fail(`gh release download produced no ${assetName}`);
  return fs.readFileSync(downloadedPath);
}

async function tryVerifiedTransport(
  label: string,
  assetName: NoxAssetName,
  expectedSha256: string,
  failures: string[],
  loadBytes: () => Promise<Buffer> | Buffer,
): Promise<Buffer | null> {
  try {
    const bytes = await loadBytes();
    assertPinnedBytes(assetName, bytes, expectedSha256);
    return bytes;
  } catch (error) {
    failures.push(`${label}: ${errorMessageOf(error)}`);
    return null;
  }
}

async function fetchVerifiedRemoteBytes(
  assetName: NoxAssetName,
  downloadDirectory: string,
  request: ResolvedFetchRequest,
): Promise<Buffer> {
  const expectedSha256 = request.release.assets[assetName].sha256;
  const failures: string[] = [];
  if (request.token) {
    const apiBytes = await tryVerifiedTransport('GitHub API', assetName, expectedSha256, failures, () => downloadViaGitHubApi(assetName, request));
    if (apiBytes) return apiBytes;
  }
  const publicBytes = await tryVerifiedTransport('public release URL', assetName, expectedSha256, failures, () => downloadViaPublicRelease(assetName, request));
  if (publicBytes) return publicBytes;
  const ghBytes = await tryVerifiedTransport('gh release download', assetName, expectedSha256, failures, () => downloadViaGhCli(assetName, downloadDirectory, request));
  if (ghBytes) return ghBytes;
  fail(`could not download ${assetName} for ${request.release.repo} v${request.release.version} (${failures.join('; ')})`);
}

function readLocalAsset(fromDirectory: string, assetName: NoxAssetName, expectedSha256: string): Buffer {
  const localPath = path.join(fromDirectory, assetName);
  if (!fs.existsSync(localPath)) fail(`${localPath} does not exist`);
  const bytes = fs.readFileSync(localPath);
  assertPinnedBytes(assetName, bytes, expectedSha256);
  return bytes;
}

async function downloadVerifiedAsset(
  assetName: NoxAssetName,
  downloadDirectory: string,
  request: ResolvedFetchRequest,
): Promise<string> {
  const expectedSha256 = request.release.assets[assetName].sha256;
  const bytes = request.fromDir
    ? readLocalAsset(request.fromDir, assetName, expectedSha256)
    : await fetchVerifiedRemoteBytes(assetName, downloadDirectory, request);
  const assetPath = path.join(downloadDirectory, assetName);
  fs.writeFileSync(assetPath, bytes);
  return assetPath;
}

function saveToCache(sourcePath: string, cacheDir: string, cachedPath: string): void {
  const stagedPath = `${cachedPath}.${randomUUID()}`;
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.copyFileSync(sourcePath, stagedPath);
    fs.renameSync(stagedPath, cachedPath);
  } catch (error) {
    fs.rmSync(stagedPath, { force: true });
    throw error;
  }
}

async function cachedVerifiedAsset(
  assetName: NoxAssetName,
  downloadDirectory: string,
  request: ResolvedFetchRequest,
): Promise<string> {
  const expectedSha256 = request.release.assets[assetName].sha256;
  const cachedPath = path.join(request.cacheDir, `${expectedSha256}-${assetName}`);
  if (!request.fromDir && verifyPinnedFile(cachedPath, expectedSha256)) return cachedPath;
  const downloadedPath = await downloadVerifiedAsset(assetName, downloadDirectory, request);
  try {
    saveToCache(downloadedPath, request.cacheDir, cachedPath);
  } catch (error) {
    console.warn(`fetch-nox: ${assetName} was not cached, so the next build downloads it again: ${errorMessageOf(error)}`);
  }
  return downloadedPath;
}

function nonEmptyTrimmed(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function resolvedToken(tokenOption: string | null | undefined): string | null {
  if (tokenOption !== undefined) return nonEmptyTrimmed(tokenOption);
  return nonEmptyTrimmed(process.env.GH_TOKEN) ?? nonEmptyTrimmed(process.env.GITHUB_TOKEN);
}

function resolveFetchRequest(options: FetchNoxOptions): ResolvedFetchRequest {
  const outputDir = options.outputDir ?? noxAssetDir();
  const parsedRelease = options.releaseOverride ? NoxRelease.parse(options.releaseOverride) : defaultRelease;
  return {
    release: parsedRelease,
    outputDir,
    companionJsPath: path.join(outputDir, 'companion.js'),
    companionDtsPath: options.typesOutputPath ?? null,
    cacheDir: options.cacheDir ?? defaultCacheDirectory,
    isCheckOnly: options.isCheckOnly === true,
    fromDir: options.fromDir ?? null,
    token: resolvedToken(options.token),
    apiBaseUrl: options.apiBaseUrl ?? 'https://api.github.com',
    releaseBaseUrl: options.releaseBaseUrl ?? 'https://github.com',
    ghDownload: options.ghDownload ?? defaultGhDownload,
  };
}

function arePinnedOutputsReady(request: ResolvedFetchRequest): boolean {
  if (request.isCheckOnly || request.fromDir !== null) return false;
  if (!verifyPinnedFile(request.companionJsPath, request.release.assets['companion.js'].sha256)) return false;
  if (request.companionDtsPath === null) return true;
  return verifyPinnedFile(request.companionDtsPath, request.release.assets['companion.d.ts'].sha256);
}

export function removeUnpinnedCompanionJs(
  outputDir: string = noxAssetDir(),
  expectedSha256: string = defaultRelease.assets['companion.js'].sha256,
): void {
  const companionJsPath = path.join(outputDir, 'companion.js');
  if (!fs.existsSync(companionJsPath)) return;
  if (verifyPinnedFile(companionJsPath, expectedSha256)) return;
  fs.rmSync(companionJsPath, { force: true });
}

function resolveAssetPath(
  assetName: NoxAssetName,
  downloadDirectory: string,
  request: ResolvedFetchRequest,
): Promise<string> {
  if (request.isCheckOnly) return downloadVerifiedAsset(assetName, downloadDirectory, request);
  return cachedVerifiedAsset(assetName, downloadDirectory, request);
}

function atomicCopyFile(sourcePath: string, destinationPath: string): void {
  fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
  const stagedPath = `${destinationPath}.${randomUUID()}`;
  try {
    fs.copyFileSync(sourcePath, stagedPath);
    fs.renameSync(stagedPath, destinationPath);
  } catch (error) {
    fs.rmSync(stagedPath, { force: true });
    throw error;
  }
}

function writeFetchedOutputs(fetchedJsPath: string, fetchedDtsPath: string, request: ResolvedFetchRequest): void {
  atomicCopyFile(fetchedJsPath, request.companionJsPath);
  if (!request.companionDtsPath) return;
  if (verifyPinnedFile(request.companionDtsPath, request.release.assets['companion.d.ts'].sha256)) return;
  atomicCopyFile(fetchedDtsPath, request.companionDtsPath);
}

export async function fetchNox(options: FetchNoxOptions = {}): Promise<{ companionJsPath: string; companionDtsPath: string | null }> {
  const request = resolveFetchRequest(options);
  if (arePinnedOutputsReady(request)) {
    return { companionJsPath: request.companionJsPath, companionDtsPath: request.companionDtsPath };
  }

  const downloadDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-nox-'));
  try {
    const fetchedJsPath = await resolveAssetPath('companion.js', downloadDirectory, request);
    const fetchedDtsPath = await resolveAssetPath('companion.d.ts', downloadDirectory, request);

    if (request.isCheckOnly) {
      console.log(`fetch-nox: ${request.release.repo} v${request.release.version} companion.js and companion.d.ts match their pinned sha256`);
      return { companionJsPath: request.companionJsPath, companionDtsPath: request.companionDtsPath };
    }

    writeFetchedOutputs(fetchedJsPath, fetchedDtsPath, request);
    console.log(`fetch-nox: Nightglass ${request.release.version} at ${path.relative(repoRoot, request.companionJsPath) || request.companionJsPath}`);
    return { companionJsPath: request.companionJsPath, companionDtsPath: request.companionDtsPath };
  } catch (error) {
    if (!request.isCheckOnly) removeUnpinnedCompanionJs(request.outputDir, request.release.assets['companion.js'].sha256);
    throw error;
  } finally {
    fs.rmSync(downloadDirectory, { recursive: true, force: true });
  }
}

function readValueOption(argv: readonly string[], cursor: number, flagName: string, inlineValue: string | null): { value: string; advance: number } {
  if (inlineValue !== null) {
    if (!inlineValue) fail(`${flagName} needs a value`);
    return { value: inlineValue, advance: 1 };
  }
  const nextValue = argv[cursor + 1];
  if (!nextValue || nextValue.startsWith('--')) fail(`${flagName} needs a value`);
  return { value: nextValue, advance: 2 };
}

function parseCliArgs(argv: readonly string[]): ParsedCliOptions {
  const parsed: ParsedCliOptions = {
    isDevFetch: argv.length === 0,
    isCheckOnly: false,
    outputDir: null,
    typesOutputPath: null,
    fromDir: null,
  };
  let cursor = 0;
  while (cursor < argv.length) {
    const token = argv[cursor] ?? '';
    if (token === '--check-only') {
      parsed.isCheckOnly = true;
      cursor += 1;
      continue;
    }
    const equalsIndex = token.indexOf('=');
    const flagName = equalsIndex === -1 ? token : token.slice(0, equalsIndex);
    const inlineValue = equalsIndex === -1 ? null : token.slice(equalsIndex + 1);
    if (flagName === '--out') {
      const option = readValueOption(argv, cursor, flagName, inlineValue);
      parsed.outputDir = path.resolve(option.value);
      cursor += option.advance;
      continue;
    }
    if (flagName === '--types-out') {
      const option = readValueOption(argv, cursor, flagName, inlineValue);
      parsed.typesOutputPath = path.resolve(option.value);
      cursor += option.advance;
      continue;
    }
    if (flagName === '--from-dir') {
      const option = readValueOption(argv, cursor, flagName, inlineValue);
      parsed.fromDir = path.resolve(option.value);
      cursor += option.advance;
      continue;
    }
    fail(`unknown argument ${token}`);
  }
  return parsed;
}

async function main(): Promise<void> {
  const cli = parseCliArgs(process.argv.slice(2));
  if (!cli.isDevFetch) {
    await fetchNox({
      outputDir: cli.outputDir ?? noxAssetDir(),
      typesOutputPath: cli.typesOutputPath,
      fromDir: cli.fromDir,
      isCheckOnly: cli.isCheckOnly,
    });
    return;
  }
  await fetchNox().catch((error: unknown) => {
    removeUnpinnedCompanionJs();
    console.warn(`${errorMessageOf(error)}; the dev server starts without Nox until a fetch succeeds`);
  });
}

if (import.meta.main) {
  await main().catch((error: unknown) => {
    console.error(errorMessageOf(error));
    process.exitCode = 1;
  });
}
