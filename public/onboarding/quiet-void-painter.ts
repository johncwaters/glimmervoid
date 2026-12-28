import { prefersReducedMotion } from '../attention-banner.ts';
import { onLiteModeChange } from '../ui-prefs.ts';
import { isEmbedded } from '../embed/embed-frame.ts';
import { onThemeShown } from '../theme.ts';
import { viewSizeFor } from './quiet-void-core.ts';
import type { QuietVoidMessage, ThemeTokens } from './quiet-void-core.ts';

function readThemeTokens(): ThemeTokens {
  const styles = getComputedStyle(document.documentElement);
  const token = (name: string) => styles.getPropertyValue(name).trim();
  return { bg: token('--bg'), textMuted: token('--text-muted'), textHead: token('--text-head'), accent: token('--accent'), accentDim: token('--accent-dim') };
}

export function startQuietVoidPainter(host: HTMLElement, canvas: HTMLCanvasElement): () => void {
  if (isEmbedded()) return () => {};
  const worker = new Worker(new URL('./quiet-void-worker.ts', import.meta.url), { type: 'module', name: 'quiet-void' });
  const post = (message: QuietVoidMessage, transfer: Transferable[] = []) => worker.postMessage(message, transfer);
  let hasStarted = false;
  let isShown = false;
  worker.onmessage = (event: MessageEvent<unknown>) => {
    if (event.data === 'painted' && isShown) host.dataset.painted = '';
  };
  const stopThemeListener = onThemeShown(() => post({ kind: 'theme', tokens: readThemeTokens() }));
  const syncPlayback = () => post({ kind: 'run', isRunning: isShown, isMotionReduced: prefersReducedMotion() });
  const stopLiteListener = onLiteModeChange(syncPlayback);
  const resizeObserver = new ResizeObserver(([entry]) => {
    if (!host.isConnected) return;
    if (!hasStarted) startWorker();
    const cssWidth = entry?.contentRect.width ?? 0;
    const cssHeight = entry?.contentRect.height ?? 0;
    isShown = cssWidth > 0 && cssHeight > 0;
    if (!isShown) delete host.dataset.painted;
    if (isShown) placeCanvas(cssWidth, cssHeight);
    syncPlayback();
  });
  function startWorker() {
    hasStarted = true;
    const surface = canvas.transferControlToOffscreen();
    post({ kind: 'start', canvas: surface, tokens: readThemeTokens(), isMotionReduced: prefersReducedMotion() }, [surface]);
  }
  function placeCanvas(cssWidth: number, cssHeight: number) {
    const artSize = viewSizeFor(cssWidth, cssHeight);
    const canvasWidth = artSize.width * artSize.pixelScale;
    const canvasHeight = artSize.height * artSize.pixelScale;
    Object.assign(canvas.style, {
      width: `${canvasWidth}px`,
      height: `${canvasHeight}px`,
      left: `${Math.floor((cssWidth - canvasWidth) / 2)}px`,
      top: `${Math.floor((cssHeight - canvasHeight) / 2)}px`,
    });
    post({ kind: 'resize', width: artSize.width, height: artSize.height });
  }
  function stopPainter() {
    resizeObserver.disconnect();
    stopThemeListener();
    stopLiteListener();
    worker.terminate();
  }
  resizeObserver.observe(host);
  return stopPainter;
}
