import { GestureRecognizer } from '@mediapipe/tasks-vision';
import wasmLoaderUrl from '@mediapipe/tasks-vision/vision_wasm_module_internal.js?url';
import wasmBinaryUrl from '@mediapipe/tasks-vision/vision_wasm_module_internal.wasm?url';
import handModelUrl from './gesture_recognizer.task?url';
import type { HandReading, Pose } from './gesture-types.ts';

export interface CameraFrame {
  image: ImageBitmap;
  atMs: number;
}

export type GestureWorkerMessage = { kind: 'ready' } | { kind: 'reading'; reading: HandReading } | { kind: 'failed'; reason: string };

const POSES: ReadonlySet<string> = new Set<Pose>(['Open_Palm', 'Pointing_Up', 'Victory', 'Thumb_Up', 'Thumb_Down', 'Closed_Fist']);

function isPose(label: string): label is Pose {
  return POSES.has(label);
}

function post(message: GestureWorkerMessage) {
  self.postMessage(message);
}

function reportFailure(error: unknown) {
  post({ kind: 'failed', reason: error instanceof Error ? error.message : String(error) });
}

function readHand(recognizer: GestureRecognizer, { image, atMs }: CameraFrame): HandReading {
  const { gestures, landmarks } = recognizer.recognizeForVideo(image, atMs);
  const bestGesture = gestures[0]?.[0];
  const label = bestGesture?.categoryName ?? '';
  const score = bestGesture?.score ?? 0;
  return { pose: isPose(label) ? label : null, score, hasHand: landmarks.length > 0, atMs };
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
