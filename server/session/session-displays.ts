import { realpath } from 'node:fs/promises';
import path from 'node:path';

import { displayLinkUrl } from '../../shared/board-link.ts';
import { clock } from '../../shared/clock.ts';
import { SessionDisplay, displayHasPickablePage, isDisplayImageMime, isStructuredChoicesElement } from '../../shared/contracts/session-displays.ts';
import type { AgentDisplayReply, AgentDisplayRequest, DisplayElement, DisplayRequestElement, DisplayViewMove } from '../../shared/contracts/session-displays.ts';
import type { BoxMedia } from '../../shared/contracts/whiteboard.ts';
import { previewOpenPath } from '../core/preview-proxy-core.ts';
import { loadableLaterFilePathsOf, unloadedNote } from '../whiteboard/page-bundle.ts';
import type { UnloadedReference } from '../whiteboard/page-bundle.ts';
import type { DisplaySubmission } from '../../shared/contracts/session-displays.ts';
import { submitDisplayElement } from './display-submit-core.ts';
import type { SubmitElementArgs } from './display-submit-core.ts';
import { createDisplayPageFollow } from './display-page-follow.ts';
import { createSessionPortDiscoverer } from './session-dev-server.ts';
import type { DiscoverableSession } from './session-dev-server.ts';
import { heldMarksNotes, markedStateOf, withCheckedItem, withHeldMarks } from './core/checklist-marks-core.ts';
import { followedPageFilesOf, shownViewOf, stateOfKept, viewIndexAfter, withNewView, withReplacedView, withShownIndex } from './core/kept-views-core.ts';
import type { KeptViews, OperatorMark, PageFiles } from './core/kept-views-core.ts';
import { createKeptViewsStore } from './kept-views-store.ts';

type DisplayRefusal = { ok: false; status: number; error: string };
type DisplayOutcome = { ok: true; reply: AgentDisplayReply } | DisplayRefusal;
type IngestedFile = { ok: true; media: Pick<BoxMedia, 'kind' | 'asset' | 'mime' | 'width' | 'height' | 'hasPreview'>; unloaded: readonly UnloadedReference[] } | DisplayRefusal;
type StoredElement = { ok: true; element: DisplayElement; note: string | null; pageFiles?: PageFiles } | DisplayRefusal;
type StoredElements = { ok: true; elements: Record<string, DisplayElement>; notes: string[]; pageFilesByElementId: Record<string, PageFiles> } | DisplayRefusal;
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
  keptViewsFolder?: string | null;
  logger: Pick<Console, 'warn'>;
  now?: () => number;
}

const REMOVED_SESSION_OUTCOME: DisplayOutcome = { ok: true, reply: { ok: true, note: 'this session was removed, so no display is shown' } };

function serveHintOf(basePath: string, port: number): string {
  return `serve the app on port ${port} under the base path ${basePath} (for example vite --base ${basePath}, or astro dev --base ${basePath}), since Glimmervoid forwards it unchanged`;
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

function assetIdsOfKept(everyKept: readonly KeptViews[]): Set<string> {
  const keptElements = everyKept.flatMap(({ views }) => views.flatMap(({ display }) => Object.values(display.elements)));
  return new Set(keptElements.flatMap(assetIdsOfElement));
}

function shownDisplayHasPort(kept: KeptViews, port: number): boolean {
  return Object.values(shownViewOf(kept)?.display.elements ?? {}).some((element) => element.type === 'page' && element.source.kind === 'port' && element.source.port === port);
}

function shownDisplayHasPage(kept: KeptViews): boolean {
  return displayHasPickablePage(shownViewOf(kept)?.display ?? null);
}

function createRequestOrder() {
  const latestBySessionId = new Map<string, number>();
  let requestCount = 0;
  return {
    start(sessionId: string) {
      const earlierLatest = latestBySessionId.get(sessionId);
      requestCount += 1;
      const requestNumber = requestCount;
      latestBySessionId.set(sessionId, requestNumber);
      const isLatest = () => latestBySessionId.get(sessionId) === requestNumber;
      const refuse = (refused: DisplayRefusal): DisplayRefusal => {
        if (!isLatest()) return refused;
        if (earlierLatest === undefined) latestBySessionId.delete(sessionId);
        if (earlierLatest !== undefined) latestBySessionId.set(sessionId, earlierLatest);
        return refused;
      };
      return { isLatest, refuse };
    },
    forget: (sessionId: string) => latestBySessionId.delete(sessionId),
  };
}

async function portProblemsOf(
  sessionId: string,
  elements: SessionDisplay['elements'],
  previewBasePathOf: SessionDisplaysDependencies['previewBasePathOf'],
  probePreview: SessionDisplaysDependencies['probePreview'],
): Promise<string[]> {
  const ports = new Set(Object.values(elements).flatMap((element) => (element.type === 'page' && element.source.kind === 'port' ? [element.source.port] : [])));
  const problems = await Promise.all([...ports].map(async (port) => {
    const basePath = previewBasePathOf(sessionId, port);
    const probed = await probePreview(port, basePath);
    if (probed === null) return [];
    return [probed.isBaseProblem ? `${probed.problem}; ${serveHintOf(basePath, port)}, then show it again` : probed.problem];
  }));
  return problems.flat();
}

function restoreRefusalOf(kept: KeptViews): DisplayRefusal {
  if (kept.views.length === 0) return { ok: false, status: 409, error: 'this session has no display to restore' };
  return { ok: false, status: 409, error: `this session keeps no view that far back; stepsBack goes up to ${kept.views.length - 1 - kept.shownIndex}` };
}

function restoreHintOf(kept: KeptViews): string {
  return kept.views.length < 2 ? '' : `. This session keeps ${kept.views.length} views; restore with stepsBack 1 brings back the one before`;
}

interface AnswerChoiceArgs {
  kept: KeptViews;
  elementId: string;
  choices: readonly string[];
  note: string | undefined;
  answeredAt: number;
  deliver: (resolved: { title: string; prompt?: string; choices: readonly string[]; note?: string }) => { ok: true } | { ok: false; error: string };
}

type ChoicesDisplayElement = Extract<DisplayElement, { type: 'choices' }>;

function validateChoiceAnswer(
  element: ChoicesDisplayElement,
  choices: readonly string[],
  trimmedNote: string | undefined,
): { ok: true; uniqueChoices: string[] } | { ok: false; error: string } {
  if (!isStructuredChoicesElement(element)) return { ok: false, error: 'That choices list is read-only' };
  if (element.answer !== undefined) return { ok: false, error: 'This question has already been answered' };
  if (trimmedNote && element.allowNote !== true) return { ok: false, error: 'This question does not accept a note' };
  const validLabels = new Set(element.options.map((option) => option.label));
  const uniqueChoices = [...new Set(choices)];
  if (uniqueChoices.length === 0 || uniqueChoices.some((label) => !validLabels.has(label))) return { ok: false, error: 'Choose from the listed options' };
  if (!element.allowMultiple && uniqueChoices.length > 1) return { ok: false, error: 'Select one option' };
  return { ok: true, uniqueChoices };
}

function answerDisplayChoice({ kept, elementId, choices, note, answeredAt, deliver }: AnswerChoiceArgs): { ok: true; next: KeptViews } | { ok: false; error: string } {
  const view = shownViewOf(kept);
  if (view === null) return { ok: false, error: 'This session has no display shown' };
  const element = view.display.elements[elementId];
  if (element?.type !== 'choices') return { ok: false, error: 'That choice question is no longer on display' };
  const trimmedNote = note?.trim();
  const validated = validateChoiceAnswer(element, choices, trimmedNote);
  if (!validated.ok) return validated;
  const answeredElement: DisplayElement = {
    ...element,
    answer: { choices: validated.uniqueChoices, ...(trimmedNote ? { note: trimmedNote } : {}), answeredAt },
  };
  const nextDisplay = { ...view.display, elements: { ...view.display.elements, [elementId]: answeredElement } };
  const delivery = deliver({ title: view.display.title, prompt: element.prompt, choices: validated.uniqueChoices, note: trimmedNote || undefined });
  if (!delivery.ok) return delivery;
  return { ok: true, next: withReplacedView(kept, kept.shownIndex, { ...view, display: nextDisplay }) };
}

function applyElementSubmission(
  store: (sessionId: string, kept: KeptViews) => void,
  kept: KeptViews,
  sessionId: string,
  args: Omit<SubmitElementArgs, 'kept'>,
): { ok: true } | { ok: false; error: string } {
  const outcome = submitDisplayElement({ kept, ...args });
  if (outcome.ok) store(sessionId, outcome.next);
  return outcome.ok ? { ok: true } : outcome;
}

function applyChoiceAnswer(
  store: (sessionId: string, kept: KeptViews) => void,
  kept: KeptViews,
  sessionId: string,
  args: Omit<AnswerChoiceArgs, 'kept'>,
): { ok: true } | { ok: false; error: string } {
  const outcome = answerDisplayChoice({ kept, ...args });
  if (outcome.ok) store(sessionId, outcome.next);
  return outcome.ok ? { ok: true } : outcome;
}

async function followedPathsOf(sourcePath: string, memberPaths: readonly string[], unloaded: Parameters<typeof loadableLaterFilePathsOf>[1]): Promise<string[]> {
  const memberFilePaths = memberPaths.map((memberPath) => path.resolve(path.dirname(sourcePath), memberPath));
  const namedPaths = [path.dirname(sourcePath), sourcePath, ...memberFilePaths, ...loadableLaterFilePathsOf(sourcePath, unloaded)];
  const linkTargets = await Promise.all(namedPaths.map((namedPath) => realpath(namedPath).catch(() => namedPath)));
  return [...new Set([...namedPaths, ...linkTargets])];
}

function applyItemCheck(
  store: (sessionId: string, kept: KeptViews) => void,
  kept: KeptViews,
  sessionId: string,
  mark: OperatorMark,
): { ok: true } | { ok: false; error: string } {
  const outcome = withCheckedItem(kept, mark);
  if (outcome.ok) store(sessionId, outcome.next);
  return outcome.ok ? { ok: true } : outcome;
}

export function createSessionDisplays({ broadcastControl, isSessionLive, ingestFile, memberPathsOf, previewBasePathOf, probePreview, findSession, glimmervoidPorts, onShownPortsChanged, dashboardOrigin, keptViewsFolder = null, logger, now = clock.nowMs }: SessionDisplaysDependencies) {
  const discoverPorts = findSession ? createSessionPortDiscoverer({ findSession, glimmervoidPorts: glimmervoidPorts ?? (() => []), logger }) : async () => [];
  const keptViews = createKeptViewsStore({ folder: keptViewsFolder, logger });
  const { keptOf } = keptViews;
  const requestOrder = createRequestOrder();
  const pageFollow = createDisplayPageFollow({ refreshPage, logger });

  for (const [sessionId] of keptViews.entries()) followShownPages(sessionId);

  function store(sessionId: string, kept: KeptViews): void {
    keptViews.set(sessionId, kept);
    announce(sessionId);
  }

  function announce(sessionId: string): void {
    followShownPages(sessionId);
    onShownPortsChanged();
    broadcastControl({ type: 'session-displays-changed', id: sessionId, ...markedStateOf(keptOf(sessionId)) });
  }

  function followShownPages(sessionId: string): void {
    pageFollow.follow(sessionId, Object.entries(followedPageFilesOf(keptOf(sessionId))).map(([elementId, { filePaths }]) => ({ elementId, filePaths })));
  }

  async function ingestPage(sessionId: string, sourcePath: string): Promise<IngestedPage> {
    const ingested = await ingestFile(sourcePath, sessionId);
    if (!ingested.ok) return ingested;
    const { kind, asset } = ingested.media;
    if (kind !== 'page') return { ok: false, status: 400, error: `${path.basename(sourcePath)} is not an HTML page; show a picture as an image element` };
    const filePaths = await followedPathsOf(sourcePath, memberPathsOf(asset), ingested.unloaded);
    return { ok: true, asset, note: unloadedNote(ingested.unloaded), pageFiles: { sourcePath, filePaths } };
  }

  async function refreshPage(sessionId: string, elementId: string): Promise<void> {
    const pageFiles = followedPageFilesOf(keptOf(sessionId))[elementId];
    if (pageFiles === undefined) return;
    const ingested = await ingestPage(sessionId, pageFiles.sourcePath);
    if (!ingested.ok && ingested.status >= 500) throw new Error(ingested.error);
    const kept = keptOf(sessionId);
    const view = shownViewOf(kept);
    if (!ingested.ok || view?.pageFilesByElementId[elementId] !== pageFiles) return;
    const element = view.display.elements[elementId];
    if (element?.type !== 'page' || element.source.kind !== 'file') return;
    const pageFilesByElementId = { ...view.pageFilesByElementId, [elementId]: ingested.pageFiles };
    if (element.source.asset === ingested.asset) {
      keptViews.set(sessionId, withReplacedView(kept, kept.shownIndex, { ...view, pageFilesByElementId }));
      followShownPages(sessionId);
      return;
    }
    const refreshedElement = { ...element, source: { kind: 'file' as const, asset: ingested.asset } };
    const display = { ...view.display, elements: { ...view.display.elements, [elementId]: refreshedElement } };
    store(sessionId, withReplacedView(kept, kept.shownIndex, { display, pageFilesByElementId }));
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
      pageFilesByElementId: Object.fromEntries(storedEntries.flatMap(([elementId, stored]) => (stored.ok && stored.pageFiles !== undefined ? [[elementId, stored.pageFiles]] : []))),
      notes: storedEntries.flatMap(([, stored]) => (stored.ok && stored.note !== null ? [stored.note] : [])),
    };
  }

  async function handle(caller: DisplayCaller, request: AgentDisplayRequest): Promise<DisplayOutcome> {
    const { isLatest, refuse } = requestOrder.start(caller.id);
    if (request.command === 'restore') return restore(caller, request.stepsBack ?? 0, refuse);
    if (request.command === 'clear') {
      const kept = keptOf(caller.id);
      if (stateOfKept(kept).display === null) return { ok: true, reply: { ok: true, note: 'this session shows no display' } };
      store(caller.id, { ...kept, isCleared: true });
      return { ok: true, reply: { ok: true, note: 'cleared the display of this session' } };
    }
    if (!isSessionLive(caller.id)) return REMOVED_SESSION_OUTCOME;
    const stored = await storedElementsOf(caller, request.elements);
    if (!stored.ok) return refuse(stored);
    const display = SessionDisplay.safeParse({ title: request.title, root: request.root, elements: stored.elements, postedAt: now() });
    if (!display.success) return refuse({ ok: false, status: 400, error: display.error.issues.map((issue) => issue.message).join('; ') });
    if (!isLatest()) return { ok: true, reply: { ok: true, note: 'a later display command of this session replaced this view before it was shown' } };
    if (!isSessionLive(caller.id)) return REMOVED_SESSION_OUTCOME;
    const previous = keptOf(caller.id);
    const { kept: shown, heldMarks } = withHeldMarks(withNewView(previous, { display: display.data, pageFilesByElementId: stored.pageFilesByElementId }));
    store(caller.id, shown);
    stored.notes.push(...heldMarksNotes(heldMarks));
    pageFollow.refreshSoon(caller.id);
    const verb = shownViewOf(previous) !== null ? 'replaced the display' : 'showed the display';
    const linkText = display.data.title.replace(/[[\]\\]/g, '\\$&');
    return { ok: true, reply: { ok: true, note: `${verb} in the Display pane beside this session in Focus; show again to replace the whole view, or clear it when it no longer helps; end your message to the operator about this display with the Markdown link [${linkText}](${displayLinkUrl(dashboardOrigin(), caller.id)}) so they can jump to it${stored.notes.map((note) => `. ${note}`).join('')}${restoreHintOf(keptOf(caller.id))}` } };
  }

  async function restore(caller: DisplayCaller, stepsBack: number, refuse: (refused: DisplayRefusal) => DisplayRefusal): Promise<DisplayOutcome> {
    const kept = keptOf(caller.id);
    const restored = withShownIndex(kept, kept.shownIndex + stepsBack, now());
    const display = restored === null ? undefined : shownViewOf(restored)?.display;
    if (restored === null || display === undefined) return refuse(restoreRefusalOf(kept));
    store(caller.id, withHeldMarks(restored).kept);
    const problems = await portProblemsOf(caller.id, display.elements, previewBasePathOf, probePreview);
    return { ok: true, reply: { ok: true, note: [`showed the view "${display.title}" again in the Display pane`, ...problems].join('. ') } };
  }

  function close(sessionId: string, shownAt: number): void {
    const kept = keptOf(sessionId);
    store(sessionId, { ...kept, closedAt: Math.max(Math.min(shownAt, now()), kept.closedAt ?? 0) });
  }

  function reopen(sessionId: string, view: DisplayViewMove): boolean {
    const kept = keptOf(sessionId);
    const reopened = withShownIndex(kept, viewIndexAfter(kept, view), now());
    if (reopened === null) return shownViewOf(kept) !== null;
    store(sessionId, withHeldMarks(reopened).kept);
    return true;
  }

  function forget(sessionId: string): void {
    requestOrder.forget(sessionId);
    if (keptViews.remove(sessionId)) announce(sessionId);
  }

  async function forgetClosedSessions(isSessionClosed: (sessionId: string) => boolean): Promise<void> {
    for (const [sessionId] of keptViews.entries().filter(([keptSessionId]) => isSessionClosed(keptSessionId))) forget(sessionId);
  }

  return {
    handle, close, reopen, forget, forgetClosedSessions,
    answerChoice: (sessionId: string, elementId: string, choices: readonly string[], note: string | undefined, deliver: AnswerChoiceArgs['deliver']) => applyChoiceAnswer(store, keptOf(sessionId), sessionId, { elementId, choices, note, answeredAt: now(), deliver }),
    checkItem: (sessionId: string, mark: OperatorMark) => applyItemCheck(store, keptOf(sessionId), sessionId, mark),
    submitElement: (sessionId: string, elementId: string, submission: DisplaySubmission, deliver: SubmitElementArgs['deliver']) => applyElementSubmission(store, keptOf(sessionId), sessionId, { elementId, submission, answeredAt: now(), deliver }),
    assetIds: () => (keptViews.isEveryFileRead ? assetIdsOfKept(keptViews.entries().map(([, kept]) => kept)) : null),
    isPortShown: (sessionId: string, port: number) => shownDisplayHasPort(keptOf(sessionId), port), hasShownPage: (sessionId: string) => shownDisplayHasPage(keptOf(sessionId)),
    stop: (): Promise<void> => { pageFollow.stop(); return keptViews.stop(); },
    snapshotMessage: () => ({ type: 'session-displays-snapshot', sessions: Object.fromEntries(keptViews.entries().map(([sessionId, kept]) => [sessionId, markedStateOf(kept)])) }),
  };
}

export type SessionDisplays = ReturnType<typeof createSessionDisplays>;
