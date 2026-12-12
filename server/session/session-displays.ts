import path from 'node:path';

import { displayLinkUrl } from '../../shared/board-link.ts';
import { clock } from '../../shared/clock.ts';
import { SessionDisplay, isDisplayImageMime } from '../../shared/contracts/session-displays.ts';
import type { AgentDisplayReply, AgentDisplayRequest, DisplayElement, DisplayRequestElement, SessionDisplayState } from '../../shared/contracts/session-displays.ts';
import type { BoxMedia } from '../../shared/contracts/whiteboard.ts';

type DisplayRefusal = { ok: false; status: number; error: string };
type DisplayOutcome = { ok: true; reply: AgentDisplayReply } | DisplayRefusal;
type IngestedImage = { ok: true; media: Pick<BoxMedia, 'asset' | 'mime' | 'width' | 'height' | 'hasPreview'> } | DisplayRefusal;
type StoredElements = { ok: true; elements: Record<string, DisplayElement> } | DisplayRefusal;

interface DisplayCaller {
  id: string;
  cwd: string;
}

interface SessionDisplaysDependencies {
  broadcastControl: (message: Record<string, unknown>) => void;
  isSessionLive: (sessionId: string) => boolean;
  ingestImage: (sourcePath: string, sessionId: string) => Promise<IngestedImage>;
  dashboardOrigin: () => string;
  now?: () => number;
}

const EMPTY_STATE: SessionDisplayState = { display: null, closedAt: null };
const REMOVED_SESSION_OUTCOME: DisplayOutcome = { ok: true, reply: { ok: true, note: 'this session was removed, so no display is shown' } };

export function createSessionDisplays({ broadcastControl, isSessionLive, ingestImage, dashboardOrigin, now = clock.nowMs }: SessionDisplaysDependencies) {
  const stateBySessionId = new Map<string, SessionDisplayState>();
  const latestRequestBySessionId = new Map<string, number>();
  let requestCount = 0;

  function stateOf(sessionId: string): SessionDisplayState {
    return stateBySessionId.get(sessionId) ?? EMPTY_STATE;
  }

  function store(sessionId: string, state: SessionDisplayState): void {
    if (state.display === null && state.closedAt === null) stateBySessionId.delete(sessionId);
    if (state.display !== null || state.closedAt !== null) stateBySessionId.set(sessionId, state);
    broadcastControl({ type: 'session-displays-changed', id: sessionId, ...state });
  }

  async function storedElementOf(caller: DisplayCaller, element: DisplayRequestElement): Promise<{ ok: true; element: DisplayElement } | DisplayRefusal> {
    if (element.type !== 'image') return { ok: true, element };
    const ingested = await ingestImage(path.resolve(caller.cwd, element.path), caller.id);
    if (!ingested.ok) return ingested;
    const { asset, mime, width, height, hasPreview } = ingested.media;
    if (!isDisplayImageMime(mime)) return { ok: false, status: 400, error: `${path.basename(element.path)} is not a PNG, JPEG, WebP, GIF or SVG picture; show a screenshot or a frame of it here instead, and use show to put the file on a board only when the operator asks for it` };
    return { ok: true, element: { type: 'image', asset, mime, width, height, hasPreview, alt: element.alt } };
  }

  async function storedElementsOf(caller: DisplayCaller, elements: Readonly<Record<string, DisplayRequestElement>>): Promise<StoredElements> {
    const storedEntries = await Promise.all(Object.entries(elements).map(async ([elementId, element]) => [elementId, await storedElementOf(caller, element)] as const));
    const refused = storedEntries.map(([, stored]) => stored).find((stored): stored is DisplayRefusal => !stored.ok);
    if (refused) return refused;
    return { ok: true, elements: Object.fromEntries(storedEntries.flatMap(([elementId, stored]) => (stored.ok ? [[elementId, stored.element]] : []))) };
  }

  function startRequest(sessionId: string): number {
    requestCount += 1;
    latestRequestBySessionId.set(sessionId, requestCount);
    return requestCount;
  }

  function refuseRequest(sessionId: string, requestNumber: number, earlierLatest: number | undefined, refused: DisplayRefusal): DisplayRefusal {
    if (latestRequestBySessionId.get(sessionId) !== requestNumber) return refused;
    if (earlierLatest === undefined) latestRequestBySessionId.delete(sessionId);
    if (earlierLatest !== undefined) latestRequestBySessionId.set(sessionId, earlierLatest);
    return refused;
  }

  async function handle(caller: DisplayCaller, request: AgentDisplayRequest): Promise<DisplayOutcome> {
    const earlierLatest = latestRequestBySessionId.get(caller.id);
    const requestNumber = startRequest(caller.id);
    if (request.command === 'clear') {
      const previous = stateOf(caller.id);
      if (previous.display === null) return { ok: true, reply: { ok: true, note: 'this session shows no display' } };
      store(caller.id, { ...previous, display: null });
      return { ok: true, reply: { ok: true, note: 'cleared the display of this session' } };
    }
    if (!isSessionLive(caller.id)) return REMOVED_SESSION_OUTCOME;
    const stored = await storedElementsOf(caller, request.elements);
    if (!stored.ok) return refuseRequest(caller.id, requestNumber, earlierLatest, stored);
    const display = SessionDisplay.safeParse({ title: request.title, root: request.root, elements: stored.elements, postedAt: now() });
    if (!display.success) return refuseRequest(caller.id, requestNumber, earlierLatest, { ok: false, status: 400, error: display.error.issues.map((issue) => issue.message).join('; ') });
    if (latestRequestBySessionId.get(caller.id) !== requestNumber) return { ok: true, reply: { ok: true, note: 'a later display command of this session replaced this view before it was shown' } };
    if (!isSessionLive(caller.id)) return REMOVED_SESSION_OUTCOME;
    const previous = stateOf(caller.id);
    store(caller.id, { ...previous, display: display.data });
    const wasShown = previous.display !== null && previous.display.postedAt > (previous.closedAt ?? 0);
    const verb = wasShown ? 'replaced the display' : 'showed the display';
    const linkText = display.data.title.replace(/[[\]\\]/g, '\\$&');
    return { ok: true, reply: { ok: true, note: `${verb} in the Display pane beside this session in Focus; show again to replace the whole view, or clear it when it no longer helps; end your message to the operator about this display with the Markdown link [${linkText}](${displayLinkUrl(dashboardOrigin(), caller.id)}) so they can jump to it` } };
  }

  function close(sessionId: string, shownAt: number): void {
    const previous = stateOf(sessionId);
    const closedAt = Math.max(Math.min(shownAt, now()), previous.closedAt ?? 0);
    store(sessionId, { ...previous, closedAt });
  }

  function reopen(sessionId: string): boolean {
    const previous = stateOf(sessionId);
    if (previous.display === null) return false;
    store(sessionId, { ...previous, display: { ...previous.display, postedAt: Math.max(now(), (previous.closedAt ?? 0) + 1) } });
    return true;
  }

  function forget(sessionId: string): void {
    latestRequestBySessionId.delete(sessionId);
    if (!stateBySessionId.has(sessionId)) return;
    store(sessionId, EMPTY_STATE);
  }

  function assetIds(): Set<string> {
    const shownElements = [...stateBySessionId.values()].flatMap((state) => Object.values(state.display?.elements ?? {}));
    return new Set(shownElements.flatMap((element) => (element.type === 'image' ? [element.asset] : [])));
  }

  return {
    handle,
    close,
    reopen,
    forget,
    assetIds,
    snapshotMessage: () => ({ type: 'session-displays-snapshot', sessions: Object.fromEntries(stateBySessionId) }),
  };
}

export type SessionDisplays = ReturnType<typeof createSessionDisplays>;
