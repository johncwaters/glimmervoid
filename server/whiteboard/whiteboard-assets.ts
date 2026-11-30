import { isUtf8 } from 'node:buffer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { execFileAsync } from '../child-process-safe.ts';
import { decideShownKind, SHOWN_SNIFF_BYTES } from '../core/shown-files-core.ts';
import { resolveFfmpegPath } from '../runtime-paths.ts';
import { SHOWN_FILE_CAP_BYTES } from '../../shared/contracts/session.ts';
import { BOARD_DECK_MIME, BOARD_DOC_CAP_BYTES, BOARD_MEDIA_EXTENSION_BY_MIME, BOARD_MEDIA_MAX_EDGE_PX, BOARD_SHEET_CAP_BYTES, BOARD_WORKBOOK_CAP_BYTES, BOARD_WORKBOOK_MIME, BOARD_WORKBOOK_UNPACKED_CAP_BYTES, BOARD_WORKBOOK_SHEETS_MAX, WHITEBOARD_LIMITS, boardWorkbookSheetFilename } from '../../shared/contracts/whiteboard.ts';
import type { BoxMedia, Dial, DialValue } from '../../shared/contracts/whiteboard.ts';
import { DIAL_MANIFEST_SCAN_BYTES, dialManifestOf } from '../core/dial-manifest-core.ts';
import { errorMessage } from '../../shared/text.ts';
import { clock } from '../../shared/clock.ts';
import { packFileMime } from '../packs/core/pack-core.ts';
import { bundleIdOf, collectPageBundle, manifestOf } from './page-bundle.ts';
import { readWorkbookSheets } from './workbook-reader.ts';
import type { PageDrawer } from './page-drawing.ts';
import type { BundleMember, StoredMember, UnloadedReference } from './page-bundle.ts';

const ASSETS_FOLDER_NAME = 'assets';
const ASSET_INPUT_CAP_BYTES = SHOWN_FILE_CAP_BYTES;
const PREVIEW_MAX_EDGE_PX = 1024;
const PREVIEW_WEBP_QUALITY = 85;
const MAX_INPUT_PIXELS = 16384 * 16384;
const PAGE_WIDTH_PX = 1280;
const MAX_REMEMBERED_PAGE_DRAWINGS = 16;
const PAGE_HEIGHT_PX = 800;
const DOC_WIDTH_PX = 800;
const DOC_HEIGHT_PX = 1000;
const SHEET_WIDTH_PX = 960;
const SHEET_HEIGHT_PX = 600;
const DECK_WIDTH_PX = 960;
const DECK_HEIGHT_PX = 540;
const UNPOSTERED_VIDEO_WIDTH_PX = 1280;
const UNPOSTERED_VIDEO_HEIGHT_PX = 720;
const VIDEO_POSTER_TIMEOUT_MS = 15_000;
const ASSET_FILE_MODE = 0o600;
const PREVIEW_SUFFIX = '.preview.webp';
const ORIGINAL_FILENAME_RE = /^([0-9a-f]{64})(\.png|\.jpg|\.gif|\.webp|\.svg|\.mp4|\.webm|\.html|\.md|\.fountain|\.csv|\.tsv|\.xlsx|\.pptx)$/;
const WORKBOOK_SHEET_FILENAME_RE = /^([0-9a-f]{64})\.sheet(\d{1,2})\.csv$/;
const SHEET_NAMES_FILENAME_RE = /^([0-9a-f]{64})\.sheets\.json$/;
const SHEET_NAMES_SUFFIX = '.sheets.json';
const WORKBOOK_EXTENSION = '.xlsx';
const WORKBOOK_SHEET_CONTENT_TYPE = 'text/csv; charset=utf-8';
const PREVIEW_FILENAME_RE = /^([0-9a-f]{64})\.preview\.webp$/;
const MANIFEST_SUFFIX = '.bundle.json';
const MANIFEST_FILENAME_RE = /^([0-9a-f]{64})\.bundle\.json$/;
const MEMBER_HASH_RE = /^[0-9a-f]{64}$/;
const MEMBERS_FOLDER_NAME = 'members';
const INCOMING_PREFIX = '.incoming-';
const ATTACH_HOLD_MS = 10 * 60_000;
const STILL_IMAGE_FTYP_BRANDS = new Set(['mif1', 'msf1', 'mif2', 'avif', 'avis', 'heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs', 'avci', 'avcs', 'jpeg', 'j2ki', 'j2is', 'crx ']);
const FTYP_BRANDS_OFFSET = 16;
const ACCEPTED_TEXT = 'PNG, JPEG, WebP, GIF, SVG, MP4, WebM, HTML, Markdown, Fountain, CSV, TSV, XLSX or PPTX';
const OPEN_WITHOUT_BLOCKING_ON_A_PIPE = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);

interface MediaFormat {
  kind: BoxMedia['kind'];
  mime: BoxMedia['mime'];
  contentType: string;
  hasLargeRasterPreview: boolean;
}

const MEDIA_FORMAT_BY_EXTENSION: Record<string, MediaFormat> = {
  '.png': { kind: 'image', mime: 'image/png', contentType: 'image/png', hasLargeRasterPreview: true },
  '.jpg': { kind: 'image', mime: 'image/jpeg', contentType: 'image/jpeg', hasLargeRasterPreview: true },
  '.gif': { kind: 'image', mime: 'image/gif', contentType: 'image/gif', hasLargeRasterPreview: false },
  '.webp': { kind: 'image', mime: 'image/webp', contentType: 'image/webp', hasLargeRasterPreview: false },
  '.svg': { kind: 'image', mime: 'image/svg+xml', contentType: 'image/svg+xml', hasLargeRasterPreview: false },
  '.mp4': { kind: 'video', mime: 'video/mp4', contentType: 'video/mp4', hasLargeRasterPreview: false },
  '.webm': { kind: 'video', mime: 'video/webm', contentType: 'video/webm', hasLargeRasterPreview: false },
  '.html': { kind: 'page', mime: 'text/html', contentType: 'text/html; charset=utf-8', hasLargeRasterPreview: false },
  '.md': { kind: 'doc', mime: 'text/markdown', contentType: 'text/markdown; charset=utf-8', hasLargeRasterPreview: false },
  '.fountain': { kind: 'doc', mime: 'text/x-fountain', contentType: 'text/x-fountain; charset=utf-8', hasLargeRasterPreview: false },
  '.csv': { kind: 'sheet', mime: 'text/csv', contentType: 'text/csv; charset=utf-8', hasLargeRasterPreview: false },
  '.tsv': { kind: 'sheet', mime: 'text/tab-separated-values', contentType: 'text/tab-separated-values; charset=utf-8', hasLargeRasterPreview: false },
  '.xlsx': { kind: 'sheet', mime: BOARD_WORKBOOK_MIME, contentType: BOARD_WORKBOOK_MIME, hasLargeRasterPreview: false },
  '.pptx': { kind: 'deck', mime: BOARD_DECK_MIME, contentType: BOARD_DECK_MIME, hasLargeRasterPreview: false },
};

interface StoredAsset {
  extension: string;
  hasPreview: boolean;
  dials: Dial[];
  sheets: string[];
  media: BoxMedia | null;
}

interface ServableAsset {
  path: string;
  contentType: string;
}

type IngestOutcome = { ok: true; media: BoxMedia; unloaded: readonly UnloadedReference[] } | { ok: false; status: number; error: string };
type MemberHashByPath = ReadonlyMap<string, string>;
type Refusal = Extract<IngestOutcome, { ok: false }>;
type MediaSize = { width: number; height: number; hasPreview: boolean };

type PictureMedia = Pick<BoxMedia, 'kind' | 'asset' | 'mime'> & { dialValues?: Readonly<Record<string, DialValue>> };

interface WhiteboardAssetStore {
  loaded: Promise<void>;
  has(assetId: string): boolean;
  ingestFile(sourcePath: string, sessionId?: string | null): Promise<IngestOutcome>;
  adoptIncoming(incomingPath: string, name: string, pageSourcePath: string | null): Promise<IngestOutcome>;
  adoptPageBundle(incomingPath: string, name: string, bytesByMemberPath: ReadonlyMap<string, Buffer>): Promise<IngestOutcome>;
  pageBundleIdOf(pageSourcePath: string, pageText: string, pageHash: string): Promise<string>;
  reserveIncomingPath(): Promise<string>;
  hold(assetId: string, holdMs: number): void;
  sweep(referencedAssetIds: ReadonlySet<string>): Promise<number>;
  servableOf(filename: string): ServableAsset | null;
  servableMemberOf(assetId: string, memberPath: string): ServableAsset | null;
  memberPathsOf(assetId: string): string[];
  mismatchOf(media: BoxMedia): string | null;
  dataUriOf(media: PictureMedia, drawnWidth: number, drawnHeight: number): Promise<string | null>;
  readDocText(media: Pick<BoxMedia, 'kind' | 'asset' | 'mime'>): Promise<string | null>;
  readDocTextStart(media: Pick<BoxMedia, 'kind' | 'asset' | 'mime'>): Promise<string | null>;
}

function ftypBrandsOf(firstChunk: Buffer): string[] {
  const ftypBoxEnd = Math.min(firstChunk.length, firstChunk.length >= 4 ? firstChunk.readUInt32BE(0) : 0);
  const compatibleBrands: string[] = [];
  for (let offset = FTYP_BRANDS_OFFSET; offset + 4 <= ftypBoxEnd; offset += 4) compatibleBrands.push(firstChunk.toString('latin1', offset, offset + 4));
  return [firstChunk.toString('latin1', 8, 12), ...compatibleBrands];
}

function isStillImageInVideoContainer(firstChunk: Buffer, sniffedExtension: string): boolean {
  if (sniffedExtension !== '.mp4') return false;
  return ftypBrandsOf(firstChunk).some((brand) => STILL_IMAGE_FTYP_BRANDS.has(brand));
}

function refusal(status: number, error: string): Refusal {
  return { ok: false, status, error };
}

function overCapRefusal(name: string): Refusal {
  return refusal(413, `${name} is larger than the ${ASSET_INPUT_CAP_BYTES / (1024 * 1024)} MB a board takes`);
}

interface TextMediaRule {
  capBytes: number;
  noun: string;
  textName: string;
}

const TEXT_MEDIA_RULE_BY_KIND: Readonly<Partial<Record<BoxMedia['kind'], TextMediaRule>>> = {
  doc: { capBytes: BOARD_DOC_CAP_BYTES, noun: 'board document', textName: 'UTF-8 Markdown or Fountain' },
  sheet: { capBytes: BOARD_SHEET_CAP_BYTES, noun: 'board sheet', textName: 'UTF-8 CSV or TSV' },
};

function isTextMediaKind(kind: BoxMedia['kind']): boolean {
  return TEXT_MEDIA_RULE_BY_KIND[kind] !== undefined;
}

function sheetNamesOfText(namesText: string): string[] | null {
  const parsed: unknown = JSON.parse(namesText);
  return Array.isArray(parsed) && parsed.every((name) => typeof name === 'string') ? parsed : null;
}

async function workbookRefusalOf(incomingPath: string, name: string): Promise<Refusal | null> {
  if ((await fsp.stat(incomingPath)).size <= BOARD_WORKBOOK_CAP_BYTES) return null;
  return refusal(413, `${name} is larger than the ${BOARD_WORKBOOK_CAP_BYTES / (1024 * 1024)} MB a board workbook takes`);
}

async function textMediaRefusalOf(incomingPath: string, name: string, format: MediaFormat): Promise<Refusal | null> {
  if (format.mime === BOARD_WORKBOOK_MIME) return workbookRefusalOf(incomingPath, name);
  const rule = TEXT_MEDIA_RULE_BY_KIND[format.kind];
  if (!rule) return null;
  if ((await fsp.stat(incomingPath)).size > rule.capBytes) return refusal(413, `${name} is larger than the ${rule.capBytes / 1024} KiB a ${rule.noun} takes`);
  if (!isUtf8(await fsp.readFile(incomingPath))) return refusal(415, `${name} is not UTF-8 text; a ${rule.noun} is ${rule.textName}`);
  return null;
}

function isRefusal(value: unknown): value is Refusal {
  return typeof value === 'object' && value !== null && 'ok' in value && value.ok === false;
}

function memberHashesOfManifest(manifestText: string): Map<string, string> | null {
  const parsed: unknown = JSON.parse(manifestText);
  if (typeof parsed !== 'object' || parsed === null || !('members' in parsed) || typeof parsed.members !== 'object' || parsed.members === null) return null;
  const entries = Object.entries(parsed.members).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && MEMBER_HASH_RE.test(entry[1]));
  return new Map(entries);
}

async function readFirstChunk(filePath: string): Promise<Buffer> {
  const handle = await fsp.open(filePath, 'r');
  try {
    const firstChunk = Buffer.alloc(SHOWN_SNIFF_BYTES);
    const { bytesRead } = await handle.read(firstChunk, 0, SHOWN_SNIFF_BYTES, 0);
    return firstChunk.subarray(0, bytesRead);
  } finally {
    await handle.close().catch(() => {});
  }
}

async function hashFile(filePath: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

async function copyRegularFileCapped(sourcePath: string, incomingPath: string): Promise<Refusal | null> {
  const name = path.basename(sourcePath);
  const source = await fsp.open(sourcePath, OPEN_WITHOUT_BLOCKING_ON_A_PIPE).catch(() => null);
  if (!source) return refusal(404, `${sourcePath} is not a file this session can read`);
  try {
    const stats = await source.stat();
    if (!stats.isFile()) return refusal(404, `${sourcePath} is not a file this session can read`);
    if (stats.size > ASSET_INPUT_CAP_BYTES) return overCapRefusal(name);
    const incoming = await fsp.open(incomingPath, 'wx', ASSET_FILE_MODE);
    try {
      let copiedBytes = 0;
      for await (const chunk of source.createReadStream({ autoClose: false })) {
        copiedBytes += chunk.byteLength;
        if (copiedBytes > ASSET_INPUT_CAP_BYTES) return overCapRefusal(name);
        await incoming.write(chunk);
      }
      return null;
    } finally {
      await incoming.close().catch(() => {});
    }
  } finally {
    await source.close().catch(() => {});
  }
}

async function isFileOpenPassingFailure(filePath: string): Promise<boolean> {
  return fsp.open(filePath).then(
    (handle) => handle.close().then(() => false, () => false),
    (failure: unknown) => failure instanceof Error && hasPassingErrorCode(failure),
  );
}

async function rasterSizeOf(filePath: string): Promise<{ width: number; height: number } | 'unreadable' | 'interrupted'> {
  const { default: sharp } = await import('sharp');
  const metadata = await sharp(filePath, { animated: false, limitInputPixels: MAX_INPUT_PIXELS }).metadata().catch(async (failure: unknown) => (isPassingRasterFailure(failure) || await isFileOpenPassingFailure(filePath) ? 'interrupted' as const : null));
  if (metadata === 'interrupted') return 'interrupted';
  const width = metadata?.autoOrient.width ?? 0;
  const height = metadata?.autoOrient.height ?? 0;
  return width > 0 && height > 0 ? { width, height } : 'unreadable';
}

async function writeRasterPreview(sourcePath: string, previewPath: string): Promise<void> {
  const { default: sharp } = await import('sharp');
  await sharp(sourcePath, { animated: false, limitInputPixels: MAX_INPUT_PIXELS })
    .autoOrient()
    .resize(PREVIEW_MAX_EDGE_PX, PREVIEW_MAX_EDGE_PX, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: PREVIEW_WEBP_QUALITY })
    .toFile(previewPath);
}

type PosterOutcome = 'written' | 'undecodable' | 'interrupted';

const PASSING_FAILURE_CODES = new Set(['EAGAIN', 'EMFILE', 'ENFILE', 'ENOMEM', 'ENOSPC']);
const STOPPING_SIGNALS = new Set(['SIGKILL', 'SIGTERM', 'SIGINT', 'SIGHUP']);
const PASSING_OUTPUT_FAILURE_TEXT = /No space left on device|Too many open files|Resource temporarily unavailable/i;
const PASSING_RASTER_FAILURE_TEXT = /No space left on device|Too many open files|Resource temporarily unavailable|Cannot allocate memory|out of memory/i;

function failureTextOf(failure: Error): string {
  const stderr = 'stderr' in failure && typeof failure.stderr === 'string' ? failure.stderr : '';
  return `${failure.message}\n${stderr}`;
}

function hasPassingErrorCode(failure: Error): boolean {
  return 'code' in failure && typeof failure.code === 'string' && PASSING_FAILURE_CODES.has(failure.code);
}

function isPassingRasterFailure(failure: unknown): boolean {
  if (!(failure instanceof Error)) return false;
  return hasPassingErrorCode(failure) || PASSING_RASTER_FAILURE_TEXT.test(failureTextOf(failure));
}

function posterFailureOf(failure: unknown): PosterOutcome {
  if (!(failure instanceof Error)) return 'undecodable';
  const wasStoppedBySignal = ('killed' in failure && failure.killed === true) || ('signal' in failure && typeof failure.signal === 'string' && STOPPING_SIGNALS.has(failure.signal));
  if (wasStoppedBySignal || hasPassingErrorCode(failure) || PASSING_OUTPUT_FAILURE_TEXT.test(failureTextOf(failure))) return 'interrupted';
  return 'undecodable';
}

async function writeVideoPoster(sourcePath: string, posterPath: string): Promise<PosterOutcome> {
  const ffmpegPath = resolveFfmpegPath();
  if (!ffmpegPath) return 'undecodable';
  const scaleFilter = `scale='min(${PREVIEW_MAX_EDGE_PX},iw)':'min(${PREVIEW_MAX_EDGE_PX},ih)':force_original_aspect_ratio=decrease`;
  return execFileAsync(ffmpegPath, ['-v', 'error', '-i', sourcePath, '-frames:v', '1', '-vf', scaleFilter, '-c:v', 'libwebp', '-quality', String(PREVIEW_WEBP_QUALITY), '-y', posterPath], { timeout: VIDEO_POSTER_TIMEOUT_MS })
    .then((): PosterOutcome => 'written', posterFailureOf);
}

function interruptedReadRefusal(name: string): Refusal {
  return refusal(503, `${name} could not be read while the machine was short of resources; attach it again`);
}

async function sizeImage(sourcePath: string, previewPath: string, format: MediaFormat, name: string): Promise<MediaSize | Refusal> {
  const size = await rasterSizeOf(sourcePath);
  if (size === 'interrupted') return interruptedReadRefusal(name);
  if (size === 'unreadable') return refusal(415, `${name} could not be read as an image`);
  if (Math.max(size.width, size.height) > BOARD_MEDIA_MAX_EDGE_PX) return refusal(413, `${name} is ${size.width}x${size.height} pixels; a board takes at most ${BOARD_MEDIA_MAX_EDGE_PX} on each edge`);
  if (!format.hasLargeRasterPreview || Math.max(size.width, size.height) <= PREVIEW_MAX_EDGE_PX) return { ...size, hasPreview: false };
  const previewFailure = await writeRasterPreview(sourcePath, previewPath).then(() => null, (failure: unknown) => failure);
  if (!previewFailure) return { ...size, hasPreview: true };
  if (isPassingRasterFailure(previewFailure)) return refusal(503, `${name} could not be shrunk for drawing while the machine was short of resources; attach it again`);
  return { ...size, hasPreview: false };
}

async function sizeVideo(sourcePath: string, previewPath: string, name: string): Promise<MediaSize | Refusal> {
  const posterOutcome = await writeVideoPoster(sourcePath, previewPath);
  if (posterOutcome === 'interrupted') return refusal(503, `${name}'s first frame could not be read before ffmpeg was stopped or the machine ran short of resources; attach it again`);
  const posterSize = posterOutcome === 'written' ? await rasterSizeOf(previewPath) : 'unreadable';
  if (posterSize === 'interrupted') return interruptedReadRefusal(name);
  if (posterSize === 'unreadable') return { width: UNPOSTERED_VIDEO_WIDTH_PX, height: UNPOSTERED_VIDEO_HEIGHT_PX, hasPreview: false };
  return { ...posterSize, hasPreview: true };
}

function fixedViewportSizeOf(format: MediaFormat): MediaSize | null {
  if (format.kind === 'page') return { width: PAGE_WIDTH_PX, height: PAGE_HEIGHT_PX, hasPreview: false };
  if (format.kind === 'doc') return { width: DOC_WIDTH_PX, height: DOC_HEIGHT_PX, hasPreview: false };
  if (format.kind === 'sheet') return { width: SHEET_WIDTH_PX, height: SHEET_HEIGHT_PX, hasPreview: false };
  if (format.kind === 'deck') return { width: DECK_WIDTH_PX, height: DECK_HEIGHT_PX, hasPreview: false };
  return null;
}

async function sizeStoredMedia(sourcePath: string, previewPath: string, format: MediaFormat, hasStoredPreview: boolean, name: string): Promise<MediaSize | Refusal> {
  const fixedViewportSize = fixedViewportSizeOf(format);
  if (fixedViewportSize) return fixedViewportSize;
  const drawnSize = await rasterSizeOf(format.kind === 'video' ? previewPath : sourcePath);
  if (drawnSize === 'interrupted') return interruptedReadRefusal(name);
  if (format.kind === 'video') return { ...(hasStoredPreview && drawnSize !== 'unreadable' ? drawnSize : { width: UNPOSTERED_VIDEO_WIDTH_PX, height: UNPOSTERED_VIDEO_HEIGHT_PX }), hasPreview: hasStoredPreview };
  if (drawnSize === 'unreadable') return refusal(415, `${name} could not be read as an image`);
  return { ...drawnSize, hasPreview: hasStoredPreview };
}

function sizeMedia(sourcePath: string, previewPath: string, format: MediaFormat, name: string): Promise<MediaSize | Refusal> {
  const fixedViewportSize = fixedViewportSizeOf(format);
  if (fixedViewportSize) return Promise.resolve(fixedViewportSize);
  if (format.kind === 'video') return sizeVideo(sourcePath, previewPath, name);
  return sizeImage(sourcePath, previewPath, format, name);
}

async function pageOpeningOf(pagePath: string): Promise<string | null> {
  const page = await fsp.open(pagePath, 'r').catch(() => null);
  if (!page) return null;
  const opening = Buffer.alloc(DIAL_MANIFEST_SCAN_BYTES);
  const read = await page.read(opening, 0, DIAL_MANIFEST_SCAN_BYTES, 0).catch(() => null);
  await page.close().catch(() => {});
  return read ? opening.subarray(0, read.bytesRead).toString('utf8') : null;
}

async function storedDialsOf(pagePath: string): Promise<Dial[]> {
  const pageHtml = await pageOpeningOf(pagePath);
  const manifest = pageHtml === null ? null : dialManifestOf(pageHtml);
  return manifest?.ok ? manifest.dials : [];
}

async function dialsOf(pagePath: string, format: MediaFormat, name: string): Promise<Dial[] | Refusal> {
  if (format.kind !== 'page') return [];
  const pageHtml = await pageOpeningOf(pagePath);
  if (pageHtml === null) return interruptedReadRefusal(name);
  const manifest = dialManifestOf(pageHtml);
  return manifest.ok ? manifest.dials : refusal(422, `${name} declares dials a board cannot take: ${manifest.error}`);
}

function createWhiteboardAssetStore({ boardsRoot, logger = console, now = clock.nowMs, drawPage = null }: { boardsRoot: string; logger?: Pick<Console, 'warn'>; now?: () => number; drawPage?: PageDrawer | null }): WhiteboardAssetStore {
  const pageDrawingByKey = new Map<string, Promise<Buffer | null>>();
  const assetsRoot = path.join(boardsRoot, ASSETS_FOLDER_NAME);
  const storedByExtensionByAssetId = new Map<string, Map<string, StoredAsset>>();
  const heldUntilByAssetId = new Map<string, number>();
  const settledIngestByAssetId = new Map<string, Promise<void>>();
  const membersRoot = path.join(assetsRoot, MEMBERS_FOLDER_NAME);
  const memberHashByPathByAssetId = new Map<string, MemberHashByPath>();
  const loaded = fsp.readdir(assetsRoot).then(async (filenames) => {
    for (const filename of filenames) {
      const manifestAssetId = MANIFEST_FILENAME_RE.exec(filename)?.[1];
      if (!manifestAssetId) continue;
      const memberHashByPath = await fsp.readFile(path.join(assetsRoot, filename), 'utf8').then(memberHashesOfManifest).catch(() => null);
      if (memberHashByPath) memberHashByPathByAssetId.set(manifestAssetId, memberHashByPath);
    }
    const sheetNamesByAssetId = new Map<string, string[]>();
    for (const filename of filenames) {
      const namedAssetId = SHEET_NAMES_FILENAME_RE.exec(filename)?.[1];
      if (!namedAssetId) continue;
      const sheetNames = await fsp.readFile(path.join(assetsRoot, filename), 'utf8').then(sheetNamesOfText).catch(() => null);
      if (sheetNames) sheetNamesByAssetId.set(namedAssetId, sheetNames);
    }
    const previewAssetIds = new Set(filenames.flatMap((filename) => PREVIEW_FILENAME_RE.exec(filename)?.[1] ?? []));
    for (const filename of filenames) {
      const match = ORIGINAL_FILENAME_RE.exec(filename);
      if (!match?.[1] || !match[2] || storedOf(match[1], match[2])) continue;
      const format = MEDIA_FORMAT_BY_EXTENSION[match[2]];
      if (!format) continue;
      const dials = format.kind === 'page' ? await storedDialsOf(path.join(assetsRoot, filename)) : [];
      const hasPreview = previewAssetIds.has(match[1]) && fixedViewportSizeOf(format) === null;
      const sheets = match[2] === WORKBOOK_EXTENSION ? sheetNamesByAssetId.get(match[1]) ?? [] : [];
      if (!storedOf(match[1], match[2])) keepStored(match[1], { extension: match[2], hasPreview, dials, sheets, media: null });
    }
    const abandonedIncomingNames = filenames.filter((filename) => filename.startsWith(INCOMING_PREFIX));
    await Promise.all(abandonedIncomingNames.map((filename) => fsp.rm(path.join(assetsRoot, filename), { force: true }).catch(() => {})));
  }, () => {});

  function storedOf(assetId: string, extension: string): StoredAsset | undefined {
    return storedByExtensionByAssetId.get(assetId)?.get(extension);
  }

  function storedFormatsOf(assetId: string): StoredAsset[] {
    return [...(storedByExtensionByAssetId.get(assetId)?.values() ?? [])];
  }

  function storedAs(media: Pick<BoxMedia, 'asset' | 'mime'>): StoredAsset | undefined {
    return storedOf(media.asset, BOARD_MEDIA_EXTENSION_BY_MIME[media.mime]);
  }

  function keepStored(assetId: string, stored: StoredAsset): void {
    const storedByExtension = storedByExtensionByAssetId.get(assetId) ?? new Map<string, StoredAsset>();
    storedByExtension.set(stored.extension, stored);
    storedByExtensionByAssetId.set(assetId, storedByExtension);
  }

  function originalPathOf(assetId: string, extension: string): string {
    return path.join(assetsRoot, `${assetId}${extension}`);
  }

  function previewPathOf(assetId: string): string {
    return path.join(assetsRoot, `${assetId}${PREVIEW_SUFFIX}`);
  }

  function workbookSheetPathOf(assetId: string, sheetIndex: number): string {
    return path.join(assetsRoot, boardWorkbookSheetFilename(assetId, sheetIndex));
  }

  function sheetNamesPathOf(assetId: string): string {
    return path.join(assetsRoot, `${assetId}${SHEET_NAMES_SUFFIX}`);
  }

  async function writeDerivedFile(finalPath: string, text: string): Promise<void> {
    const draftPath = await reserveIncomingPath();
    try {
      await fsp.writeFile(draftPath, text, { mode: ASSET_FILE_MODE, flag: 'wx' });
      await fsp.rename(draftPath, finalPath);
    } finally {
      await fsp.rm(draftPath, { force: true }).catch(() => {});
    }
  }

  async function deriveWorkbookSheets(workbookPath: string, assetId: string, name: string): Promise<string[] | Refusal> {
    const reading = await readWorkbookSheets(workbookPath);
    if (!reading.ok && reading.isUnpackedTooLarge) return refusal(413, `${name} unpacks to more than the ${BOARD_WORKBOOK_UNPACKED_CAP_BYTES / (1024 * 1024)} MB a board workbook may hold`);
    if (!reading.ok) {
      logger.warn(`[whiteboard] workbook ${name} could not be read: ${reading.error}`);
      return refusal(415, `${name} could not be read as an XLSX workbook`);
    }
    const { sheets } = reading;
    if (sheets.length === 0) return refusal(415, `${name} holds no sheet`);
    if (sheets.length > BOARD_WORKBOOK_SHEETS_MAX) return refusal(413, `${name} holds ${sheets.length} sheets; a board workbook holds at most ${BOARD_WORKBOOK_SHEETS_MAX}`);
    const longNamed = sheets.find((sheet) => sheet.name.length > WHITEBOARD_LIMITS.line);
    if (longNamed) return refusal(413, `${name} names a sheet with more than ${WHITEBOARD_LIMITS.line} characters`);
    const overCap = sheets.find((sheet) => Buffer.byteLength(sheet.csvText, 'utf8') > BOARD_SHEET_CAP_BYTES);
    if (overCap) return refusal(413, `sheet ${overCap.name} of ${name} is larger than the ${BOARD_SHEET_CAP_BYTES / 1024} KiB a board sheet takes`);
    for (const [sheetIndex, sheet] of sheets.entries()) await writeDerivedFile(workbookSheetPathOf(assetId, sheetIndex), sheet.csvText);
    const sheetNames = sheets.map((sheet) => sheet.name);
    await writeDerivedFile(sheetNamesPathOf(assetId), JSON.stringify(sheetNames));
    return sheetNames;
  }

  function workbookSheetsOf(incomingPath: string, assetId: string, format: MediaFormat, stored: StoredAsset | undefined, name: string): Promise<string[] | Refusal> {
    if (format.mime !== BOARD_WORKBOOK_MIME) return Promise.resolve([]);
    if (stored && stored.sheets.length > 0) return Promise.resolve(stored.sheets);
    return deriveWorkbookSheets(incomingPath, assetId, name);
  }

  function manifestPathOf(assetId: string): string {
    return path.join(assetsRoot, `${assetId}${MANIFEST_SUFFIX}`);
  }

  function memberPathOf(memberHash: string): string {
    return path.join(membersRoot, memberHash);
  }

  async function readMember(sourcePath: string, remainingBytes: number, writeChunk: (chunk: Buffer) => Promise<unknown>): Promise<Exclude<StoredMember, { ok: true }> | { ok: true; hash: string; sizeBytes: number }> {
    const source = await fsp.open(sourcePath, OPEN_WITHOUT_BLOCKING_ON_A_PIPE).catch(() => null);
    if (source === null) return { ok: false, reason: 'unreadable' };
    try {
      const stats = await source.stat();
      if (!stats.isFile()) return { ok: false, reason: 'not-a-regular-file' };
      if (stats.size > remainingBytes) return { ok: false, reason: 'over-cap' };
      const hash = crypto.createHash('sha256');
      let copiedBytes = 0;
      for await (const chunk of source.createReadStream({ autoClose: false })) {
        copiedBytes += chunk.byteLength;
        if (copiedBytes > remainingBytes) return { ok: false, reason: 'over-cap' };
        hash.update(chunk);
        await writeChunk(chunk);
      }
      return { ok: true, hash: hash.digest('hex'), sizeBytes: copiedBytes };
    } finally {
      await source.close().catch(() => {});
    }
  }

  async function storeMember(sourcePath: string, remainingBytes: number): Promise<StoredMember> {
    await fsp.mkdir(membersRoot, { recursive: true, mode: 0o700 });
    const incomingPath = await reserveIncomingPath();
    try {
      const incoming = await fsp.open(incomingPath, 'wx', ASSET_FILE_MODE);
      const member = await readMember(sourcePath, remainingBytes, (chunk) => incoming.write(chunk)).finally(() => incoming.close().catch(() => {}));
      if (!member.ok) return member;
      hold(member.hash, ATTACH_HOLD_MS);
      await fsp.rename(incomingPath, memberPathOf(member.hash));
      return { ...member, storedPath: memberPathOf(member.hash) };
    } finally {
      await fsp.rm(incomingPath, { force: true }).catch(() => {});
    }
  }

  async function hashMember(sourcePath: string, remainingBytes: number): Promise<StoredMember> {
    const member = await readMember(sourcePath, remainingBytes, async () => {});
    return member.ok ? { ...member, storedPath: sourcePath } : member;
  }

  async function pageBundleIdOf(pageSourcePath: string, pageText: string, pageHash: string): Promise<string> {
    const bundle = await collectPageBundle({ pagePath: pageSourcePath, pageText, capBytes: ASSET_INPUT_CAP_BYTES, storeMember: hashMember });
    return bundleIdOf(pageHash, bundle.members);
  }

  async function bundledAssetIdOf(incomingPath: string, pageSourcePath: string): Promise<{ assetId: string; unloaded: readonly UnloadedReference[] }> {
    const pageHash = await hashFile(incomingPath);
    const pageText = await fsp.readFile(incomingPath, 'utf8');
    const bundle = await collectPageBundle({ pagePath: pageSourcePath, pageText, capBytes: ASSET_INPUT_CAP_BYTES, storeMember });
    return { assetId: await recordBundle(pageHash, bundle.members), unloaded: bundle.unloaded };
  }

  async function recordBundle(pageHash: string, members: readonly BundleMember[]): Promise<string> {
    const assetId = bundleIdOf(pageHash, members);
    if (members.length === 0) return assetId;
    const manifest = manifestOf(pageHash, members);
    const draftManifestPath = await reserveIncomingPath();
    try {
      await fsp.writeFile(draftManifestPath, JSON.stringify(manifest), { mode: ASSET_FILE_MODE, flag: 'wx' });
      await fsp.rename(draftManifestPath, manifestPathOf(assetId));
    } finally {
      await fsp.rm(draftManifestPath, { force: true }).catch(() => {});
    }
    memberHashByPathByAssetId.set(assetId, new Map(Object.entries(manifest.members)));
    return assetId;
  }

  async function storeMemberBytes(memberPath: string, bytes: Buffer): Promise<BundleMember> {
    await fsp.mkdir(membersRoot, { recursive: true, mode: 0o700 });
    const hash = crypto.createHash('sha256').update(bytes).digest('hex');
    hold(hash, ATTACH_HOLD_MS);
    const incomingPath = await reserveIncomingPath();
    try {
      await fsp.writeFile(incomingPath, bytes, { mode: ASSET_FILE_MODE, flag: 'wx' });
      await fsp.rename(incomingPath, memberPathOf(hash));
    } finally {
      await fsp.rm(incomingPath, { force: true }).catch(() => {});
    }
    return { memberPath, hash, sizeBytes: bytes.byteLength };
  }

  async function adoptPageBundle(incomingPath: string, name: string, bytesByMemberPath: ReadonlyMap<string, Buffer>): Promise<IngestOutcome> {
    await loaded;
    try {
      const sniffed = await sniffedFormatOf(incomingPath, name);
      if (isRefusal(sniffed)) return sniffed;
      if (sniffed.format.kind !== 'page') return refusal(415, `${name} carries page files but is not a page`);
      const memberBytes = [...bytesByMemberPath.values()].reduce((totalBytes, bytes) => totalBytes + bytes.byteLength, 0);
      if (memberBytes > ASSET_INPUT_CAP_BYTES) return overCapRefusal(name);
      const members: BundleMember[] = [];
      for (const [memberPath, bytes] of bytesByMemberPath) members.push(await storeMemberBytes(memberPath, bytes));
      const assetId = await recordBundle(await hashFile(incomingPath), members);
      return await storeIncomingInTurn(incomingPath, assetId, sniffed.extension, name);
    } catch (error) {
      logger.warn(`[whiteboard] board page could not be stored: ${errorMessage(error)}`);
      return refusal(500, `${name} could not be stored`);
    } finally {
      await fsp.rm(incomingPath, { force: true }).catch(() => {});
    }
  }

  async function sniffedFormatOf(incomingPath: string, name: string): Promise<{ extension: string; format: MediaFormat } | Refusal> {
    const firstChunk = await readFirstChunk(incomingPath);
    const verdict = decideShownKind(firstChunk, name);
    const format = verdict.ok ? MEDIA_FORMAT_BY_EXTENSION[verdict.extension] : undefined;
    if (!verdict.ok || !format || isStillImageInVideoContainer(firstChunk, verdict.extension)) return refusal(415, `${name} is not a file a board takes; a board takes ${ACCEPTED_TEXT}`);
    return { extension: verdict.extension, format };
  }

  async function storeIncoming(incomingPath: string, assetId: string, sniffedExtension: string, name: string): Promise<IngestOutcome> {
    hold(assetId, ATTACH_HOLD_MS);
    const extension = sniffedExtension;
    const stored = storedOf(assetId, extension);
    const format = MEDIA_FORMAT_BY_EXTENSION[extension];
    if (!format) return refusal(415, `${name} is not a file a board takes; a board takes ${ACCEPTED_TEXT}`);
    const finalPath = originalPathOf(assetId, extension);
    const isOnDisk = await fsp.access(finalPath).then(() => true, () => false);
    if (stored?.media && isOnDisk) return { ok: true, media: stored.media, unloaded: [] };
    const previewPath = previewPathOf(assetId);
    const draftPreviewPath = `${await reserveIncomingPath()}${PREVIEW_SUFFIX}`;
    try {
      const isOriginalStored = Boolean(stored) && isOnDisk;
      const sized = isOriginalStored ? await sizeStoredMedia(incomingPath, previewPath, format, stored?.hasPreview ?? false, name) : await sizeMedia(incomingPath, draftPreviewPath, format, name);
      if (isRefusal(sized)) return sized;
      const dials = await dialsOf(incomingPath, format, name);
      if (isRefusal(dials)) return dials;
      const sheets = await workbookSheetsOf(incomingPath, assetId, format, stored, name);
      if (isRefusal(sheets)) return sheets;
      if (sized.hasPreview && !isOriginalStored) await fsp.rename(draftPreviewPath, previewPath);
      const { hasPreview } = sized;
      await fsp.rename(incomingPath, finalPath);
      const media: BoxMedia = { kind: format.kind, asset: assetId, mime: format.mime, width: sized.width, height: sized.height, alt: '', hasPreview, dials, sheets, link: null, source: null };
      keepStored(assetId, { extension, hasPreview, dials, sheets, media });
      hold(assetId, ATTACH_HOLD_MS);
      return { ok: true, media, unloaded: [] };
    } finally {
      await fsp.rm(draftPreviewPath, { force: true }).catch(() => {});
    }
  }

  async function storeIncomingInTurn(incomingPath: string, assetId: string, sniffedExtension: string, name: string): Promise<IngestOutcome> {
    hold(assetId, ATTACH_HOLD_MS);
    const earlierIngest = settledIngestByAssetId.get(assetId) ?? Promise.resolve();
    const ingest = earlierIngest.then(() => storeIncoming(incomingPath, assetId, sniffedExtension, name));
    const settledIngest = ingest.then(() => {}, () => {});
    settledIngestByAssetId.set(assetId, settledIngest);
    try {
      return await ingest;
    } finally {
      if (settledIngestByAssetId.get(assetId) === settledIngest) settledIngestByAssetId.delete(assetId);
    }
  }

  async function adoptIncoming(incomingPath: string, name: string, pageSourcePath: string | null): Promise<IngestOutcome> {
    await loaded;
    try {
      const sniffed = await sniffedFormatOf(incomingPath, name);
      if (isRefusal(sniffed)) return sniffed;
      const { format, extension } = sniffed;
      const textRefusal = await textMediaRefusalOf(incomingPath, name, format);
      if (textRefusal) return textRefusal;
      if (format.kind !== 'page' || pageSourcePath === null) return await storeIncomingInTurn(incomingPath, await hashFile(incomingPath), extension, name);
      const bundled = await bundledAssetIdOf(incomingPath, pageSourcePath);
      const stored = await storeIncomingInTurn(incomingPath, bundled.assetId, extension, name);
      return stored.ok ? { ...stored, unloaded: bundled.unloaded } : stored;
    } catch (error) {
      logger.warn(`[whiteboard] board media could not be stored: ${errorMessage(error)}`);
      return refusal(500, `${name} could not be stored`);
    } finally {
      await fsp.rm(incomingPath, { force: true }).catch(() => {});
    }
  }

  async function ingestFile(sourcePath: string, sessionId: string | null = null): Promise<IngestOutcome> {
    const name = path.basename(sourcePath);
    const incomingPath = await reserveIncomingPath();
    const copyRefusal = await copyRegularFileCapped(sourcePath, incomingPath).catch((error: unknown) => {
      logger.warn(`[whiteboard] board media could not be copied: ${errorMessage(error)}`);
      return refusal(500, `${name} could not be stored`);
    });
    if (copyRefusal) {
      await fsp.rm(incomingPath, { force: true }).catch(() => {});
      return copyRefusal;
    }
    const ingested = await adoptIncoming(incomingPath, name, sourcePath);
    if (!ingested.ok) return ingested;
    const canonicalSourcePath = await fsp.realpath(sourcePath).catch(() => sourcePath);
    return { ...ingested, media: { ...ingested.media, source: { from: 'file', path: canonicalSourcePath, sessionId } } };
  }

  async function reserveIncomingPath(): Promise<string> {
    await loaded;
    await fsp.mkdir(assetsRoot, { recursive: true, mode: 0o700 });
    return path.join(assetsRoot, `${INCOMING_PREFIX}${crypto.randomBytes(8).toString('hex')}`);
  }

  function hold(assetId: string, holdMs: number): void {
    const heldUntil = now() + holdMs;
    if ((heldUntilByAssetId.get(assetId) ?? 0) >= heldUntil) return;
    heldUntilByAssetId.set(assetId, heldUntil);
  }

  function isHeld(assetId: string): boolean {
    return (heldUntilByAssetId.get(assetId) ?? 0) > now();
  }

  async function removeStoredFiles(assetId: string, storedFormats: readonly StoredAsset[]): Promise<void> {
    const workbookSheetPaths = storedFormats.flatMap((stored) => stored.sheets.map((_sheetName, sheetIndex) => workbookSheetPathOf(assetId, sheetIndex)));
    const filePaths = [...storedFormats.map((stored) => originalPathOf(assetId, stored.extension)), ...workbookSheetPaths, sheetNamesPathOf(assetId), previewPathOf(assetId), manifestPathOf(assetId)];
    await Promise.all(filePaths.map((filePath) => fsp.rm(filePath, { force: true }).catch((error: unknown) => {
      logger.warn(`[whiteboard] unused board media ${assetId} could not be deleted: ${errorMessage(error)}`);
    })));
  }

  async function sweep(referencedAssetIds: ReadonlySet<string>): Promise<number> {
    const swept = [...storedByExtensionByAssetId].filter(([assetId]) => !referencedAssetIds.has(assetId) && !isHeld(assetId));
    for (const [assetId] of swept) {
      storedByExtensionByAssetId.delete(assetId);
      heldUntilByAssetId.delete(assetId);
    }
    for (const [assetId] of swept) memberHashByPathByAssetId.delete(assetId);
    await Promise.all(swept.map(([assetId, storedByExtension]) => removeStoredFiles(assetId, [...storedByExtension.values()])));
    await sweepMembers();
    return swept.length;
  }

  async function sweepMembers(): Promise<void> {
    const keptMemberHashes = new Set([...memberHashByPathByAssetId.values()].flatMap((memberHashByPath) => [...memberHashByPath.values()]));
    const memberFilenames = await fsp.readdir(membersRoot).catch(() => []);
    const unusedMemberHashes = memberFilenames.filter((memberHash) => MEMBER_HASH_RE.test(memberHash) && !keptMemberHashes.has(memberHash) && !isHeld(memberHash));
    for (const memberHash of unusedMemberHashes) heldUntilByAssetId.delete(memberHash);
    await Promise.all(unusedMemberHashes.map((memberHash) => fsp.rm(memberPathOf(memberHash), { force: true }).catch((error: unknown) => {
      logger.warn(`[whiteboard] unused page file ${memberHash} could not be deleted: ${errorMessage(error)}`);
    })));
  }

  function servableMemberOf(assetId: string, memberPath: string): ServableAsset | null {
    const memberHash = memberHashByPathByAssetId.get(assetId)?.get(memberPath);
    if (!memberHash || !storedByExtensionByAssetId.has(assetId)) return null;
    return { path: memberPathOf(memberHash), contentType: packFileMime(memberPath) };
  }

  function memberPathsOf(assetId: string): string[] {
    return [...(memberHashByPathByAssetId.get(assetId)?.keys() ?? [])];
  }

  function servableWorkbookSheetOf(assetId: string, sheetIndex: number): ServableAsset | null {
    const workbook = storedOf(assetId, WORKBOOK_EXTENSION);
    if (!workbook || sheetIndex >= workbook.sheets.length) return null;
    return { path: workbookSheetPathOf(assetId, sheetIndex), contentType: WORKBOOK_SHEET_CONTENT_TYPE };
  }

  function servableOf(filename: string): ServableAsset | null {
    const previewAssetId = PREVIEW_FILENAME_RE.exec(filename)?.[1];
    if (previewAssetId) return storedFormatsOf(previewAssetId).some((stored) => stored.hasPreview) ? { path: previewPathOf(previewAssetId), contentType: 'image/webp' } : null;
    const workbookSheet = WORKBOOK_SHEET_FILENAME_RE.exec(filename);
    if (workbookSheet?.[1]) return servableWorkbookSheetOf(workbookSheet[1], Number(workbookSheet[2]));
    const match = ORIGINAL_FILENAME_RE.exec(filename);
    const assetId = match?.[1];
    const extension = match?.[2];
    const format = extension ? MEDIA_FORMAT_BY_EXTENSION[extension] : undefined;
    if (!assetId || !extension || !format || !storedOf(assetId, extension)) return null;
    return { path: originalPathOf(assetId, extension), contentType: format.contentType };
  }

  function mismatchOf(media: BoxMedia): string | null {
    const stored = storedAs(media) ?? storedFormatsOf(media.asset)[0];
    const format = stored ? MEDIA_FORMAT_BY_EXTENSION[stored.extension] : undefined;
    if (!stored || !format) return `media ${media.asset}, which no whiteboard attach stored`;
    const storedFields = { kind: format.kind, mime: format.mime, hasPreview: stored.hasPreview, dials: stored.dials, sheets: stored.sheets };
    const isMatching = media.kind === storedFields.kind && media.mime === storedFields.mime && media.hasPreview === storedFields.hasPreview && JSON.stringify(media.dials) === JSON.stringify(stored.dials) && JSON.stringify(media.sheets) === JSON.stringify(stored.sheets);
    return isMatching ? null : `media ${media.asset} as ${JSON.stringify({ kind: media.kind, mime: media.mime, hasPreview: media.hasPreview, dials: media.dials, sheets: media.sheets })}, but attach stored it as ${JSON.stringify(storedFields)}`;
  }

  function pictureSourceOf(media: Pick<BoxMedia, 'kind' | 'asset' | 'mime'>): string | null {
    const stored = storedAs(media);
    if (!stored) return null;
    if (stored.hasPreview) return previewPathOf(media.asset);
    return media.kind === 'image' ? originalPathOf(media.asset, stored.extension) : null;
  }

  async function workbookTextOf(assetId: string, sheetNames: readonly string[]): Promise<string | null> {
    const sheetTexts = await Promise.all(sheetNames.map((_sheetName, sheetIndex) => fsp.readFile(workbookSheetPathOf(assetId, sheetIndex), 'utf8').catch(() => null)));
    if (sheetTexts.some((sheetText) => sheetText === null)) return null;
    return sheetNames.map((sheetName, sheetIndex) => `## ${sheetName}\n\n${sheetTexts[sheetIndex]}`).join('\n\n');
  }

  async function readDocText(media: Pick<BoxMedia, 'kind' | 'asset' | 'mime'>): Promise<string | null> {
    const stored = storedAs(media);
    if (!isTextMediaKind(media.kind) || !stored || MEDIA_FORMAT_BY_EXTENSION[stored.extension]?.kind !== media.kind) return null;
    if (stored.extension === WORKBOOK_EXTENSION) return workbookTextOf(media.asset, stored.sheets);
    return fsp.readFile(originalPathOf(media.asset, stored.extension), 'utf8').catch(() => null);
  }

  async function readDocTextStart(media: Pick<BoxMedia, 'kind' | 'asset' | 'mime'>): Promise<string | null> {
    const stored = storedAs(media);
    if (!isTextMediaKind(media.kind) || !stored || stored.extension === WORKBOOK_EXTENSION || MEDIA_FORMAT_BY_EXTENSION[stored.extension]?.kind !== media.kind) return null;
    const firstChunk = await readFirstChunk(originalPathOf(media.asset, stored.extension)).catch(() => null);
    return firstChunk ? firstChunk.toString('utf8') : null;
  }

  function pageDrawingKeyOf(assetId: string, dialValues: Readonly<Record<string, DialValue>>): string {
    const sortedDialValues = Object.entries(dialValues).sort(([leftName], [rightName]) => leftName.localeCompare(rightName));
    return `${assetId}\n${JSON.stringify(sortedDialValues)}`;
  }

  async function drawStoredPage(assetId: string, dialValues: Readonly<Record<string, DialValue>>): Promise<Buffer | null> {
    if (!drawPage) return null;
    const screenshotPath = path.join(assetsRoot, `${INCOMING_PREFIX}${crypto.randomUUID()}.png`);
    const isDrawn = await drawPage({ assetId, dialValues, screenshotPath, widthPx: PAGE_WIDTH_PX, heightPx: PAGE_HEIGHT_PX }).catch(() => false);
    const screenshot = isDrawn ? await fsp.readFile(screenshotPath).catch(() => null) : null;
    await fsp.rm(screenshotPath, { force: true }).catch(() => {});
    return screenshot;
  }

  function rememberPageDrawing(drawingKey: string, drawing: Promise<Buffer | null>): void {
    pageDrawingByKey.delete(drawingKey);
    pageDrawingByKey.set(drawingKey, drawing);
    const oldestKey = pageDrawingByKey.keys().next().value;
    if (pageDrawingByKey.size > MAX_REMEMBERED_PAGE_DRAWINGS && oldestKey !== undefined) pageDrawingByKey.delete(oldestKey);
  }

  async function pageDrawingOf(media: Pick<BoxMedia, 'kind' | 'asset' | 'mime'>, dialValues: Readonly<Record<string, DialValue>>): Promise<Buffer | null> {
    if (media.kind !== 'page' || !storedAs(media)) return null;
    const drawingKey = pageDrawingKeyOf(media.asset, dialValues);
    const drawing = pageDrawingByKey.get(drawingKey) ?? drawStoredPage(media.asset, dialValues);
    rememberPageDrawing(drawingKey, drawing);
    return drawing;
  }

  async function dataUriOf(media: PictureMedia, drawnWidth: number, drawnHeight: number): Promise<string | null> {
    const pictureSource = pictureSourceOf(media) ?? await pageDrawingOf(media, media.dialValues ?? {});
    if (!pictureSource) return null;
    const { default: sharp } = await import('sharp');
    const drawn = await sharp(pictureSource, { animated: false, autoOrient: true, limitInputPixels: MAX_INPUT_PIXELS })
      .resize(Math.max(1, Math.round(drawnWidth)), Math.max(1, Math.round(drawnHeight)), { fit: 'inside', withoutEnlargement: true })
      .png()
      .toBuffer()
      .catch(() => null);
    return drawn ? `data:image/png;base64,${drawn.toString('base64')}` : null;
  }

  return { loaded, has: (assetId) => storedByExtensionByAssetId.has(assetId), ingestFile, adoptIncoming, adoptPageBundle, pageBundleIdOf, reserveIncomingPath, hold, sweep, servableOf, servableMemberOf, memberPathsOf, mismatchOf, dataUriOf, readDocText, readDocTextStart };
}

export { ASSET_INPUT_CAP_BYTES, createWhiteboardAssetStore };
export type { WhiteboardAssetStore };
