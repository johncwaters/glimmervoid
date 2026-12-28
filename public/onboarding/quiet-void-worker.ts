import { buildQuietVoidWorld, nextFrameDelayMs, paintQuietVoidBase, paintQuietVoidFrame, quietVoidPalette } from './quiet-void-core.ts';
import type { QuietVoidMessage, ThemeTokens } from './quiet-void-core.ts';

const world = buildQuietVoidWorld();
let surface: OffscreenCanvas | null = null;
let surfaceContext: OffscreenCanvasRenderingContext2D | null = null;
let palette = quietVoidPalette({ bg: '', textMuted: '', textHead: '', accent: '', accentDim: '' });
let view: ReturnType<typeof paintQuietVoidBase> | null = null;
let frameImage: ImageData | null = null;
let isRunning = false;
let isMotionReduced = false;
let frameTimer: ReturnType<typeof setTimeout> | undefined;

function frameTimeMs(): number {
  return isMotionReduced ? 0 : performance.now();
}

function paintFrame() {
  if (!surfaceContext || !view || !frameImage) return;
  paintQuietVoidFrame(view, world, palette, frameTimeMs());
  surfaceContext.putImageData(frameImage, 0, 0);
}

function paintAndContinue() {
  paintFrame();
  scheduleFrame();
}

function waitForShownFrame() {
  if (typeof requestAnimationFrame !== 'function') {
    paintAndContinue();
    return;
  }
  requestAnimationFrame(paintAndContinue);
}

function scheduleFrame() {
  clearTimeout(frameTimer);
  if (!isRunning || isMotionReduced) return;
  frameTimer = setTimeout(waitForShownFrame, nextFrameDelayMs(frameTimeMs()));
}

function repaintBase(width: number, height: number) {
  view = paintQuietVoidBase(world, palette, width, height);
  frameImage = new ImageData(new Uint8ClampedArray(view.pixels.buffer), width, height);
  paintFrame();
}

function applyTokens(tokens: ThemeTokens) {
  palette = quietVoidPalette(tokens);
  if (view) repaintBase(view.width, view.height);
}

function resize(width: number, height: number) {
  if (!surface) return;
  surface.width = width;
  surface.height = height;
  repaintBase(width, height);
  self.postMessage('painted');
}

self.onmessage = (event: MessageEvent<QuietVoidMessage>) => {
  const message = event.data;
  switch (message.kind) {
    case 'start':
      surface = message.canvas;
      surfaceContext = surface.getContext('2d', { alpha: false });
      isMotionReduced = message.isMotionReduced;
      palette = quietVoidPalette(message.tokens);
      return;
    case 'theme':
      applyTokens(message.tokens);
      return;
    case 'resize':
      resize(message.width, message.height);
      return;
    case 'run':
      isMotionReduced = message.isMotionReduced;
      isRunning = message.isRunning;
      scheduleFrame();
      return;
  }
};
