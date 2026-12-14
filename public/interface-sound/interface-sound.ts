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
const LATEST_START_MS = 150;
const FAST_PRESS_GAP_MS = 100;
const CALM_PRESS_GAP_MS = 500;
const FAST_PRESS_LEVEL = 0.6;
const CHROMIUM_SILENT_SPEAKER_RELEASE_MS = 30_000;
const SPEAKER_IDLE_MS = CHROMIUM_SILENT_SPEAKER_RELEASE_MS - 10_000;

type InterfaceSound = keyof typeof TAKE_URLS_BY_SOUND;

const takesBySound = new Map<InterfaceSound, readonly AudioBuffer[]>();
let sharedAudioContext: AudioContext | null = null;
let loadingTakes: Promise<void> | null = null;
let lastPressAtMs = Number.NEGATIVE_INFINITY;
let pressLevel = 1;
let speakerIdleTimer = 0;

function soundAudioContext(): AudioContext {
  sharedAudioContext ??= new AudioContext({ latencyHint: 'interactive' });
  return sharedAudioContext;
}

function releaseSpeaker(): void {
  soundAudioContext().suspend().catch(() => {});
}

function releaseSpeakerAfterSilence(): void {
  window.clearTimeout(speakerIdleTimer);
  speakerIdleTimer = window.setTimeout(releaseSpeaker, SPEAKER_IDLE_MS);
}

async function openSpeaker(): Promise<void> {
  const audioContext = soundAudioContext();
  if (audioContext.state !== 'running') releaseSpeakerAfterSilence();
  await audioContext.resume();
}

export function openSpeakerAhead(): void {
  if (!isInterfaceSoundsEnabled() || !navigator.userActivation?.hasBeenActive) return;
  openSpeaker().catch(() => {});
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

function startTake(sound: InterfaceSound, delayMs: number, gain: number): void {
  const audioContext = soundAudioContext();
  const takes = takesBySound.get(sound) ?? [];
  const buffer = takes[Math.floor(Math.random() * takes.length)];
  const source = new AudioBufferSourceNode(audioContext, { buffer, playbackRate: 0.97 + Math.random() * 0.06 });
  source.connect(new GainNode(audioContext, { gain })).connect(audioContext.destination);
  const queuedAtSeconds = audioContext.currentTime;
  source.start(queuedAtSeconds + delayMs / 1000);
  releaseSpeakerAfterSilence();
  window.setTimeout(() => {
    const isSpeakerStillClosed = audioContext.currentTime === queuedAtSeconds;
    if (isSpeakerStillClosed) source.disconnect();
  }, LATEST_START_MS);
}

async function play(sound: InterfaceSound, delayMs: number): Promise<void> {
  const gain = SOUND_VOLUME * pressLevel;
  const askedAtMs = performance.now();
  openSpeaker().catch(() => {});
  if (!takesBySound.has(sound)) await loadTakes();
  if (performance.now() - askedAtMs > LATEST_START_MS) return;
  startTake(sound, delayMs, gain);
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

export function unlockInterfaceSound(): void {
  if (!isInterfaceSoundsEnabled()) return;
  openSpeaker().catch(() => {});
}
