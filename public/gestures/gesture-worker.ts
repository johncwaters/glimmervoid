import { GestureRecognizer } from '@mediapipe/tasks-vision';
import wasmLoaderUrl from '@mediapipe/tasks-vision/vision_wasm_module_internal.js?url';
import wasmBinaryUrl from '@mediapipe/tasks-vision/vision_wasm_module_internal.wasm?url';
import handModelUrl from './gesture_recognizer.task?url';
import type { HandReading } from './gesture-types.ts';
import { readHandShape } from './hand-shape-core.ts';

export interface CameraFrame {
  image: ImageBitmap;
  atMs: number;
}

export type GestureWorkerMessage = { kind: 'ready' } | { kind: 'reading'; reading: HandReading } | { kind: 'failed'; reason: string };

function post(message: GestureWorkerMessage) {
  self.postMessage(message);
}

function reportFailure(error: unknown) {
  post({ kind: 'failed', reason: error instanceof Error ? error.message : String(error) });
}

function readHand(recognizer: GestureRecognizer, { image, atMs }: CameraFrame): HandReading {
  const startedAtMs = performance.now();
  const { landmarks: [screen], worldLandmarks: [world] } = recognizer.recognizeForVideo(image, atMs);
  const { width: frameWidth, height: frameHeight } = image;
  const hand = screen && world ? readHandShape({ screen, world, frameWidth, frameHeight }) : null;
  return { hand, atMs, readMs: performance.now() - startedAtMs, frameWidth, frameHeight };
}

async function loadRecognizer() {
  const recognizer = await GestureRecognizer.createFromOptions(
    { wasmLoaderPath: wasmLoaderUrl, wasmBinaryPath: wasmBinaryUrl },
    { baseOptions: { modelAssetPath: handModelUrl, delegate: 'CPU' }, runningMode: 'VIDEO', numHands: 1 },
  );
  self.onmessage = (event: MessageEvent<CameraFrame>) => {
    try {
      post({ kind: 'reading', reading: readHand(recognizer, event.data) });
    } catch (error) {
      reportFailure(error);
    } finally {
      event.data.image.close();
    }
  };
  post({ kind: 'ready' });
}

loadRecognizer().catch(reportFailure);
