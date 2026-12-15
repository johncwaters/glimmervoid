import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_WHISPER_MODEL, WhisperModel } from '../shared/contracts/speech.ts';
import { createSpeechEngine } from '../server/speech/speech-engine.ts';
import { createSpeechInstaller } from '../server/speech/speech-install.ts';

const SAMPLE_URL = 'https://raw.githubusercontent.com/ggml-org/whisper.cpp/5eaee0cc9024eb9e9a99469199920c8b7f5cb9ec/samples/jfk.wav';
const SAMPLE_SHA256 = '59dfb9a4acb36fe2a2affc14bacbee2920ff435cb13cc314a08c13f66ba7860e';
const EXPECTED_WORDS = 'ask not what your country can do for you';
const BYTES_PER_MB = 1024 * 1024;

function argumentAfter(flag: string): string | null {
  const flagIndex = process.argv.indexOf(flag);
  return flagIndex === -1 ? null : process.argv[flagIndex + 1] ?? null;
}

function fail(reason: string): never {
  console.error(`FAIL  ${reason}`);
  process.exit(1);
}

async function fetchSample(): Promise<Uint8Array> {
  const response = await fetch(SAMPLE_URL);
  if (!response.ok) fail(`${SAMPLE_URL} answered ${response.status}`);
  const sample = new Uint8Array(await response.arrayBuffer());
  if (createHash('sha256').update(sample).digest('hex') !== SAMPLE_SHA256) fail('the sample audio does not match its pinned sha256');
  return sample;
}

const keptSpeechDir = argumentAfter('--speech-dir');
const speechDir = keptSpeechDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-speech-harness-'));
const model = WhisperModel.parse(argumentAfter('--whisper') ?? DEFAULT_WHISPER_MODEL);
fs.mkdirSync(speechDir, { recursive: true });
process.on('exit', () => { if (keptSpeechDir === null) fs.rmSync(speechDir, { recursive: true, force: true }); });
console.log(`speech folder ${speechDir}, model ${model}`);

const installer = createSpeechInstaller({ speechDir });
installer.events.on('status', ({ phase, part, receivedBytes, totalBytes }) => {
  if (phase === 'installing') console.log(`  ${part ?? 'starting'} ${Math.round(receivedBytes / BYTES_PER_MB)} of ${Math.round(totalBytes / BYTES_PER_MB)} MB`);
});
const status = await installer.install(model);
if (status.phase !== 'ready') fail(`install ended ${status.phase} (${status.trouble ?? 'no trouble named'})`);
console.log(`PASS  installed, engine at ${await installer.findServerBinary()}`);

const engine = createSpeechEngine({ installer, readModel: () => model });
const reply = await engine.transcribe(await fetchSample(), 'en');
engine.stop();
if ('trouble' in reply) fail(`transcription ended ${reply.trouble}`);
console.log(`heard: ${reply.text}`);
if (!reply.text.toLowerCase().includes(EXPECTED_WORDS)) fail(`the words "${EXPECTED_WORDS}" are missing`);
console.log('PASS  the sample was transcribed');
