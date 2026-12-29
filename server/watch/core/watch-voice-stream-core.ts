import { SPEECH_PHRASE_CAP_BYTES, SPEECH_SAMPLE_RATE_HZ } from '../../../shared/contracts/speech.ts';
import { errorMessage } from '../../../shared/text.ts';
import { MAX_WATCH_VOICE_DURATION_SECS, sanitizeWatchAscii } from './watch-bridge-core.ts';

export const MAX_VOICE_DURATION_SECS = MAX_WATCH_VOICE_DURATION_SECS;
export const MAX_VOICE_TOTAL_BYTES = (MAX_WATCH_VOICE_DURATION_SECS + 10) * SPEECH_SAMPLE_RATE_HZ * 2;
export const SEGMENT_HARD_BYTES = 800_000;
export const MIN_VOICE_PCM_BYTES = 1600;
export const MIN_SPEECH_CENTERED_PEAK = 256;
export const VOICE_PREVIEW_CHARS = 128;

const WAV_HEADER_BYTES = 44;
const PARTIAL_MIN_BYTES = 32_000;
const PARTIAL_STEP_BYTES = 48_000;
const PARTIAL_WINDOW_BYTES = 160_000;
const PARTIAL_MIN_SPEECH_PEAK = 550;
const MAX_SEGMENT_TRANSCRIPT_CHARS = 1024;

if (WAV_HEADER_BYTES + SEGMENT_HARD_BYTES > SPEECH_PHRASE_CAP_BYTES) {
  throw new Error('SEGMENT_HARD_BYTES exceeds SPEECH_PHRASE_CAP_BYTES');
}

type VoiceSessionLifecycle = 'streaming' | 'finishing' | 'done' | 'aborted';

export interface PcmSampleStats {
  peak: number;
  centeredPeak: number;
  rms: number;
  sampleCount: number;
}

interface SampleStatsAccumulator {
  peak: number;
  minSample: number;
  maxSample: number;
  sum: number;
  sumSq: number;
  sampleCount: number;
  hasCarryByte: boolean;
  carryByte: number;
}

interface PcmAccumulator {
  append(chunk: Buffer): boolean;
  byteLength(): number;
  remainingBytes(): number;
  snapshotStats(): PcmSampleStats;
  snapshotTrailingStats(windowBytes: number): PcmSampleStats;
  sliceTrailingWav(windowBytes: number): Buffer;
  finalizeWav(): Buffer;
}

export function tailPreview(text: string, maxChars: number = VOICE_PREVIEW_CHARS): string {
  const cleaned = sanitizeWatchAscii(text, 65_535).replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxChars) return cleaned;
  const slice = cleaned.slice(-(maxChars - 3));
  const firstSpace = slice.indexOf(' ');
  const trimmed = firstSpace > 0 && firstSpace <= 16 ? slice.slice(firstSpace + 1) : slice;
  return `...${trimmed}`;
}

function writeWavHeader(buffer: Buffer, pcmByteLength: number): void {
  const byteRate = SPEECH_SAMPLE_RATE_HZ * 2;
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + pcmByteLength, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(SPEECH_SAMPLE_RATE_HZ, 24);
  buffer.writeUInt32LE(byteRate, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(pcmByteLength, 40);
}

function createStatsAccumulator(): SampleStatsAccumulator {
  return {
    peak: 0,
    minSample: 32767,
    maxSample: -32768,
    sum: 0,
    sumSq: 0,
    sampleCount: 0,
    hasCarryByte: false,
    carryByte: 0,
  };
}

function recordSample(state: SampleStatsAccumulator, sample: number): void {
  state.sampleCount += 1;
  if (sample < state.minSample) state.minSample = sample;
  if (sample > state.maxSample) state.maxSample = sample;
  const magnitude = Math.abs(sample);
  if (magnitude > state.peak) state.peak = magnitude;
  state.sum += sample;
  state.sumSq += sample * sample;
}

function appendSamples(state: SampleStatsAccumulator, chunk: Buffer): void {
  let offset = 0;
  if (state.hasCarryByte && chunk.length > 0) {
    const unsigned = (chunk[0] << 8) | state.carryByte;
    recordSample(state, unsigned >= 32768 ? unsigned - 65536 : unsigned);
    state.hasCarryByte = false;
    offset = 1;
  }
  while (offset + 1 < chunk.length) {
    recordSample(state, chunk.readInt16LE(offset));
    offset += 2;
  }
  if (offset < chunk.length) {
    state.hasCarryByte = true;
    state.carryByte = chunk[offset];
  }
}

function snapshotStatsOf(state: SampleStatsAccumulator): PcmSampleStats {
  const count = state.sampleCount;
  if (count === 0) return { peak: 0, centeredPeak: 0, rms: 0, sampleCount: 0 };
  const rms = Math.round(Math.sqrt(state.sumSq / count));
  const dcOffset = Math.round(state.sum / count);
  const centeredPeak = Math.max(Math.abs(state.minSample - dcOffset), Math.abs(state.maxSample - dcOffset));
  return { peak: state.peak, centeredPeak, rms, sampleCount: count };
}

export function createPcmAccumulator(maxBytes: number): PcmAccumulator {
  const flatWav = Buffer.allocUnsafe(WAV_HEADER_BYTES + maxBytes);
  const stats = createStatsAccumulator();
  let pcmBytes = 0;

  return {
    append(chunk: Buffer): boolean {
      if (pcmBytes + chunk.length > maxBytes) return false;
      chunk.copy(flatWav, WAV_HEADER_BYTES + pcmBytes);
      pcmBytes += chunk.length;
      appendSamples(stats, chunk);
      return true;
    },
    byteLength: () => pcmBytes,
    remainingBytes: () => maxBytes - pcmBytes,
    snapshotStats: () => snapshotStatsOf(stats),
    snapshotTrailingStats(windowBytes: number): PcmSampleStats {
      const evenBytes = pcmBytes & ~1;
      const sliceLength = Math.min(evenBytes, windowBytes & ~1);
      const trailing = createStatsAccumulator();
      appendSamples(trailing, flatWav.subarray(WAV_HEADER_BYTES + evenBytes - sliceLength, WAV_HEADER_BYTES + evenBytes));
      return snapshotStatsOf(trailing);
    },
    sliceTrailingWav(windowBytes: number): Buffer {
      const evenBytes = pcmBytes & ~1;
      const sliceLength = Math.min(evenBytes, windowBytes & ~1);
      const output = Buffer.allocUnsafe(WAV_HEADER_BYTES + sliceLength);
      writeWavHeader(output, sliceLength);
      flatWav.copy(output, WAV_HEADER_BYTES, WAV_HEADER_BYTES + evenBytes - sliceLength, WAV_HEADER_BYTES + evenBytes);
      return output;
    },
    finalizeWav(): Buffer {
      const evenBytes = pcmBytes & ~1;
      writeWavHeader(flatWav, evenBytes);
      return flatWav.subarray(0, WAV_HEADER_BYTES + evenBytes);
    },
  };
}

function joinTranscripts(parts: readonly string[]): string {
  return parts.map((segment) => segment.trim()).filter((segment) => segment.length > 0).join(' ');
}

interface SegmentedVoiceSessionOptions {
  transcribeSegment: (wav: Uint8Array, stats: PcmSampleStats) => Promise<string>;
  transcribePartial?: (wav: Uint8Array) => Promise<string>;
  onPartial?: (preview: string) => void;
  onFatalError?: (error: Error) => void;
  onBackpressureChange?: (isBackpressured: boolean) => void;
  segmentHardBytes?: number;
  maxTotalBytes?: number;
}

interface VoiceCaptureSummary {
  transcript: string;
  totalBytes: number;
  segmentCount: number;
}

export interface SegmentedVoiceSession {
  append(chunk: Buffer): boolean;
  byteLength(): number;
  lifecycle(): VoiceSessionLifecycle;
  fatalError(): Error | null;
  cancel(): void;
  finish(): Promise<VoiceCaptureSummary>;
  abort(): Promise<void>;
}

interface VoiceSessionState {
  options: SegmentedVoiceSessionOptions;
  segmentHardBytes: number;
  maxTotalBytes: number;
  lifecycle: VoiceSessionLifecycle;
  active: PcmAccumulator;
  totalBytes: number;
  segmentCount: number;
  pendingSegments: number;
  commitChain: Promise<void>;
  commitError: Error | null;
  committedSegments: string[];
  isPartialRunning: boolean;
  partialPromise: Promise<void> | null;
  bytesSincePartial: number;
  lastSentPreview: string;
}

function isSessionAborted(session: VoiceSessionState): boolean {
  return session.lifecycle === 'aborted';
}

function emitSessionPreview(session: VoiceSessionState, fullText: string): void {
  if (!session.options.onPartial || session.lifecycle !== 'streaming' || session.commitError !== null) return;
  const preview = tailPreview(fullText, VOICE_PREVIEW_CHARS);
  if (preview.length > 0 && preview !== session.lastSentPreview) {
    session.lastSentPreview = preview;
    session.options.onPartial(preview);
  }
}

function queueVoiceSegment(session: VoiceSessionState, sealed: PcmAccumulator): void {
  session.segmentCount += 1;
  session.pendingSegments += 1;
  if (session.pendingSegments === 1) session.options.onBackpressureChange?.(true);
  const wav = sealed.finalizeWav();
  const stats = sealed.snapshotStats();
  session.commitChain = session.commitChain.then(async () => {
    try {
      if (isSessionAborted(session) || session.commitError !== null) return;
      const text = sanitizeWatchAscii(await session.options.transcribeSegment(wav, stats), MAX_SEGMENT_TRANSCRIPT_CHARS);
      if (isSessionAborted(session)) return;
      if (text.length > 0) {
        session.committedSegments.push(text);
        emitSessionPreview(session, joinTranscripts(session.committedSegments));
      }
    } catch (error) {
      if (isSessionAborted(session)) return;
      session.commitError = error instanceof Error ? error : new Error(errorMessage(error));
      session.options.onFatalError?.(session.commitError);
    } finally {
      session.pendingSegments = Math.max(0, session.pendingSegments - 1);
      if (session.pendingSegments === 0) session.options.onBackpressureChange?.(false);
    }
  });
}

function maybeRunPartial(session: VoiceSessionState): void {
  if (!session.options.onPartial || !session.options.transcribePartial) return;
  if (session.lifecycle !== 'streaming' || session.isPartialRunning) return;
  if (session.active.byteLength() < PARTIAL_MIN_BYTES || session.bytesSincePartial < PARTIAL_STEP_BYTES) return;
  if (session.active.snapshotTrailingStats(PARTIAL_WINDOW_BYTES).centeredPeak < PARTIAL_MIN_SPEECH_PEAK) return;
  session.bytesSincePartial = 0;
  session.isPartialRunning = true;
  const trailingWav = session.active.sliceTrailingWav(PARTIAL_WINDOW_BYTES);
  const runPartial = async (): Promise<void> => {
    try {
      const rawPartial = await session.options.transcribePartial?.(trailingWav);
      const cleaned = sanitizeWatchAscii(rawPartial ?? '', MAX_SEGMENT_TRANSCRIPT_CHARS);
      if (cleaned.length > 0) emitSessionPreview(session, joinTranscripts([...session.committedSegments, cleaned]));
    } catch {
      return;
    } finally {
      session.isPartialRunning = false;
    }
  };
  session.partialPromise = runPartial();
}

function appendToVoiceSession(session: VoiceSessionState, chunk: Buffer): boolean {
  if (session.lifecycle !== 'streaming' || session.commitError !== null) return false;
  if (session.totalBytes + chunk.length > session.maxTotalBytes) return false;
  let offset = 0;
  while (offset < chunk.length) {
    const take = Math.min(chunk.length - offset, session.active.remainingBytes());
    const slice = chunk.subarray(offset, offset + take);
    if (!session.active.append(slice)) return false;
    session.totalBytes += take;
    session.bytesSincePartial += take;
    offset += take;
    if (session.active.remainingBytes() === 0) {
      const sealed = session.active;
      session.active = createPcmAccumulator(session.segmentHardBytes);
      session.bytesSincePartial = 0;
      queueVoiceSegment(session, sealed);
    }
  }
  maybeRunPartial(session);
  return true;
}

export function createSegmentedVoiceSession(options: SegmentedVoiceSessionOptions): SegmentedVoiceSession {
  const segmentHardBytes = Math.min(options.segmentHardBytes ?? SEGMENT_HARD_BYTES, SEGMENT_HARD_BYTES);
  const session: VoiceSessionState = {
    options,
    segmentHardBytes,
    maxTotalBytes: options.maxTotalBytes ?? MAX_VOICE_TOTAL_BYTES,
    lifecycle: 'streaming',
    active: createPcmAccumulator(segmentHardBytes),
    totalBytes: 0,
    segmentCount: 0,
    pendingSegments: 0,
    commitChain: Promise.resolve(),
    commitError: null,
    committedSegments: [],
    isPartialRunning: false,
    partialPromise: null,
    bytesSincePartial: 0,
    lastSentPreview: '',
  };

  async function finish(): Promise<VoiceCaptureSummary> {
    if (session.lifecycle !== 'streaming') {
      return { transcript: '', totalBytes: session.totalBytes, segmentCount: session.segmentCount };
    }
    session.lifecycle = 'finishing';
    if (session.active.byteLength() >= MIN_VOICE_PCM_BYTES) {
      queueVoiceSegment(session, session.active);
      session.active = createPcmAccumulator(0);
    }
    await session.partialPromise;
    await session.commitChain;
    if (session.commitError !== null) {
      session.lifecycle = 'aborted';
      throw session.commitError;
    }
    session.lifecycle = 'done';
    return { transcript: joinTranscripts(session.committedSegments), totalBytes: session.totalBytes, segmentCount: session.segmentCount };
  }

  function cancel(): void {
    session.lifecycle = 'aborted';
    session.active = createPcmAccumulator(0);
    session.committedSegments = [];
  }

  async function abort(): Promise<void> {
    cancel();
    await session.partialPromise;
    await session.commitChain;
  }

  return {
    append: (chunk) => appendToVoiceSession(session, chunk),
    byteLength: () => session.totalBytes,
    lifecycle: () => session.lifecycle,
    fatalError: () => session.commitError,
    cancel,
    finish,
    abort,
  };
}
