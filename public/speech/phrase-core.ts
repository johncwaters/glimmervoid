import { SPEECH_SAMPLE_RATE_HZ } from '#shared/contracts/speech.ts';

const PHRASE_PAUSE_MS = 700;
const PHRASE_CAP_MS = 25_000;
const LEAD_IN_MS = 300;
const QUIETEST_SPEECH_LEVEL = 0.012;
const SPEECH_OVER_NOISE_RATIO = 3;
const NOISE_FLOOR_FALL = 0.2;
const NOISE_FLOOR_RISE = 0.0005;
const JUDGED_FRAME_MS = 20;
const WAV_HEADER_BYTES = 44;
const BYTES_PER_SAMPLE = 2;

interface PhraseCutter {
  push(samples: Float32Array): Float32Array | null;
  flush(): Float32Array | null;
}

const durationMsOf = (sampleCount: number) => sampleCount / SPEECH_SAMPLE_RATE_HZ * 1000;

export function joinSamples(chunks: readonly Float32Array[]): Float32Array {
  const joined = new Float32Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.length;
  }
  return joined;
}

export function createSpeechRateConverter(sourceRateHz: number): (samples: Float32Array) => Float32Array {
  const sourcePerSpeechSample = sourceRateHz / SPEECH_SAMPLE_RATE_HZ;
  let unusedSamples = new Float32Array(0);
  let readPosition = 0;
  return (samples) => {
    if (sourceRateHz === SPEECH_SAMPLE_RATE_HZ) return samples;
    const available = joinSamples([unusedSamples, samples]);
    const converted = new Float32Array(Math.max(0, Math.floor((available.length - readPosition) / sourcePerSpeechSample)));
    for (let index = 0; index < converted.length; index += 1) {
      const from = Math.floor(readPosition + index * sourcePerSpeechSample);
      const until = Math.max(from + 1, Math.floor(readPosition + (index + 1) * sourcePerSpeechSample));
      let sum = 0;
      for (let sourceIndex = from; sourceIndex < until; sourceIndex += 1) sum += available[sourceIndex] ?? 0;
      converted[index] = sum / (until - from);
    }
    const nextPosition = readPosition + converted.length * sourcePerSpeechSample;
    const usedSampleCount = Math.floor(nextPosition);
    unusedSamples = available.slice(usedSampleCount);
    readPosition = nextPosition - usedSampleCount;
    return converted;
  };
}

export function createPhraseCutter(): PhraseCutter {
  let chunks: Float32Array[] = [];
  let keptSampleCount = 0;
  let hasSpeech = false;
  let quietMs = 0;
  let noiseFloor: number | null = null;
  let frameSumOfSquares = 0;
  let frameSampleCount = 0;

  const takePhrase = (): Float32Array | null => {
    const phrase = hasSpeech ? joinSamples(chunks) : null;
    chunks = [];
    keptSampleCount = 0;
    hasSpeech = false;
    quietMs = 0;
    return phrase;
  };

  const dropOldLeadIn = () => {
    while (chunks.length > 1 && durationMsOf(keptSampleCount - (chunks[0]?.length ?? 0)) >= LEAD_IN_MS) {
      keptSampleCount -= chunks.shift()?.length ?? 0;
    }
  };

  const followNoise = (loudness: number): number => {
    const floorBefore = noiseFloor ?? loudness;
    const pull = loudness < floorBefore ? NOISE_FLOOR_FALL : NOISE_FLOOR_RISE;
    noiseFloor = floorBefore + (loudness - floorBefore) * pull;
    return floorBefore;
  };

  function judgeFrame(): Float32Array | null {
    const loudness = Math.sqrt(frameSumOfSquares / frameSampleCount);
    const frameMs = durationMsOf(frameSampleCount);
    frameSumOfSquares = 0;
    frameSampleCount = 0;
    const isSpeech = loudness > Math.max(QUIETEST_SPEECH_LEVEL, followNoise(loudness) * SPEECH_OVER_NOISE_RATIO);
    if (isSpeech) {
      hasSpeech = true;
      quietMs = 0;
    }
    if (!hasSpeech) {
      dropOldLeadIn();
      return null;
    }
    if (!isSpeech) quietMs += frameMs;
    const isPhraseOver = quietMs >= PHRASE_PAUSE_MS || durationMsOf(keptSampleCount) >= PHRASE_CAP_MS;
    return isPhraseOver ? takePhrase() : null;
  }

  function push(samples: Float32Array): Float32Array | null {
    if (samples.length === 0) return null;
    chunks.push(samples);
    keptSampleCount += samples.length;
    for (const sample of samples) frameSumOfSquares += sample * sample;
    frameSampleCount += samples.length;
    return durationMsOf(frameSampleCount) >= JUDGED_FRAME_MS ? judgeFrame() : null;
  }

  return { push, flush: takePhrase };
}

export function encodeSpeechWav(samples: Float32Array): Uint8Array<ArrayBuffer> {
  const dataBytes = samples.length * BYTES_PER_SAMPLE;
  const wav = new Uint8Array(WAV_HEADER_BYTES + dataBytes);
  const view = new DataView(wav.buffer);
  const writeTag = (offset: number, tag: string) => { for (let index = 0; index < tag.length; index += 1) view.setUint8(offset + index, tag.charCodeAt(index)); };
  writeTag(0, 'RIFF');
  view.setUint32(4, WAV_HEADER_BYTES - 8 + dataBytes, true);
  writeTag(8, 'WAVE');
  writeTag(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, SPEECH_SAMPLE_RATE_HZ, true);
  view.setUint32(28, SPEECH_SAMPLE_RATE_HZ * BYTES_PER_SAMPLE, true);
  view.setUint16(32, BYTES_PER_SAMPLE, true);
  view.setUint16(34, 16, true);
  writeTag(36, 'data');
  view.setUint32(40, dataBytes, true);
  for (let index = 0; index < samples.length; index += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[index] ?? 0));
    view.setInt16(WAV_HEADER_BYTES + index * BYTES_PER_SAMPLE, Math.round(clamped * 0x7fff), true);
  }
  return wav;
}
