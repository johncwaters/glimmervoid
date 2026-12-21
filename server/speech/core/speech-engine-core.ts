import path from 'node:path';
import type { WhisperModel } from '../../../shared/contracts/speech.ts';
import { SPEECH_SAMPLE_RATE_HZ } from '../../../shared/contracts/speech.ts';
import { decideOriginAllowed } from '../../core/origin-policy.ts';
import type { RequestTrust } from '../../core/request-trust.ts';

interface PinnedFile {
  url: string;
  bytes: number;
  sha256: string;
}

interface EngineArchive extends PinnedFile {
  archiveName: string;
  serverPathInArchive: string;
}

interface SpeechCatalog {
  engineFolderName: string;
  engineArchiveFor(platform: string, arch: string): EngineArchive | null;
  modelFileFor(model: WhisperModel): PinnedFile;
}

const WHISPER_RELEASE_TAG = 'b5907';
const WHISPER_RELEASE_URL = `https://github.com/ggml-org/whisper.cpp/releases/download/${WHISPER_RELEASE_TAG}`;
const WHISPER_MODEL_REPO_COMMIT = '5359861c739e955e79d9a303bcbc70fb988958b1';
const WHISPER_MODEL_URL = `https://huggingface.co/ggerganov/whisper.cpp/resolve/${WHISPER_MODEL_REPO_COMMIT}`;
const WHISPER_SERVER_PROGRAM = 'whisper-server';
const RIFF_HEADER_BYTES = 12;
const CHUNK_HEADER_BYTES = 8;
const FORMAT_CHUNK_BYTES = 16;
const PCM_FORMAT_CODE = 1;
const PIN_PREFIX_LENGTH = 16;
const NON_SPEECH_MARK = /\[[^\]]*\]|\([^)]*\)/g;

const ENGINE_ARCHIVE_BY_TARGET: Readonly<Record<string, Omit<EngineArchive, 'url'>>> = {
  'linux-x64': { archiveName: 'whisper-bin-ubuntu-x64.tar.gz', bytes: 10_413_708, sha256: 'a6199027fe5b4239c84171d2bca4c0ff44ec86a515494d5a39b237b212d429bd', serverPathInArchive: 'whisper-bin-ubuntu-x64/whisper-server' },
  'linux-arm64': { archiveName: 'whisper-bin-ubuntu-arm64.tar.gz', bytes: 4_623_550, sha256: 'da2e86ac058e1db0281167355428665b82c0d92e4506d186a3894bec55ceefef', serverPathInArchive: 'whisper-bin-ubuntu-arm64/whisper-server' },
  'win32-x64': { archiveName: 'whisper-bin-x64.zip', bytes: 9_168_428, sha256: 'ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b', serverPathInArchive: 'Release/whisper-server.exe' },
  'win32-arm64': { archiveName: 'whisper-bin-win-cpu-arm64.zip', bytes: 4_379_517, sha256: '4e522946827dcbc517d3cd7ee8d6cfe760e8143076924ac8513622694aa3ccfd', serverPathInArchive: 'Release/whisper-server.exe' },
};

const MODEL_PIN_BY_NAME: Readonly<Record<WhisperModel, Omit<PinnedFile, 'url'>>> = {
  'tiny.en': { bytes: 77_704_715, sha256: '921e4cf8686fdd993dcd081a5da5b6c365bfde1162e72b08d75ac75289920b1f' },
  'base.en': { bytes: 147_964_211, sha256: 'a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002' },
  'small.en': { bytes: 487_614_201, sha256: 'c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d' },
  base: { bytes: 147_951_465, sha256: '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe' },
  small: { bytes: 487_601_967, sha256: '1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b' },
  'large-v3-turbo-q5_0': { bytes: 574_041_195, sha256: '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2' },
};

function upstreamModelFileNameOf(model: WhisperModel): string {
  return `ggml-${model}.bin`;
}

function storedFileNameOf(pinned: PinnedFile): string {
  return `${pinned.sha256.slice(0, PIN_PREFIX_LENGTH)}-${path.posix.basename(new URL(pinned.url).pathname)}`;
}

const WHISPER_CATALOG: SpeechCatalog = {
  engineFolderName: `whisper-${WHISPER_RELEASE_TAG}`,
  engineArchiveFor(platform, arch) {
    const archive = ENGINE_ARCHIVE_BY_TARGET[`${platform}-${arch}`];
    return archive ? { ...archive, url: `${WHISPER_RELEASE_URL}/${archive.archiveName}` } : null;
  },
  modelFileFor(model) {
    return { ...MODEL_PIN_BY_NAME[model], url: `${WHISPER_MODEL_URL}/${upstreamModelFileNameOf(model)}` };
  },
};

function serverArgsFor({ weightsPath, port, requestPath, threadCount }: { weightsPath: string; port: number; requestPath: string; threadCount: number }): string[] {
  return ['-m', weightsPath, '--host', '127.0.0.1', '--port', String(port), '--request-path', requestPath, '--threads', String(threadCount), '--no-timestamps', '--suppress-nst'];
}

function isSpeechFormat(chunk: DataView): boolean {
  if (chunk.byteLength < FORMAT_CHUNK_BYTES) return false;
  const isMonoPcm = chunk.getUint16(0, true) === PCM_FORMAT_CODE && chunk.getUint16(2, true) === 1;
  return isMonoPcm && chunk.getUint32(4, true) === SPEECH_SAMPLE_RATE_HZ && chunk.getUint16(14, true) === 16;
}

function isSpeechWav(wav: Uint8Array): boolean {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const tagAt = (offset: number) => String.fromCharCode(view.getUint8(offset), view.getUint8(offset + 1), view.getUint8(offset + 2), view.getUint8(offset + 3));
  if (wav.byteLength < RIFF_HEADER_BYTES || tagAt(0) !== 'RIFF' || tagAt(8) !== 'WAVE') return false;
  let hasSpeechFormat = false;
  let chunkStart = RIFF_HEADER_BYTES;
  while (chunkStart + CHUNK_HEADER_BYTES <= wav.byteLength) {
    const chunkBytes = view.getUint32(chunkStart + 4, true);
    const bodyStart = chunkStart + CHUNK_HEADER_BYTES;
    const tag = tagAt(chunkStart);
    if (tag === 'data') return hasSpeechFormat && chunkBytes > 0 && bodyStart + chunkBytes <= wav.byteLength;
    if (bodyStart + chunkBytes > wav.byteLength) return false;
    if (tag === 'fmt ') hasSpeechFormat = isSpeechFormat(new DataView(wav.buffer, wav.byteOffset + bodyStart, chunkBytes));
    chunkStart = bodyStart + chunkBytes + (chunkBytes % 2);
  }
  return false;
}

function spokenTextOf(engineText: string): string {
  return engineText.replace(NON_SPEECH_MARK, ' ').replace(/\s+/g, ' ').trim();
}

function speechLanguageOf(header: unknown): string {
  return typeof header === 'string' && /^[a-z]{2,3}$/.test(header) ? header : 'auto';
}

type SpeechRequestVerdict = { ok: true } | { ok: false; status: number; error: string };

function decideSpeechRequest({ trust, origin, allowedOrigins, listenerPorts, isTokenOk }: {
  trust: RequestTrust;
  origin: string | undefined;
  allowedOrigins: string[];
  listenerPorts: number[];
  isTokenOk: boolean;
}): SpeechRequestVerdict {
  if (!decideOriginAllowed(origin, allowedOrigins, { listenerPorts, requireOrigin: true })) return { ok: false, status: 403, error: 'origin not allowed' };
  if (trust === 'local' && !isTokenOk) return { ok: false, status: 403, error: 'page token required' };
  return { ok: true };
}

export { WHISPER_CATALOG, WHISPER_SERVER_PROGRAM, decideSpeechRequest, isSpeechWav, serverArgsFor, speechLanguageOf, spokenTextOf, storedFileNameOf };
export type { PinnedFile, SpeechCatalog };
