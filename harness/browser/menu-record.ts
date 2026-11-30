import type { Page } from 'playwright-core';

const FAILURE_MAX_CHARS = 600;
const FAILURE_TEXT_MAX_CHARS = 200;
const SETTLED_FOCUS_FRAMES = 4;

type ExplainFailure = (error: unknown) => Promise<string>;

export async function startMenuRecord(page: Page): Promise<ExplainFailure> {
  const record = await page.evaluateHandle(() => {
    const KEPT_EVENTS = 60;
    const events: string[] = [];
    const startedAt = performance.now();
    const note = (text: string): void => {
      events.unshift(`${Math.round(performance.now() - startedAt)} ${text}`);
      events.length = Math.min(events.length, KEPT_EVENTS);
    };
    const nameOf = (target: EventTarget | null): string => {
      if (!(target instanceof HTMLElement)) return 'none';
      return target.dataset.action ?? target.getAttribute('role') ?? target.tagName.toLowerCase();
    };
    const layerNames = (): Map<Element, string> => new Map(
      [...document.querySelectorAll('[role="menu"], dialog[open]')].map((layer) => [layer, layer.tagName === 'DIALOG' ? 'dialog' : 'menu']),
    );
    let layers = layerNames();
    new MutationObserver(() => {
      const current = layerNames();
      for (const [layer, name] of layers) if (!current.has(layer)) note(`${name} closed`);
      for (const [layer, name] of current) if (!layers.has(layer)) note(`${name} opened`);
      layers = current;
    }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['open', 'role'] });
    window.addEventListener('focusin', (event) => note(`focus ${nameOf(event.target)}`), true);
    window.addEventListener('focusout', (event) => { if (event.relatedTarget === null) note(`blur ${nameOf(event.target)}`); }, true);
    window.addEventListener('keydown', (event) => note(`${event.key === ' ' ? 'Space' : event.key} on ${nameOf(event.target)}`), true);
    for (const type of ['pointerdown', 'click']) window.addEventListener(type, (event) => note(`${type} ${nameOf(event.target)}`), true);
    return { read: () => [`${Math.round(performance.now() - startedAt)} now`, ...events].join(', ') };
  });
  return async (error) => {
    const failureText = error instanceof Error ? error.message : String(error);
    const events = await record.evaluate((reader) => reader.read()).catch(() => 'the page is gone');
    return `${failureText.replace(/\s+/g, ' ').slice(0, FAILURE_TEXT_MAX_CHARS)} [newest first, ms: ${events}]`.slice(0, FAILURE_MAX_CHARS);
  };
}

export function doesFocusSettleOn(page: Page, action: string, timeoutMs: number): Promise<boolean> {
  return page.evaluate(({ awaitedAction, waitMs, heldFrames }) => new Promise<boolean>((resolve) => {
    const deadline = performance.now() + waitMs;
    let framesHeld = 0;
    const readFrame = (): void => {
      const isHeld = document.activeElement instanceof HTMLElement && document.activeElement.dataset.action === awaitedAction;
      framesHeld = isHeld ? framesHeld + 1 : 0;
      if (framesHeld >= heldFrames) {
        resolve(true);
        return;
      }
      if (performance.now() > deadline) {
        resolve(false);
        return;
      }
      requestAnimationFrame(readFrame);
    };
    readFrame();
  }), { awaitedAction: action, waitMs: timeoutMs, heldFrames: SETTLED_FOCUS_FRAMES });
}
