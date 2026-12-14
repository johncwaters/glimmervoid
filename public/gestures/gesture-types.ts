import type { TerminalPrompt } from '#shared/contracts/terminal-prompt.ts';

export type Pose = 'palm' | 'point-right' | 'pinch' | 'phone' | 'fist' | 'thumb-up' | 'thumb-down';

export type WaitingPrompt = TerminalPrompt | 'by-hand';

export type TerminalQuestion = Extract<TerminalPrompt, { kind: 'question' }>;

export interface HandSighting {
  pose: Pose | null;
  isRaised: boolean;
  areThumbAndIndexApart: boolean;
  x: number;
  y: number;
  palmWidth: number;
  handUnit: number;
}

export interface HandReading {
  hand: HandSighting | null;
  atMs: number;
}

export type CameraTrouble = 'insecure-address' | 'camera-blocked' | 'camera-missing' | 'camera-busy' | 'model-failed';

export interface HandCameraEvents {
  ready(): void;
  read(reading: HandReading): void;
  trouble(trouble: CameraTrouble): void;
}

export interface HandCamera {
  setFramesPerSecond(framesPerSecond: number): void;
  stop(): void;
}

export type SpeechPackOutcome = 'ready' | 'failed' | 'unsupported' | 'language-unsupported';

export type DictationTrouble = 'unsupported' | 'pack-missing' | 'pack-downloading' | 'language-unsupported' | 'microphone-blocked' | 'speech-failed' | 'session-asking' | 'session-gone' | 'session-starting' | 'terminal-reconnecting';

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
