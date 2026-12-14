export type Pose = 'Open_Palm' | 'Pointing_Up' | 'Victory' | 'Thumb_Up' | 'Thumb_Down' | 'Closed_Fist';

export interface HandReading {
  pose: Pose | null;
  score: number;
  hasHand: boolean;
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

export type DictationTrouble = 'unsupported' | 'pack-missing' | 'pack-downloading' | 'language-unsupported' | 'microphone-blocked' | 'speech-failed' | 'session-asking' | 'session-gone' | 'terminal-reconnecting';

export interface DictationEvents {
  heard(transcript: string): void;
  ended(trouble: DictationTrouble | null): void;
}

export interface Dictation {
  finish(): void;
  discard(): void;
}
