import { parseFromFrame } from '#shared/contracts/machine-frame.ts';
import type { FrameView, FromFrame } from '#shared/contracts/machine-frame.ts';

let shownViewKind: FrameView['kind'] = 'whole-dashboard';
let hasHomeSpoken = false;

export function isEmbedded(): boolean {
  return globalThis.origin === 'null' && globalThis.parent !== globalThis.window;
}

export function noteHomeSpoke(): void {
  hasHomeSpoken = true;
}

export function isHomeListening(): boolean {
  return hasHomeSpoken;
}

export function postToHome(message: FromFrame): void {
  const checkedMessage = parseFromFrame(message);
  if (checkedMessage) window.parent.postMessage(checkedMessage, location.origin);
}

export function handCopyToHome(text: string): Promise<void> {
  postToHome({ type: 'gv-frame-copy', text });
  return Promise.resolve();
}

export function setShownViewKind(kind: FrameView['kind']): void {
  shownViewKind = kind;
}

export function isShowingOneSession(): boolean {
  return shownViewKind !== 'whole-dashboard';
}
