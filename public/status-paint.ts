const dirtySessionIds = new Set<string>();
let isFrameRequested = false;
let paintDirtySessions: (sessionIds: ReadonlySet<string>) => void = () => {};

export function setStatusPainter(painter: (sessionIds: ReadonlySet<string>) => void) {
  paintDirtySessions = painter;
}

export function markStatusDirty(sessionId: string) {
  dirtySessionIds.add(sessionId);
  if (isFrameRequested) return;
  isFrameRequested = true;
  requestAnimationFrame(flushStatusPaint);
}

function flushStatusPaint() {
  isFrameRequested = false;
  if (dirtySessionIds.size === 0) return;
  const sessionIds = new Set(dirtySessionIds);
  dirtySessionIds.clear();
  paintDirtySessions(sessionIds);
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  flushStatusPaint();
});

export function writeTextIfChanged(element: HTMLElement, text: string) {
  if (element.textContent !== text) element.textContent = text;
}

export function writeHiddenIfChanged(element: HTMLElement, isHidden: boolean) {
  if (element.hidden !== isHidden) element.hidden = isHidden;
}

export function writeAttributeIfChanged(element: HTMLElement, name: string, value: string) {
  if (element.getAttribute(name) !== value) element.setAttribute(name, value);
}

export function writeDataIfChanged(element: HTMLElement, key: string, value: string) {
  if (element.dataset[key] !== value) element.dataset[key] = value;
}
