import type { TerminalPrompt } from '#shared/contracts/terminal-prompt.ts';

export type Pose = 'palm' | 'pinch' | 'fist' | 'thumb-up' | 'thumb-down';

export type WaitingPrompt = TerminalPrompt | 'by-hand';

export type TerminalQuestion = Extract<TerminalPrompt, { kind: 'question' }>;

export type FingerBend = 'straight' | 'folded' | 'unsure';

export interface HandMeasures {
  bends: readonly FingerBend[];
  fingerReaches: readonly number[];
  thumbReach: number;
  fistThumbGap: number;
  fingertipGap: number;
}

export interface PicturePoint {
  x: number;
  y: number;
}

export interface HandSighting {
  handedness?: string;
  measures: HandMeasures;
  points: readonly PicturePoint[];
  pose: Pose | null;
  isRaised: boolean;
  wristTiltRadians: number;
  areThumbAndIndexApart: boolean;
  x: number;
  y: number;
  palmWidth: number;
  handUnit: number;
}

export interface HandReading {
  hand: HandSighting | null;
  otherHands: readonly HandSighting[];
  atMs: number;
  readMs: number;
  frameWidth: number;
  frameHeight: number;
}

export interface CameraReading extends Omit<HandReading, 'hand' | 'otherHands'> {
  hands: readonly HandSighting[];
}

export type CameraTrouble = 'insecure-address' | 'camera-blocked' | 'camera-missing' | 'camera-busy' | 'model-failed';

export interface HandCameraEvents {
  ready(stream: MediaStream): void;
  read(reading: CameraReading): void;
  chosenCameraEnded(): void;
  trouble(trouble: CameraTrouble): void;
}

export interface HandCamera {
  setFramesPerSecond(framesPerSecond: number): void;
  stop(): void;
}

export type SpeechPackOutcome = 'ready' | 'failed' | 'unsupported' | 'language-unsupported';

export type DictationTrouble = 'unsupported' | 'pack-missing' | 'pack-downloading' | 'language-unsupported' | 'microphone-blocked' | 'microphone-missing' | 'speech-failed' | 'engine-missing' | 'engine-failed' | 'session-asking' | 'session-gone' | 'session-starting' | 'terminal-reconnecting';

export type PromptTrouble = DictationTrouble | 'no-session-open' | 'session-left';

export interface DictationOutcome {
  trouble: DictationTrouble | null;
  transcript: string;
}

export interface DictationEvents {
  heard(transcript: string): void;
  ended(outcome: DictationOutcome): void;
}

export interface Dictation {
  finish(): void;
  discard(): void;
}
