import { realpath } from 'node:fs/promises';
import path from 'node:path';

import { displayLinkUrl } from '../../shared/board-link.ts';
import { clock } from '../../shared/clock.ts';
import { SessionDisplay, displayHasPickablePage, isDisplayImageMime } from '../../shared/contracts/session-displays.ts';
import type { AgentDisplayReply, AgentDisplayRequest, DisplayElement, DisplayRequestElement, SessionDisplayState } from '../../shared/contracts/session-displays.ts';
import type { BoxMedia } from '../../shared/contracts/whiteboard.ts';
import { previewOpenPath } from '../core/preview-proxy-core.ts';
import { loadableLaterFilePathsOf, unloadedNote } from '../whiteboard/page-bundle.ts';
import type { UnloadedReference } from '../whiteboard/page-bundle.ts';
import { createDisplayPageFollow } from './display-page-follow.ts';
import { createSessionPortDiscoverer } from './session-dev-server.ts';
import type { DiscoverableSession } from './session-dev-server.ts';

type DisplayRefusal = { ok: false; status: number; error: string };
type DisplayOutcome = { ok: true; reply: AgentDisplayReply } | DisplayRefusal;
type IngestedFile = { ok: true; media: Pick<BoxMedia, 'kind' | 'asset' | 'mime' | 'width' | 'height' | 'hasPreview'>; unloaded: readonly UnloadedReference[] } | DisplayRefusal;
type PageFiles = { sourcePath: string; filePaths: readonly string[] };
type StoredElement = { ok: true; element: DisplayElement; note: string | null; pageFiles?: PageFiles } | DisplayRefusal;
type StoredElements = { ok: true; elements: Record<string, DisplayElement>; notes: string[]; pageFilesByElementId: Map<string, PageFiles> } | DisplayRefusal;
type IngestedPage = { ok: true; asset: string; note: string | null; pageFiles: PageFiles } | DisplayRefusal;

interface DisplayCaller {
  id: string;
  cwd: string;
}

interface SessionDisplaysDependencies {
  broadcastControl: (message: Record<string, unknown>) => void;
  isSessionLive: (sessionId: string) => boolean;
  ingestFile: (sourcePath: string, sessionId: string) => Promise<IngestedFile>;
  memberPathsOf: (assetId: string) => readonly string[];
  previewBasePathOf: (sessionId: string, port: number) => string;
  probePreview: (port: number, basePath: string) => Promise<{ problem: string; isBaseProblem: boolean } | null>;
  findSession?: (sessionId: string) => DiscoverableSession | null;
  glimmervoidPorts?: () => readonly number[];
  onShownPortsChanged: () => void;
  dashboardOrigin: () => string;
  logger: Pick<Console, 'warn'>;
  now?: () => number;
}

const EMPTY_STATE: SessionDisplayState = { display: null, closedAt: null };
const REMOVED_SESSION_OUTCOME: DisplayOutcome = { ok: true, reply: { ok: true, note: 'this session was removed, so no display is shown' } };

function serveHintOf(basePath: string, port: number): string {
  return `serve the app on port ${port} under the base path ${basePath} (for example vite --base ${basePath}, or astro dev --base ${basePath}), since Glimmervoid forwards it unchanged`;
}

function shownDisplayOf({ display, closedAt }: SessionDisplayState): SessionDisplayState['display'] {
  return display !== null && display.postedAt > (closedAt ?? 0) ? display : null;
}

async function resolveDiscoveredPort(discoverOnce: () => Promise<readonly number[]>): Promise<{ ok: true; port: number } | DisplayRefusal> {
  const candidatePorts = await discoverOnce();
  if (candidatePorts.length === 0) return { ok: false, status: 409, error: 'no listening dev server was found for this session; start the dev server or pass port explicitly' };
  if (candidatePorts.length > 1) return { ok: false, status: 409, error: `found multiple listening ports for this session (${candidatePorts.join(', ')}); pass port explicitly to choose one` };
  return { ok: true, port: candidatePorts[0] as number };
}

async function storedPortPageOf(
  caller: DisplayCaller,
  shape: { type: 'page'; alt: string; height?: number },
  port: number,
  previewBasePathOf: SessionDisplaysDependencies['previewBasePathOf'],
  probePreview: SessionDisplaysDependencies['probePreview'],
): Promise<StoredElement> {
  const basePath = previewBasePathOf(caller.id, port);
  const probed = await probePreview(port, basePath);
  if (probed !== null) return { ok: false, status: 409, error: probed.isBaseProblem ? `${probed.problem}, so nothing was shown; ${serveHintOf(basePath, port)}, then show it again` : `${probed.problem}; nothing was shown` };
  return { ok: true, element: { ...shape, source: { kind: 'port', port, basePath: previewOpenPath({ sessionId: caller.id, port }) } }, note: `port ${port} is shown under ${basePath}; WebSockets are forwarded too, so the hot reload of a dev server updates the open page by itself, and only a restart of the server needs another show. A paired device opens it at an address of its own: Glimmervoid points the base path there in pages, scripts, styles and headers, but not inside WebSocket messages, so send paths without the base path over a socket` };
}

async function storedImageElementOf(
  caller: DisplayCaller,
  element: Extract<DisplayRequestElement, { type: 'image' }>,
  ingestFile: SessionDisplaysDependencies['ingestFile'],
): Promise<{ ok: true; element: Extract<DisplayElement, { type: 'image' }>; note: null } | DisplayRefusal> {
  const ingested = await ingestFile(path.resolve(caller.cwd, element.path), caller.id);
  if (!ingested.ok) return ingested;
  const { asset, mime, width, height, hasPreview } = ingested.media;
  if (!isDisplayImageMime(mime)) return { ok: false, status: 400, error: `${path.basename(element.path)} is not a PNG, JPEG, WebP, GIF or SVG picture; show an HTML file as a page element, or a screenshot or a frame of it here instead, and use show to put the file on a board only when the operator asks for it` };
  return { ok: true, element: { type: 'image', asset, mime, width, height, hasPreview, alt: element.alt }, note: null };
}

async function storedGalleryElementOf(
  caller: DisplayCaller,
  { pictures }: Extract<DisplayRequestElement, { type: 'gallery' }>,
  ingestFile: SessionDisplaysDependencies['ingestFile'],
): Promise<StoredElement> {
  const storedPictures = await Promise.all(pictures.map(({ path: picturePath, caption }) => storedImageElementOf(caller, { type: 'image', path: picturePath, alt: caption }, ingestFile)));
  const refused = storedPictures.find((stored) => !stored.ok);
  if (refused) return refused;
  return { ok: true, element: { type: 'gallery', pictures: storedPictures.flatMap((stored) => (stored.ok ? [stored.element] : [])) }, note: null };
}

function storedPictureElementOf(caller: DisplayCaller, element: Exclude<DisplayRequestElement, { type: 'page' }>, ingestFile: SessionDisplaysDependencies['ingestFile']): Promise<StoredElement> | StoredElement {
  if (element.type === 'gallery') return storedGalleryElementOf(caller, element, ingestFile);
  if (element.type !== 'image') return { ok: true, element, note: null };
  return storedImageElementOf(caller, element, ingestFile);
}

function assetIdsOfElement(element: DisplayElement): string[] {
  if (element.type === 'image') return [element.asset];
  if (element.type === 'gallery') return element.pictures.map((picture) => picture.asset);
  return element.type === 'page' && element.source.kind === 'file' ? [element.source.asset] : [];
}

function shownDisplayHasPort(state: SessionDisplayState, port: number): boolean {
  return Object.values(shownDisplayOf(state)?.elements ?? {}).some((element) => element.type === 'page' && element.source.kind === 'port' && element.source.port === port);
}

function shownDisplayHasPage(state: SessionDisplayState): boolean {
  return displayHasPickablePage(shownDisplayOf(state));
}

export function createSessionDisplays({ broadcastControl, isSessionLive, ingestFile, memberPathsOf, previewBasePathOf, probePreview, findSession, glimmervoidPorts, onShownPortsChanged, dashboardOrigin, logger, now = clock.nowMs }: SessionDisplaysDependencies) {
  const discoverPorts = findSession ? createSessionPortDiscoverer({ findSession, glimmervoidPorts: glimmervoidPorts ?? (() => []), logger }) : async () => [];
  const stateBySessionId = new Map<string, SessionDisplayState>();
  const latestRequestBySessionId = new Map<string, number>();
  const pageFilesByElementIdBySessionId = new Map<string, Map<string, PageFiles>>();
  const pageFollow = createDisplayPageFollow({ refreshPage, logger });
  let requestCount = 0;

  function stateOf(sessionId: string): SessionDisplayState {
    return stateBySessionId.get(sessionId) ?? EMPTY_STATE;
  }

  function store(sessionId: string, state: SessionDisplayState): void {
    if (state.display === null && state.closedAt === null) stateBySessionId.delete(sessionId);
    if (state.display !== null || state.closedAt !== null) stateBySessionId.set(sessionId, state);
    if (state.display === null) pageFilesByElementIdBySessionId.delete(sessionId);
    followShownPages(sessionId);
    onShownPortsChanged();
    broadcastControl({ type: 'session-displays-changed', id: sessionId, ...state });
  }

  function followShownPages(sessionId: string): void {
    const pageFilesByElementId = shownDisplayOf(stateOf(sessionId)) === null ? undefined : pageFilesByElementIdBySessionId.get(sessionId);
    pageFollow.follow(sessionId, [...pageFilesByElementId ?? []].map(([elementId, { filePaths }]) => ({ elementId, filePaths })));
  }

  async function ingestPage(sessionId: string, sourcePath: string): Promise<IngestedPage> {
    const ingested = await ingestFile(sourcePath, sessionId);
    if (!ingested.ok) return ingested;
    const { kind, asset } = ingested.media;
    if (kind !== 'page') return { ok: false, status: 400, error: `${path.basename(sourcePath)} is not an HTML page; show a picture as an image element` };
    const memberFilePaths = memberPathsOf(asset).map((memberPath) => path.resolve(path.dirname(sourcePath), memberPath));
    const namedPaths = [path.dirname(sourcePath), sourcePath, ...memberFilePaths, ...loadableLaterFilePathsOf(sourcePath, ingested.unloaded)];
    const linkTargets = await Promise.all(namedPaths.map((namedPath) => realpath(namedPath).catch(() => namedPath)));
    const filePaths = [...new Set([...namedPaths, ...linkTargets])];
    return { ok: true, asset, note: unloadedNote(ingested.unloaded), pageFiles: { sourcePath, filePaths } };
  }

  async function refreshPage(sessionId: string, elementId: string): Promise<void> {
    const pageFiles = pageFilesByElementIdBySessionId.get(sessionId)?.get(elementId);
    if (pageFiles === undefined) return;
    const ingested = await ingestPage(sessionId, pageFiles.sourcePath);
    const pageFilesByElementId = pageFilesByElementIdBySessionId.get(sessionId);
    if (!ingested.ok && ingested.status >= 500) throw new Error(ingested.error);
    if (!ingested.ok || pageFilesByElementId?.get(elementId) !== pageFiles) return;
    pageFilesByElementId.set(elementId, ingested.pageFiles);
    const state = stateOf(sessionId);
    const element = state.display?.elements[elementId];
    if (state.display === null || element?.type !== 'page' || element.source.kind !== 'file') return;
    if (element.source.asset === ingested.asset) {
      followShownPages(sessionId);
      return;
    }
    const refreshedElement = { ...element, source: { kind: 'file' as const, asset: ingested.asset } };
    store(sessionId, { ...state, display: { ...state.display, elements: { ...state.display.elements, [elementId]: refreshedElement } } });
  }

  async function storedPageOf(caller: DisplayCaller, { path: pagePath, port, height, alt }: Extract<DisplayRequestElement, { type: 'page' }>, discoverOnce: () => Promise<readonly number[]>): Promise<StoredElement> {
    const shape = { type: 'page' as const, alt, ...(height === undefined ? {} : { height }) };
    if (port !== undefined) return storedPortPageOf(caller, shape, port, previewBasePathOf, probePreview);
    if (pagePath === undefined) {
      const discovered = await resolveDiscoveredPort(discoverOnce);
      if (!discovered.ok) return discovered;
      return storedPortPageOf(caller, shape, discovered.port, previewBasePathOf, probePreview);
    }
    const ingested = await ingestPage(caller.id, path.resolve(caller.cwd, pagePath));
    if (!ingested.ok) return ingested;
    const followNote = `${path.basename(pagePath)} is followed: saving it, or a script or style it uses, reloads it in the pane without another show`;
    return { ok: true, element: { ...shape, source: { kind: 'file', asset: ingested.asset } }, note: [followNote, ingested.note].filter((note) => note !== null).join('. '), pageFiles: ingested.pageFiles };
  }

  async function storedElementOf(caller: DisplayCaller, element: DisplayRequestElement, discoverOnce: () => Promise<readonly number[]>): Promise<StoredElement> {
    if (element.type === 'page') return storedPageOf(caller, element, discoverOnce);
    return storedPictureElementOf(caller, element, ingestFile);
  }

  async function storedElementsOf(caller: DisplayCaller, elements: Readonly<Record<string, DisplayRequestElement>>): Promise<StoredElements> {
    let discoveryPromise: Promise<readonly number[]> | null = null;
    const discoverOnce = () => (discoveryPromise ??= discoverPorts(caller));
    const storedEntries = await Promise.all(Object.entries(elements).map(async ([elementId, element]) => [elementId, await storedElementOf(caller, element, discoverOnce)] as const));
    const refused = storedEntries.map(([, stored]) => stored).find((stored): stored is DisplayRefusal => !stored.ok);
    if (refused) return refused;
    return {
      ok: true,
      elements: Object.fromEntries(storedEntries.flatMap(([elementId, stored]) => (stored.ok ? [[elementId, stored.element]] : []))),
      pageFilesByElementId: new Map(storedEntries.flatMap(([elementId, stored]) => (stored.ok && stored.pageFiles !== undefined ? [[elementId, stored.pageFiles]] : []))),
      notes: storedEntries.flatMap(([, stored]) => (stored.ok && stored.note !== null ? [stored.note] : [])),
    };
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
    pageFilesByElementIdBySessionId.set(caller.id, stored.pageFilesByElementId);
    store(caller.id, { ...previous, display: display.data });
    pageFollow.refreshSoon(caller.id);
    const verb = shownDisplayOf(previous) !== null ? 'replaced the display' : 'showed the display';
    const linkText = display.data.title.replace(/[[\]\\]/g, '\\$&');
    return { ok: true, reply: { ok: true, note: `${verb} in the Display pane beside this session in Focus; show again to replace the whole view, or clear it when it no longer helps; end your message to the operator about this display with the Markdown link [${linkText}](${displayLinkUrl(dashboardOrigin(), caller.id)}) so they can jump to it${stored.notes.map((note) => `. ${note}`).join('')}` } };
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
    return new Set(shownElements.flatMap(assetIdsOfElement));
  }

  return {
    handle,
    close,
    reopen,
    forget,
    assetIds,
    isPortShown: (sessionId: string, port: number) => shownDisplayHasPort(stateOf(sessionId), port),
    hasShownPage: (sessionId: string) => shownDisplayHasPage(stateOf(sessionId)),
    stop: pageFollow.stop,
    snapshotMessage: () => ({ type: 'session-displays-snapshot', sessions: Object.fromEntries(stateBySessionId) }),
  };
}

export type SessionDisplays = ReturnType<typeof createSessionDisplays>;
