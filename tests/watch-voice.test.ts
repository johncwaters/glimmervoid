import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { waitFor } from './helpers/wait-for.ts';
import { SPEECH_PHRASE_CAP_BYTES } from '../shared/contracts/speech.ts';
import {
  SEGMENT_HARD_BYTES,
  createPcmAccumulator,
  createSegmentedVoiceSession,
  tailPreview,
} from '../server/watch/core/watch-voice-stream-core.ts';
import { createWatchBridge } from '../server/watch/watch-bridge.ts';

const TEST_TOKEN = '0123456789abcdef0123456789abcdef';

function makeTonePcm(byteLength: number, amplitude = 4000): Buffer {
  const buffer = Buffer.alloc(byteLength);
  for (let offset = 0; offset + 1 < byteLength; offset += 2) {
    const sample = (offset / 2) % 4 < 2 ? amplitude : -amplitude;
    buffer.writeInt16LE(sample, offset);
  }
  return buffer;
}

function makeToneBody(byteLength: number): Uint8Array<ArrayBuffer> {
  const buffer = makeTonePcm(byteLength);
  const copy = new Uint8Array(buffer.length);
  copy.set(buffer);
  return copy;
}

test('PCM samples split across chunks keep their low byte, including zero', () => {
  const pcm = Buffer.from([0, 1, 255, 254]);
  const accumulator = createPcmAccumulator(pcm.length);
  for (const byte of pcm) accumulator.append(Buffer.from([byte]));
  assert.deepEqual(accumulator.snapshotStats(), { peak: 257, centeredPeak: 257, rms: 257, sampleCount: 2 });
  assert.deepEqual(accumulator.finalizeWav().subarray(44), pcm);
});

test('PCM accumulator produces valid WAV under SPEECH_PHRASE_CAP_BYTES and splits segments cleanly', async () => {
  const accumulator = createPcmAccumulator(SEGMENT_HARD_BYTES);
  const tone = makeTonePcm(4000);
  assert.equal(accumulator.append(tone), true);
  const wav = accumulator.finalizeWav();
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(wav.subarray(8, 16).toString('ascii'), 'WAVEfmt ');
  assert.equal(wav.readUInt32LE(40), 4000);
  assert.ok(wav.length <= SPEECH_PHRASE_CAP_BYTES);

  const segmentSizes: number[] = [];
  const voiceSession = createSegmentedVoiceSession({
    segmentHardBytes: 4000,
    transcribeSegment: async (segmentWav) => {
      segmentSizes.push(segmentWav.length);
      return `seg${segmentSizes.length}`;
    },
  });
  assert.equal(voiceSession.append(makeTonePcm(10_000)), true);
  const summary = await voiceSession.finish();
  assert.equal(voiceSession.lifecycle(), 'done');
  assert.equal(summary.segmentCount, 3);
  assert.equal(summary.transcript, 'seg1 seg2 seg3');
  assert.ok(segmentSizes.every((size) => size <= 44 + 4000));
  assert.equal(tailPreview('hello   world', 128), 'hello world');
});

test('POST /watch/voice transcribes PCM and delivers reply to local and linked session ids', async () => {
  const delivered: Array<{ sessionId: string; text: string }> = [];
  const bridge = createWatchBridge({
    readConfig: () => ({ enabled: true, port: 18775, bindHost: '127.0.0.1', token: TEST_TOKEN }),
    listSessions: () => [],
    transcribe: async (wav) => {
      assert.ok(wav.length > 44 && wav.length <= SPEECH_PHRASE_CAP_BYTES);
      return { text: 'ship it now' };
    },
    deliverReply: async (sessionId, text) => {
      delivered.push({ sessionId, text });
      return { ok: true };
    },
    logger: { log() {}, warn() {}, error() {} },
  });

  const port = await bridge.start();
  assert.equal(port, 18775);
  try {
    const invalidSession = await fetch(`http://127.0.0.1:${port}/watch/voice?session=bad/id`, {
      method: 'POST',
      headers: { 'X-Watch-Token': TEST_TOKEN },
      body: makeToneBody(4000),
    });
    assert.equal(invalidSession.status, 400);

    const tooShort = await fetch(`http://127.0.0.1:${port}/watch/voice?session=local-1`, {
      method: 'POST',
      headers: { 'X-Watch-Token': TEST_TOKEN },
      body: makeToneBody(400),
    });
    assert.equal(tooShort.status, 400);

    const okResponse = await fetch(`http://127.0.0.1:${port}/watch/voice?session=m:pop-os:remote-1&partials=1`, {
      method: 'POST',
      headers: { 'X-Watch-Token': TEST_TOKEN },
      body: makeToneBody(96_000),
    });
    assert.equal(okResponse.status, 200);
    const body = await okResponse.text();
    assert.match(body, /status=ok\ntext=ship it now\nend=1\n$/);
    assert.deepEqual(delivered, [{ sessionId: 'm:pop-os:remote-1', text: 'ship it now' }]);
  } finally {
    await bridge.stop();
  }
});

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolvePromise = () => {};
  const promise = new Promise<void>((resolve) => { resolvePromise = resolve; });
  return { promise, resolve: resolvePromise };
}

test('POST /watch/voice surfaces delivery errors and rejects concurrent uploads with 429', async () => {
  const firstStarted = createDeferred();
  const firstRelease = createDeferred();
  const bridge = createWatchBridge({
    readConfig: () => ({ enabled: true, port: 18776, bindHost: '127.0.0.1', token: TEST_TOKEN }),
    listSessions: () => [],
    transcribe: async () => {
      firstStarted.resolve();
      await firstRelease.promise;
      return { text: 'hello' };
    },
    deliverReply: async () => ({ ok: false, error: 'session ended' }),
    logger: { log() {}, warn() {}, error() {} },
  });

  const port = await bridge.start();
  assert.equal(port, 18776);
  try {
    const firstPromise = fetch(`http://127.0.0.1:${port}/watch/voice?session=local-1`, {
      method: 'POST',
      headers: { 'X-Watch-Token': TEST_TOKEN },
      body: makeToneBody(4000),
    });
    await firstStarted.promise;
    const secondResponse = await fetch(`http://127.0.0.1:${port}/watch/voice?session=local-1`, {
      method: 'POST',
      headers: { 'X-Watch-Token': TEST_TOKEN },
      body: makeToneBody(4000),
    });
    assert.equal(secondResponse.status, 429);
    firstRelease.resolve();
    const firstResponse = await firstPromise;
    assert.equal(firstResponse.status, 503);
    assert.match(await firstResponse.text(), /status=error\nerror=session ended\nend=1\n$/);
  } finally {
    await bridge.stop();
  }
});

test('post-upload client disconnect cancels queued segments and releases lock for retry', async () => {
  const firstSegmentStarted = createDeferred();
  const firstSegmentRelease = createDeferred();
  let transcribeCalls = 0;
  let deliveredCount = 0;
  const bridge = createWatchBridge({
    readConfig: () => ({ enabled: true, port: 18777, bindHost: '127.0.0.1', token: TEST_TOKEN }),
    listSessions: () => [],
    transcribe: async () => {
      transcribeCalls += 1;
      if (transcribeCalls === 1) {
        firstSegmentStarted.resolve();
        await firstSegmentRelease.promise;
      }
      return { text: 'segment' };
    },
    deliverReply: async () => {
      deliveredCount += 1;
      return { ok: true };
    },
    logger: { log() {}, warn() {}, error() {} },
  });

  const port = await bridge.start();
  assert.equal(port, 18777);
  try {
    const request = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/watch/voice?session=local-1',
      method: 'POST',
      headers: { 'X-Watch-Token': TEST_TOKEN },
    });
    const requestClosed = createDeferred();
    request.on('error', () => {});
    request.once('close', () => requestClosed.resolve());
    request.write(makeTonePcm(SEGMENT_HARD_BYTES));
    await firstSegmentStarted.promise;
    request.destroy();
    await requestClosed.promise;
    firstSegmentRelease.resolve();

    let retryStatus = 0;
    await waitFor(async () => {
      const retry = await fetch(`http://127.0.0.1:${port}/watch/voice?session=local-1`, {
        method: 'POST',
        headers: { 'X-Watch-Token': TEST_TOKEN },
        body: makeToneBody(4000),
      });
      retryStatus = retry.status;
      return retryStatus === 200;
    }, 'retry succeeds after disconnected upload releases lock', 3000);
    assert.equal(retryStatus, 200);
    assert.equal(transcribeCalls, 2);
    assert.equal(deliveredCount, 1);
  } finally {
    await bridge.stop();
  }
});
