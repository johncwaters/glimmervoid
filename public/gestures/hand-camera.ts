import { describeFailure } from '../client-error-core.ts';
import { reportToServerLog } from '../control-ws.ts';
import { loadCameras } from './camera-list.ts';
import type { CameraTrouble, HandCamera, HandCameraEvents } from './gesture-types.ts';
import type { CameraFrame, GestureWorkerMessage } from './gesture-worker.ts';

type ReadySource = 'worker-ready' | 'video-ready';
type CameraPhase = 'opening' | ReadySource | 'idle' | 'reading' | 'stopped';

const STARTING_FRAMES_PER_SECOND = 10;
const CAMERA_SIZE: MediaTrackConstraints = { width: { ideal: 640 }, height: { ideal: 480 } };
const CAMERA_GONE_ERROR_NAMES: readonly unknown[] = ['OverconstrainedError', 'NotFoundError'];

function isCameraGone(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && CAMERA_GONE_ERROR_NAMES.includes(error.name);
}

function cameraTroubleFrom(error: unknown): CameraTrouble {
  if (!(error instanceof DOMException)) return 'camera-missing';
  if (error.name === 'NotAllowedError') return 'camera-blocked';
  return error.name === 'NotReadableError' ? 'camera-busy' : 'camera-missing';
}

export function startHandCamera(cameraId: string, events: HandCameraEvents): HandCamera {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  let phase: CameraPhase = 'opening';
  let framesPerSecond = STARTING_FRAMES_PER_SECOND;
  let stream: MediaStream | null = null;
  let worker: Worker | null = null;
  let frameTimer: ReturnType<typeof setInterval> | undefined;
  let lastFrameAtMs = 0;

  const hasStopped = () => phase === 'stopped';

  function stop() {
    phase = 'stopped';
    clearInterval(frameTimer);
    worker?.terminate();
    for (const track of stream?.getTracks() ?? []) track.stop();
    video.srcObject = null;
  }

  function fail(trouble: CameraTrouble, cause: unknown) {
    if (hasStopped()) return;
    stop();
    reportToServerLog('camera-gestures', `hand camera stopped (${trouble}): ${describeFailure(cause)}`);
    events.trouble(trouble);
  }

  function handleTrackEnded() {
    if (!cameraId) {
      fail('camera-missing', 'the camera track ended');
      return;
    }
    if (hasStopped()) return;
    stop();
    events.chosenCameraEnded();
  }

  async function sendFrame() {
    if (phase !== 'idle' || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
    phase = 'reading';
    const atMs = Math.max(performance.now(), lastFrameAtMs + 1);
    lastFrameAtMs = atMs;
    const image = await createImageBitmap(video);
    if (hasStopped()) {
      image.close();
      return;
    }
    const frame: CameraFrame = { image, atMs };
    worker?.postMessage(frame, [image]);
  }

  function requestFrame() {
    sendFrame().catch((error: unknown) => fail('camera-missing', error));
  }

  function scheduleFrames() {
    clearInterval(frameTimer);
    frameTimer = setInterval(requestFrame, 1000 / framesPerSecond);
  }

  function noteReady(source: ReadySource) {
    if (phase === 'opening') {
      phase = source;
      return;
    }
    if (phase !== (source === 'worker-ready' ? 'video-ready' : 'worker-ready') || !stream) return;
    phase = 'idle';
    scheduleFrames();
    events.ready(stream);
    requestFrame();
  }

  function receive(message: GestureWorkerMessage) {
    if (hasStopped()) return;
    switch (message.kind) {
      case 'ready':
        noteReady('worker-ready');
        return;
      case 'reading':
        phase = 'idle';
        events.read(message.reading);
        return;
      case 'failed':
        fail('model-failed', message.reason);
        return;
    }
  }

  function startWorker() {
    worker = new Worker(new URL('./gesture-worker.ts', import.meta.url), { type: 'module', name: 'hand-gestures' });
    worker.onmessage = (event: MessageEvent<GestureWorkerMessage>) => receive(event.data);
    worker.onerror = (event) => fail('model-failed', event.message);
  }

  async function requestStream(): Promise<MediaStream> {
    const requestDefaultCamera = () => navigator.mediaDevices.getUserMedia({ video: CAMERA_SIZE, audio: false });
    if (!cameraId) return requestDefaultCamera();
    try {
      return await navigator.mediaDevices.getUserMedia({ video: { ...CAMERA_SIZE, deviceId: { exact: cameraId } }, audio: false });
    } catch (error) {
      if (hasStopped() || !isCameraGone(error)) throw error;
      return requestDefaultCamera();
    }
  }

  async function openCamera() {
    if (hasStopped()) return;
    if (!window.isSecureContext || !navigator.mediaDevices) {
      fail('insecure-address', location.origin);
      return;
    }
    try {
      startWorker();
    } catch (error) {
      fail('model-failed', error);
      return;
    }
    stream = await requestStream();
    if (hasStopped()) {
      stop();
      return;
    }
    void loadCameras();
    for (const track of stream.getTracks()) track.onended = handleTrackEnded;
    video.srcObject = stream;
    await video.play();
    noteReady('video-ready');
  }

  queueMicrotask(() => {
    openCamera().catch((error: unknown) => fail(cameraTroubleFrom(error), error));
  });

  return {
    setFramesPerSecond(nextFramesPerSecond) {
      if (hasStopped() || nextFramesPerSecond === framesPerSecond) return;
      framesPerSecond = nextFramesPerSecond;
      if (phase === 'idle' || phase === 'reading') scheduleFrames();
    },
    stop,
  };
}
