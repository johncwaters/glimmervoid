import { startQuietVoidPainter } from './quiet-void-painter.ts';

export function createQuietVoidBackdrop(): { element: HTMLElement; stop: () => void } {
  const canvas = (<canvas />) as HTMLCanvasElement;
  const host = (<div class="quiet-void" aria-hidden="true">{canvas}</div>) as HTMLElement;
  return { element: host, stop: startQuietVoidPainter(host, canvas) };
}
