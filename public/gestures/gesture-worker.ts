import { GestureRecognizer } from '@mediapipe/tasks-vision';
import wasmLoaderUrl from '@mediapipe/tasks-vision/vision_wasm_module_internal.js?url';
import wasmBinaryUrl from '@mediapipe/tasks-vision/vision_wasm_module_internal.wasm?url';
import handModelUrl from './gesture_recognizer.task?url';
import type { CameraReading } from './gesture-types.ts';
import { readHandShape } from './hand-shape-core.ts';

const MIN_HANDEDNESS_CONFIDENCE = 0.85;
const MIN_HAND_PRESENCE_CONFIDENCE = 0.8;

export interface CameraFrame {
  image: ImageBitmap;
  atMs: number;
}

export type GestureWorkerMessage = { kind: 'ready' } | { kind: 'reading'; reading: CameraReading } | { kind: 'failed'; reason: string };

function post(message: GestureWorkerMessage) {
  self.postMessage(message);
}

function reportFailure(error: unknown) {
  post({ kind: 'failed', reason: error instanceof Error ? error.message : String(error) });
}

function readHands(recognizer: GestureRecognizer, { image, atMs }: CameraFrame): CameraReading {
  const startedAtMs = performance.now();
  const { landmarks, worldLandmarks, handedness } = recognizer.recognizeForVideo(image, atMs);
  const { width: frameWidth, height: frameHeight } = image;
  const hands = landmarks.flatMap((screen, index) => {
    const world = worldLandmarks[index];
    if (!world) return [];
    const side = handedness[index]?.[0];
    const hand = readHandShape({ screen, world, frameWidth, frameHeight });
    if (side && side.score >= MIN_HANDEDNESS_CONFIDENCE) hand.handedness = side.categoryName;
    return [hand];
  });
  return { hands, atMs, readMs: performance.now() - startedAtMs, frameWidth, frameHeight };
}

type HandModel = { modelAssetPath: string } | { modelAssetBuffer: Uint8Array };

const wasmLoaderUrlThatRunsAgain = `${wasmLoaderUrl}?fresh-model`;

function startRecognizer(handModel: HandModel, wasmLoaderPath: string): Promise<GestureRecognizer> {
  return GestureRecognizer.createFromOptions(
    { wasmLoaderPath, wasmBinaryPath: wasmBinaryUrl },
    { baseOptions: { ...handModel, delegate: 'CPU' }, runningMode: 'VIDEO', numHands: 2, minHandPresenceConfidence: MIN_HAND_PRESENCE_CONFIDENCE },
  );
}

async function downloadFreshHandModel(): Promise<Uint8Array> {
  const response = await fetch(handModelUrl, { cache: 'reload' });
  if (!response.ok) throw new Error(`hand model download failed (${response.status})`);
  return new Uint8Array(await response.arrayBuffer());
}

async function loadRecognizer() {
  const recognizer = await startRecognizer({ modelAssetPath: handModelUrl }, wasmLoaderUrl)
    .catch(async () => startRecognizer({ modelAssetBuffer: await downloadFreshHandModel() }, wasmLoaderUrlThatRunsAgain));
  self.onmessage = (event: MessageEvent<CameraFrame>) => {
    try {
      post({ kind: 'reading', reading: readHands(recognizer, event.data) });
    } catch (error) {
      reportFailure(error);
    } finally {
      event.data.image.close();
    }
  };
  post({ kind: 'ready' });
}

loadRecognizer().catch(reportFailure);
