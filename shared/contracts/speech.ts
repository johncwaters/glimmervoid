import { z } from 'zod';

export const SPEECH_TRANSCRIBE_ROUTE = '/speech/transcribe';
export const SPEECH_LANGUAGE_HEADER = 'x-glimmervoid-speech-language';
export const SPEECH_SAMPLE_RATE_HZ = 16_000;
export const SPEECH_PHRASE_CAP_BYTES = 1024 * 1024;

export const SPEECH_STATUS_ROUTE = '/speech/status';
export const SPEECH_INSTALL_ROUTE = '/speech/install';

export const DictationEngine = z.enum(['browser', 'whisper']);
export type DictationEngine = z.infer<typeof DictationEngine>;

export const WhisperModel = z.enum(['tiny.en', 'base.en', 'small.en', 'base', 'small', 'large-v3-turbo-q5_0']);
export type WhisperModel = z.infer<typeof WhisperModel>;

export const DEFAULT_WHISPER_MODEL: WhisperModel = 'base.en';

export const WHISPER_MODEL_LABELS: Readonly<Record<WhisperModel, string>> = {
  'tiny.en': 'Tiny, English, 78 MB',
  'base.en': 'Base, English, 148 MB',
  'small.en': 'Small, English, 488 MB',
  base: 'Base, any language, 148 MB',
  small: 'Small, any language, 488 MB',
  'large-v3-turbo-q5_0': 'Large turbo, any language, 574 MB',
};

const SpeechTrouble = z.enum(['not-installed', 'engine-failed', 'bad-audio']);

export const SpeechTranscribeReply = z.union([
  z.object({ text: z.string() }).strict(),
  z.object({ trouble: SpeechTrouble }).strict(),
]);
export type SpeechTranscribeReply = z.infer<typeof SpeechTranscribeReply>;

export const SpeechInstallTrouble = z.enum(['download-failed', 'checksum-mismatch', 'unpack-failed', 'no-prebuilt-engine']);
export type SpeechInstallTrouble = z.infer<typeof SpeechInstallTrouble>;

export const SpeechEngineStatus = z.object({
  phase: z.enum(['missing', 'installing', 'ready', 'failed']),
  part: z.enum(['engine', 'model']).nullable(),
  receivedBytes: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  trouble: SpeechInstallTrouble.nullable(),
}).strict();
export type SpeechEngineStatus = z.infer<typeof SpeechEngineStatus>;
