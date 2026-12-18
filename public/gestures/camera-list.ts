import { describeFailure } from '../client-error-core.ts';
import { reportToServerLog } from '../control-ws.ts';

interface CameraOption {
  id: string;
  label: string;
}

const BROWSER_DEFAULT_CAMERA: CameraOption = { id: '', label: 'Browser default' };

let connectedCameras: readonly CameraOption[] = [];
const camerasListeners = new Set<() => void>();

export function cameraOptions(): CameraOption[] {
  return [BROWSER_DEFAULT_CAMERA, ...connectedCameras];
}

export function listedCameraId(cameraId: string): string {
  return connectedCameras.some((camera) => camera.id === cameraId) ? cameraId : BROWSER_DEFAULT_CAMERA.id;
}

export function onCamerasChange(listener: () => void): void {
  camerasListeners.add(listener);
}

export async function loadCameras(): Promise<void> {
  const { mediaDevices } = navigator;
  if (!mediaDevices) return;
  try {
    const devices = await mediaDevices.enumerateDevices();
    connectedCameras = devices
      .filter((device) => device.kind === 'videoinput' && device.deviceId && device.label)
      .map((device) => ({ id: device.deviceId, label: device.label }));
  } catch (error) {
    reportToServerLog('camera-gestures', `camera list failed to load: ${describeFailure(error)}`);
    return;
  }
  for (const listener of camerasListeners) listener();
}
