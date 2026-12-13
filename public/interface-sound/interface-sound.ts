import { isInterfaceSoundsEnabled } from '../ui-prefs.ts';

const TAKE_URLS_BY_SOUND = {
  keyDown: [new URL('./key-down-1.wav', import.meta.url).href, new URL('./key-down-2.wav', import.meta.url).href],
  keyLock: [new URL('./key-lock-1.wav', import.meta.url).href, new URL('./key-lock-2.wav', import.meta.url).href],
  doorClose: [new URL('./door-close.wav', import.meta.url).href],
  doorOpen: [new URL('./door-open.wav', import.meta.url).href],
  switchOn: [new URL('./switch-on.wav', import.meta.url).href],
  switchOff: [new URL('./switch-off.wav', import.meta.url).href],
  nextSession: [new URL('./next-session.wav', import.meta.url).href],
} as const;
const TAKE_SAMPLE_RATE = 24_000;
const SOUND_VOLUME = 0.05;
const LOCK_DELAY_MS = 25;
const LATEST_START_MS = 60;
const FAST_PRESS_GAP_MS = 100;
const CALM_PRESS_GAP_MS = 500;
const FAST_PRESS_LEVEL = 0.6;

type InterfaceSound = keyof typeof TAKE_URLS_BY_SOUND;

const takesBySound = new Map<InterfaceSound, readonly AudioBuffer[]>();
let sharedAudioContext: AudioContext | null = null;
let loadingTakes: Promise<void> | null = null;
let lastPressAtMs = Number.NEGATIVE_INFINITY;
let pressLevel = 1;

function soundAudioContext(): AudioContext {
  sharedAudioContext ??= new AudioContext({ latencyHint: 'interactive' });
  return sharedAudioContext;
}

async function fetchTake(takeUrl: string): Promise<AudioBuffer> {
  const response = await fetch(takeUrl, { priority: 'low' });
  if (!response.ok) throw new Error(`interface sound ${takeUrl} answered ${response.status}`);
  return new OfflineAudioContext(1, 1, TAKE_SAMPLE_RATE).decodeAudioData(await response.arrayBuffer());
}

async function fetchAllTakes(): Promise<void> {
  await Promise.all((Object.keys(TAKE_URLS_BY_SOUND) as InterfaceSound[]).map(async (sound) => {
    takesBySound.set(sound, await Promise.all(TAKE_URLS_BY_SOUND[sound].map(fetchTake)));
  }));
}

function loadTakes(): Promise<void> {
  loadingTakes ??= fetchAllTakes().catch((error: unknown) => {
    loadingTakes = null;
    throw error;
  });
  return loadingTakes;
}

function levelAfterPressGap(pressGapMs: number): number {
  const calmness = (pressGapMs - FAST_PRESS_GAP_MS) / (CALM_PRESS_GAP_MS - FAST_PRESS_GAP_MS);
  return FAST_PRESS_LEVEL + (1 - FAST_PRESS_LEVEL) * Math.min(1, Math.max(0, calmness));
}

function notePress(): void {
  const pressedAtMs = performance.now();
  pressLevel = levelAfterPressGap(pressedAtMs - lastPressAtMs);
  lastPressAtMs = pressedAtMs;
}

async function play(sound: InterfaceSound, delayMs: number): Promise<void> {
  const audioContext = soundAudioContext();
  const gain = SOUND_VOLUME * pressLevel;
  const askedAtMs = performance.now();
  const resuming = audioContext.state === 'running' ? undefined : audioContext.resume();
  await Promise.all([loadTakes(), resuming]);
  if (performance.now() - askedAtMs > LATEST_START_MS) return;
  const takes = takesBySound.get(sound) ?? [];
  const buffer = takes[Math.floor(Math.random() * takes.length)];
  const source = new AudioBufferSourceNode(audioContext, { buffer, playbackRate: 0.97 + Math.random() * 0.06 });
  source.connect(new GainNode(audioContext, { gain })).connect(audioContext.destination);
  source.start(audioContext.currentTime + delayMs / 1000);
}

export function loadInterfaceSounds(): void {
  if (!isInterfaceSoundsEnabled()) return;
  loadTakes().catch(() => {});
}

export function playInterfaceSound(sound: InterfaceSound): void {
  if (!isInterfaceSoundsEnabled()) return;
  if (sound === 'keyLock') {
    play(sound, LOCK_DELAY_MS).catch(() => {});
    return;
  }
  notePress();
  play(sound, 0).catch(() => {});
}

async function resumeSoundAudio(): Promise<void> {
  await soundAudioContext().resume();
}

export function unlockInterfaceSound(): void {
  if (!isInterfaceSoundsEnabled()) return;
  resumeSoundAudio().catch(() => {});
}
