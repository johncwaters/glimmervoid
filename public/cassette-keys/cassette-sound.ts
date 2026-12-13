const KEY_DOWN_TAKE_URLS = [new URL('./key-down-1.wav', import.meta.url).href, new URL('./key-down-2.wav', import.meta.url).href];
const KEY_LOCK_TAKE_URLS = [new URL('./key-lock-1.wav', import.meta.url).href, new URL('./key-lock-2.wav', import.meta.url).href];
const TAKE_SAMPLE_RATE = 24_000;
const KEY_VOLUME = 0.1;
const LOCK_DELAY_MS = 25;
const LATEST_START_MS = 60;

interface KeyTakes { readonly down: readonly AudioBuffer[]; readonly lock: readonly AudioBuffer[] }

let sharedAudioContext: AudioContext | null = null;
let loadingTakes: Promise<KeyTakes> | null = null;

function keyAudioContext(): AudioContext {
  sharedAudioContext ??= new AudioContext({ latencyHint: 'interactive' });
  return sharedAudioContext;
}

async function fetchTake(takeUrl: string): Promise<AudioBuffer> {
  const response = await fetch(takeUrl, { priority: 'low' });
  if (!response.ok) throw new Error(`key sound ${takeUrl} answered ${response.status}`);
  return new OfflineAudioContext(1, 1, TAKE_SAMPLE_RATE).decodeAudioData(await response.arrayBuffer());
}

async function fetchKeyTakes(): Promise<KeyTakes> {
  const [down, lock] = await Promise.all([KEY_DOWN_TAKE_URLS, KEY_LOCK_TAKE_URLS].map((takeUrls) => Promise.all(takeUrls.map(fetchTake))));
  return { down, lock };
}

function keyTakes(): Promise<KeyTakes> {
  loadingTakes ??= fetchKeyTakes().catch((error: unknown) => {
    loadingTakes = null;
    throw error;
  });
  return loadingTakes;
}

async function play(keyMove: keyof KeyTakes, delayMs: number): Promise<void> {
  const audioContext = keyAudioContext();
  const askedAtMs = performance.now();
  const resuming = audioContext.state === 'running' ? undefined : audioContext.resume();
  const [takes] = await Promise.all([keyTakes(), resuming]);
  if (performance.now() - askedAtMs > LATEST_START_MS) return;
  const matchingTakes = takes[keyMove];
  const buffer = matchingTakes[Math.floor(Math.random() * matchingTakes.length)];
  const source = new AudioBufferSourceNode(audioContext, { buffer, playbackRate: 0.97 + Math.random() * 0.06 });
  source.connect(new GainNode(audioContext, { gain: KEY_VOLUME })).connect(audioContext.destination);
  source.start(audioContext.currentTime + delayMs / 1000);
}

export function loadKeySounds(): void {
  keyTakes().catch(() => {});
}

export function playKeyDown(): void {
  play('down', 0).catch(() => {});
}

export function playKeyLock(): void {
  play('lock', LOCK_DELAY_MS).catch(() => {});
}

async function resumeKeyAudio(): Promise<void> {
  await keyAudioContext().resume();
}

export function unlockKeySound(): void {
  resumeKeyAudio().catch(() => {});
}
