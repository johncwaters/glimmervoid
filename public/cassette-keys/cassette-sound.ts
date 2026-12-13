interface Resonance { readonly hz: number; readonly level: number; readonly decayMs: number }
interface Knock { readonly atMs: number; readonly level: number; readonly scrapeLevel: number; readonly scrapeDecayMs: number; readonly resonances: readonly Resonance[] }

const PLASTIC_BOTTOM_OUT: readonly Knock[] = [
  { atMs: 0, level: 1, scrapeLevel: 0.5, scrapeDecayMs: 2.5, resonances: [{ hz: 185, level: 0.7, decayMs: 16 }, { hz: 430, level: 0.6, decayMs: 11 }, { hz: 1010, level: 0.35, decayMs: 6 }, { hz: 2240, level: 0.15, decayMs: 3 }] },
];
const CATCH_ENGAGING: readonly Knock[] = [
  { atMs: 0, level: 0.5, scrapeLevel: 0.7, scrapeDecayMs: 1.2, resonances: [{ hz: 1530, level: 0.4, decayMs: 4 }, { hz: 3170, level: 0.35, decayMs: 2.5 }] },
  { atMs: 14, level: 1, scrapeLevel: 0.5, scrapeDecayMs: 1.8, resonances: [{ hz: 260, level: 0.3, decayMs: 11 }, { hz: 690, level: 0.4, decayMs: 8 }, { hz: 1480, level: 0.55, decayMs: 6 }, { hz: 2890, level: 0.25, decayMs: 4 }] },
];
const SOUND_LENGTH_MS = 120;
const STRIKE_RISE_MS = 0.4;
const LATEST_START_MS = 60;

function knockSamples(knocks: readonly Knock[], peakLevel: number, sampleRate: number): Float32Array<ArrayBuffer> {
  const samples = new Float32Array(Math.ceil((sampleRate * SOUND_LENGTH_MS) / 1000));
  for (const knock of knocks) {
    const tuning = 0.97 + Math.random() * 0.06;
    let softenedNoise = 0;
    for (let i = Math.round((knock.atMs * sampleRate) / 1000); i < samples.length; i += 1) {
      const elapsedMs = (i * 1000) / sampleRate - knock.atMs;
      softenedNoise += (Math.random() * 2 - 1 - softenedNoise) * 0.45;
      const scrape = softenedNoise * knock.scrapeLevel * Math.exp(-elapsedMs / knock.scrapeDecayMs);
      const ring = knock.resonances.reduce((sum, { hz, level, decayMs }) => sum + level * Math.exp(-elapsedMs / decayMs) * Math.sin((2 * Math.PI * hz * tuning * elapsedMs) / 1000), 0);
      samples[i] += (scrape + ring) * knock.level * Math.min(1, elapsedMs / STRIKE_RISE_MS);
    }
  }
  const loudest = samples.reduce((peak, sample) => Math.max(peak, Math.abs(sample)), 0);
  return samples.map((sample) => (sample * peakLevel) / loudest);
}

const keyDownSamples = (sampleRate: number) => knockSamples(PLASTIC_BOTTOM_OUT, 0.45, sampleRate);
const keyLockSamples = (sampleRate: number) => knockSamples(CATCH_ENGAGING, 0.6, sampleRate);

let sharedAudioContext: AudioContext | null = null;

function keyAudioContext(): AudioContext {
  sharedAudioContext ??= new AudioContext({ latencyHint: 'interactive' });
  return sharedAudioContext;
}

async function play(samplesAt: (sampleRate: number) => Float32Array<ArrayBuffer>, delayMs: number): Promise<void> {
  const audioContext = keyAudioContext();
  const askedAtMs = performance.now();
  if (audioContext.state !== 'running') await audioContext.resume();
  if (performance.now() - askedAtMs > LATEST_START_MS) return;
  const samples = samplesAt(audioContext.sampleRate);
  const buffer = audioContext.createBuffer(1, samples.length, audioContext.sampleRate);
  buffer.copyToChannel(samples, 0);
  const source = new AudioBufferSourceNode(audioContext, { buffer });
  source.connect(audioContext.destination);
  source.start(audioContext.currentTime + delayMs / 1000);
}

export function playKeyDown(): void {
  play(keyDownSamples, 0).catch(() => {});
}

export function playKeyLock(): void {
  play(keyLockSamples, 25).catch(() => {});
}

async function resumeKeyAudio(): Promise<void> {
  await keyAudioContext().resume();
}

export function unlockKeySound(): void {
  resumeKeyAudio().catch(() => {});
}
