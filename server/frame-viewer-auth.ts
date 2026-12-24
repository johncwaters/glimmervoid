import type { IncomingMessage, ServerResponse } from 'node:http';

import { LOCAL_VIEWER, isViewerAllowed } from './core/frame-capability-core.ts';
import type { FrameViewer } from './core/frame-capability-core.ts';
import { classifyRequestOrigin } from './core/request-trust.ts';
import type { RequestTrust } from './core/request-trust.ts';
import type { RemoteAuth } from './remote-auth.ts';

type DeviceFrameAuth = Pick<RemoteAuth, 'isOwner' | 'isDeviceTrusted' | 'authenticate' | 'trackDeviceRequest'>;

interface FrameViewerAuth {
  remoteListenerPort: () => number | null;
  devices: Partial<DeviceFrameAuth> | null;
}

function frameListenerOf({ remoteListenerPort }: FrameViewerAuth, request: IncomingMessage): RequestTrust {
  return classifyRequestOrigin({ localPort: request.socket.localPort, remoteListenerPort: remoteListenerPort() });
}

function isFrameViewerAllowed(viewerAuth: FrameViewerAuth, request: IncomingMessage, viewer: FrameViewer): boolean {
  const { isOwner, isDeviceTrusted } = viewerAuth.devices ?? {};
  return isViewerAllowed(viewer, { listener: frameListenerOf(viewerAuth, request), isOwner: isOwner?.(request) ?? false }, isDeviceTrusted ?? (() => false));
}

function openingViewerOf(viewerAuth: FrameViewerAuth, request: IncomingMessage): FrameViewer | null {
  if (frameListenerOf(viewerAuth, request) === 'local') return LOCAL_VIEWER;
  const { isOwner, authenticate } = viewerAuth.devices ?? {};
  const deviceId = isOwner?.(request) === true ? authenticate?.(request).device?.id : undefined;
  return deviceId === undefined ? null : { kind: 'device', deviceId };
}

function trackFrameResponse(viewerAuth: FrameViewerAuth, request: IncomingMessage, response: ServerResponse, viewer: FrameViewer): void {
  if (viewer.kind === 'device') viewerAuth.devices?.trackDeviceRequest?.(request, response, viewer.deviceId);
}

export { frameListenerOf, isFrameViewerAllowed, openingViewerOf, trackFrameResponse };
export type { DeviceFrameAuth, FrameViewerAuth };
