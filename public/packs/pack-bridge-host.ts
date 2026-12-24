import { HostToPanel, PACK_LOG_LINES_PER_MINUTE, PanelActionEnvelope, PanelToHost, packStoreAfterSet, packStoreSizeError } from '#shared/contracts/pack-bridge.ts';
import type { PackBridgeTopic, PackBridgeTopicData, PackEngineView, PackPanelAct, PackStoreData, PanelOpenTarget } from '#shared/contracts/pack-bridge.ts';
import { panelActionDecision, panelActionLogText } from '#shared/contracts/pack-action-core.ts';
import type { z } from 'zod';
import { clock } from '#shared/clock.ts';
import { errorMessage } from '#shared/text.ts';
import { didServerMaybeRun, sendControlMsg, sendControlRequest } from '../control-ws.ts';
import { openExternalUrl } from '../external-link.ts';
import { countAttentionByKind } from '../attention-core.ts';
import { unknownOutcomeText } from '../updates-view-core.ts';
import { mineReviewsSnapshot } from '../github/github-store-core.ts';
import { myPrsSnapshot, watchMyPrs } from '../github/my-prs-store.ts';
import { HOME_SERVER } from '../server-url.ts';
import { homeSessionCards, onSessionCardsChanged, sessionName, sessionUIs } from '../session-card/card-registry.ts';
import type { SessionUi } from '../session-card/card-registry.ts';
import { currentThemeColors, onThemeShown } from '../theme.ts';
import { uiState } from '../ui-state-core.ts';
import { subscribeUsage, usageSnapshot } from '../usage/usage-store.ts';
import { packsSnapshot, watchPacksCollection } from '../state/collections/packs.ts';
import { onPackStorePushed, packEngineOf, packStoreOf, requestPackStore, watchPackStores } from '../state/collections/pack-data.ts';
import type { ActionFailure } from '../state/define-action.ts';
import packDataSetAction from '../state/actions/pack-data-set.ts';
import packEngineAction from '../state/actions/pack-engine-action.ts';
import packSessionSendAction from '../state/actions/pack-session-send.ts';
import packSessionStartAction from '../state/actions/pack-session-start.ts';
import { planWindowOf } from '../usage/usage-store-core.ts';

const PANEL_ACTION_TIMEOUT_MS = 120_000;
export const PANEL_HELLO_TIMEOUT_MS = 10_000;
const LOG_RATE_WINDOW_MS = 60_000;
const SPENT_CLICK_CHECK_MS = 200;

type PanelGrant = { id: string; pack: string; reads: readonly PackBridgeTopic[]; acts: readonly PackPanelAct[] };

type PanelConnection = 'waiting' | 'connected' | 'silent';

type BridgedFrame = {
  viewId: string;
  frame: HTMLIFrameElement;
  packName: string;
  panelId: string;
  acts: readonly PackPanelAct[];
  grantedTopics: ReadonlySet<PackBridgeTopic>;
  subscribedTopics: Set<PackBridgeTopic>;
  lastSentJsonByTopic: Map<PackBridgeTopic, string>;
  connection: PanelConnection;
  helloTimer: ReturnType<typeof setTimeout> | null;
  logLineTimesMs: number[];
  lastPostedStoreJson: string | null;
  onSilentChange: (isSilent: boolean) => void;
};

const bridgedFrameByViewId = new Map<string, BridgedFrame>();
const changedTopics = new Set<PackBridgeTopic>();
let isTopicPushQueued = false;
let spentLinkClickTimer: ReturnType<typeof setTimeout> | null = null;
let packBridgeNavigation: { openTerminal: (sessionId: string) => void } | null = null;

export function setPackBridgeNavigation(navigation: { openTerminal: (sessionId: string) => void }): void {
  packBridgeNavigation = navigation;
}

function startableProjectOf(ui: SessionUi): string | null {
  const isProjectSession = ui.card.dataset.workspace === undefined && ui.card.dataset.ephemeral === undefined;
  return isProjectSession ? ui.path : null;
}

const TOPIC_PROJECTIONS: { [Topic in PackBridgeTopic]: (packName: string) => PackBridgeTopicData[Topic] } = {
  sessions: () => ({
    sessions: homeSessionCards().map(([id, ui]) => ({
      id, name: sessionName(ui), agent: ui.agent ?? null, state: ui.currentState, stateSinceMs: ui.stateSince, taskTitle: ui.taskTitle,
      project: startableProjectOf(ui),
    })),
  }),
  focus: () => ({ sessionId: uiState.snapshot().focusedSessionId, view: uiState.snapshot().activeView }),
  theme: () => currentThemeColors(),
  usage: () => ({
    planLimits: Object.entries(usageSnapshot().planLimitsByVendor).flatMap(([vendor, planLimits]) => {
      if (planLimits === null || (vendor !== 'claude' && vendor !== 'codex')) return [];
      return [{ vendor, fiveHour: planWindowOf(planLimits, 'fiveHour'), sevenDay: planWindowOf(planLimits, 'sevenDay') }];
    }),
  }),
  attention: () => {
    const counts = countAttentionByKind(homeSessionCards().map(([, ui]) => ({ state: ui.currentState, unseenOutcome: ui.unseenOutcome ?? null, attentionOwner: ui.attentionOwner })));
    return { waiting: counts.waitingCount, finished: counts.finishedCount, failed: counts.failedCount };
  },
  reviews: () => {
    const { prs, status, sessionsByPrKey } = myPrsSnapshot();
    return mineReviewsSnapshot(prs, status, new Set(sessionsByPrKey.keys()));
  },
  providers: (packName) => {
    const status = packsSnapshot();
    const statusByUrl = new Map((status?.providers ?? []).map((provider) => [provider.url, provider]));
    const urls = status?.packs.find((row) => row.name === packName && row.state === 'approved')?.statusUrls ?? [];
    return { providers: urls.map((url) => statusByUrl.get(url) ?? { url, name: null, incidents: [], checkedAtMs: null, error: null }) };
  },
};

function post(bridged: BridgedFrame, message: z.infer<typeof HostToPanel>): void {
  bridged.frame.contentWindow?.postMessage(message, '*');
}

type TopicFrame = { data: unknown; dataJson: string };

function topicFrame(topic: PackBridgeTopic, packName: string, framesThisTick: Map<string, TopicFrame>): TopicFrame {
  const frameKey = topic === 'providers' ? `${topic}:${packName}` : topic;
  const cached = framesThisTick.get(frameKey);
  if (cached) return cached;
  const data = TOPIC_PROJECTIONS[topic](packName);
  const frame = { data, dataJson: JSON.stringify(data) };
  framesThisTick.set(frameKey, frame);
  return frame;
}

function pushTopic(bridged: BridgedFrame, topic: PackBridgeTopic, framesThisTick: Map<string, TopicFrame> = new Map()): void {
  const { data, dataJson } = topicFrame(topic, bridged.packName, framesThisTick);
  if (bridged.lastSentJsonByTopic.get(topic) === dataJson) return;
  bridged.lastSentJsonByTopic.set(topic, dataJson);
  post(bridged, HostToPanel.parse({ v: 1, kind: 'topic', topic, data }));
}

function pushChangedTopics(): void {
  isTopicPushQueued = false;
  const topics = [...changedTopics];
  changedTopics.clear();
  const framesThisTick = new Map<string, TopicFrame>();
  for (const bridged of bridgedFrameByViewId.values()) {
    for (const topic of topics) {
      if (bridged.subscribedTopics.has(topic)) pushTopic(bridged, topic, framesThisTick);
    }
  }
}

function notePackTopicsChanged(topics: readonly PackBridgeTopic[]): void {
  if (bridgedFrameByViewId.size === 0) return;
  for (const topic of topics) changedTopics.add(topic);
  if (isTopicPushQueued || changedTopics.size === 0) return;
  isTopicPushQueued = true;
  queueMicrotask(pushChangedTopics);
}

onSessionCardsChanged(() => notePackTopicsChanged(['sessions', 'attention']));
uiState.subscribe(() => notePackTopicsChanged(['focus']));
onThemeShown(() => notePackTopicsChanged(['theme']));
subscribeUsage(() => notePackTopicsChanged(['usage']));
watchMyPrs(() => notePackTopicsChanged(['reviews']));
watchPacksCollection(() => notePackTopicsChanged(['providers']));

function storeMessageJsonOf(packName: string): string {
  return JSON.stringify({ data: packStoreOf(packName), engine: packEngineOf(packName) });
}

function postStore(bridged: BridgedFrame, error: string | null): void {
  const storeMessageJson = storeMessageJsonOf(bridged.packName);
  bridged.lastPostedStoreJson = storeMessageJson;
  const { data, engine } = JSON.parse(storeMessageJson) as { data: PackStoreData; engine: PackEngineView };
  post(bridged, { v: 1, kind: 'store', data, engine, error });
}

function postChangedStores(): void {
  for (const bridged of bridgedFrameByViewId.values()) {
    if (bridged.lastPostedStoreJson === null) continue;
    if (bridged.lastPostedStoreJson === storeMessageJsonOf(bridged.packName)) continue;
    postStore(bridged, null);
  }
}

async function sendStore(bridged: BridgedFrame): Promise<void> {
  const outcome = await requestPackStore(bridged.packName);
  postStore(bridged, outcome.ok ? null : outcome.error);
}

function postPushedStore(packName: string): void {
  for (const bridged of bridgedFrameByViewId.values()) {
    if (bridged.packName === packName && bridged.lastPostedStoreJson !== null) postStore(bridged, null);
  }
}

function packDataSetFailureText(failure: ActionFailure): string {
  const reply = failure.refusedReply;
  if (reply === null) return failure.cause;
  if (reply.type !== 'pack-data-set-result') return `unexpected ${reply.type} reply`;
  return reply.error ?? 'the pack store did not answer';
}

async function saveStoreKey(bridged: BridgedFrame, key: string, value: unknown): Promise<void> {
  const sizeError = packStoreSizeError(bridged.packName, packStoreAfterSet(packStoreOf(bridged.packName), key, value));
  if (sizeError !== null) {
    postStore(bridged, sizeError);
    return;
  }
  const outcome = await packDataSetAction({ pack: bridged.packName, key, value, describeFailure: packDataSetFailureText });
  if (!outcome.ok) postStore(bridged, packDataSetFailureText(outcome));
}

async function reloadPackStore(packName: string): Promise<void> {
  const outcome = await requestPackStore(packName);
  if (outcome.ok) postPushedStore(packName);
}

export function reloadOpenPackStores(): void {
  for (const packName of new Set([...bridgedFrameByViewId.values()].map((bridged) => bridged.packName))) void reloadPackStore(packName);
}

onPackStorePushed(postPushedStore);
watchPackStores(postChangedStores);

function writePanelLog(bridged: BridgedFrame, text: string): void {
  const line = `${bridged.packName}/${bridged.panelId} ${text}`;
  console.warn(`[pack] ${line}`);
  sendControlMsg({ type: 'client-log', scope: 'pack', text: line });
}

function stopHelloTimer(bridged: BridgedFrame): void {
  if (bridged.helloTimer !== null) clearTimeout(bridged.helloTimer);
  bridged.helloTimer = null;
}

function setConnection(bridged: BridgedFrame, connection: PanelConnection): void {
  const wasSilent = bridged.connection === 'silent';
  bridged.connection = connection;
  if (wasSilent !== (connection === 'silent')) bridged.onSilentChange(connection === 'silent');
}

function watchHello(bridged: BridgedFrame): void {
  stopHelloTimer(bridged);
  setConnection(bridged, 'waiting');
  bridged.helloTimer = setTimeout(() => {
    bridged.helloTimer = null;
    if (bridged.connection !== 'waiting') return;
    setConnection(bridged, 'silent');
    writePanelLog(bridged, `sent no subscribe within ${PANEL_HELLO_TIMEOUT_MS / 1000} s of opening; a script error or a file the browser could not load stops it before it connects`);
  }, PANEL_HELLO_TIMEOUT_MS);
}

function forwardPanelLog(bridged: BridgedFrame, level: string, text: string): void {
  const nowMs = clock.nowMs();
  bridged.logLineTimesMs = bridged.logLineTimesMs.filter((sentAtMs) => nowMs - sentAtMs < LOG_RATE_WINDOW_MS);
  if (bridged.logLineTimesMs.length >= PACK_LOG_LINES_PER_MINUTE) return;
  bridged.logLineTimesMs.push(nowMs);
  writePanelLog(bridged, `${level}: ${text}`);
}

function isOperatorUsingPanel(bridged: BridgedFrame): boolean {
  return navigator.userActivation.isActive && document.activeElement === bridged.frame;
}

function holdLinksUntilClickLapses(): void {
  spentLinkClickTimer = navigator.userActivation.isActive ? setTimeout(holdLinksUntilClickLapses, SPENT_CLICK_CHECK_MS) : null;
}

function openPanelTarget(bridged: BridgedFrame, target: PanelOpenTarget): void {
  if (!isOperatorUsingPanel(bridged)) {
    forwardPanelLog(bridged, 'warn', 'open ignored: it works only right after a click or key press inside the panel');
    return;
  }
  if ('url' in target && spentLinkClickTimer !== null) {
    forwardPanelLog(bridged, 'warn', 'open ignored: the last click already opened a link');
    return;
  }
  if ('url' in target) {
    openExternalUrl(target.url);
    holdLinksUntilClickLapses();
    return;
  }
  if (sessionUIs.get(target.sessionId)?.server !== HOME_SERVER) {
    forwardPanelLog(bridged, 'warn', `open ignored: no session ${target.sessionId}`);
    return;
  }
  packBridgeNavigation?.openTerminal(target.sessionId);
}

function subscribe(bridged: BridgedFrame, topics: readonly PackBridgeTopic[]): void {
  stopHelloTimer(bridged);
  setConnection(bridged, 'connected');
  bridged.subscribedTopics = new Set(topics.filter((topic) => bridged.grantedTopics.has(topic)));
  bridged.lastSentJsonByTopic.clear();
  bridged.lastPostedStoreJson = null;
  post(bridged, { v: 1, kind: 'hello', granted: [...bridged.subscribedTopics] });
  void sendStore(bridged);
  for (const topic of bridged.subscribedTopics) pushTopic(bridged, topic);
}

function postActionResult(bridged: BridgedFrame, actionId: string, result: Record<string, unknown> | null, error: string | null, isTimedOut = false): void {
  post(bridged, { v: 1, kind: 'action-result', id: actionId, ok: error === null, timedOut: isTimedOut, result, error });
}

function replyErrorOf(type: string, result: Record<string, unknown>): string | null {
  if (result.ok !== false) return null;
  return typeof result.error === 'string' && result.error !== '' ? result.error : `${type} was refused`;
}

const PACK_OWN_ACTIONS = { 'pack-session-start': packSessionStartAction, 'pack-session-send': packSessionSendAction, 'pack-engine-action': packEngineAction } as const;

function isPackOwnActionType(type: string): type is keyof typeof PACK_OWN_ACTIONS {
  return Object.hasOwn(PACK_OWN_ACTIONS, type);
}

function panelActionTimedOutText(type: string): string {
  return `${type} got no answer in time; it may still run, so check before sending it again`;
}

function packOwnActionFailureText(type: string, failure: ActionFailure): string {
  if (failure.refusedReply !== null) return replyErrorOf(type, { ...failure.refusedReply }) ?? `${type} was refused`;
  if (failure.isTimedOut) return panelActionTimedOutText(type);
  return unknownOutcomeText(failure) ?? `${type} failed: ${failure.cause}`;
}

async function runPackOwnAction(bridged: BridgedFrame, actionId: string, type: keyof typeof PACK_OWN_ACTIONS, payload: Record<string, unknown>): Promise<void> {
  const outcome = await PACK_OWN_ACTIONS[type]({
    panelActionKey: `${bridged.viewId}:${actionId}`,
    payload,
    timeoutMs: PANEL_ACTION_TIMEOUT_MS,
    describeFailure: (failure) => packOwnActionFailureText(type, failure),
  });
  if (outcome.ok) {
    postActionResult(bridged, actionId, { ...outcome.reply }, null);
    return;
  }
  const refusedResult = outcome.refusedReply === null ? null : { ...outcome.refusedReply };
  postActionResult(bridged, actionId, refusedResult, packOwnActionFailureText(type, outcome), outcome.isTimedOut);
}

async function runPanelAction(bridged: BridgedFrame, actionId: string, request: unknown): Promise<void> {
  const decision = panelActionDecision({ pack: bridged.packName, panelId: bridged.panelId, acts: bridged.acts }, request);
  if (!decision.ok) {
    postActionResult(bridged, actionId, null, decision.error);
    return;
  }
  sendControlMsg({ type: 'client-log', scope: 'packs', text: panelActionLogText(bridged.viewId, decision.type, decision.payload) });
  if (isPackOwnActionType(decision.type)) {
    await runPackOwnAction(bridged, actionId, decision.type, decision.payload);
    return;
  }
  const reply = await sendControlRequest(decision.type, decision.payload, { timeoutMs: PANEL_ACTION_TIMEOUT_MS }).catch((error: unknown) => errorMessage(error));
  if (typeof reply === 'string' && didServerMaybeRun(reply)) {
    postActionResult(bridged, actionId, null, panelActionTimedOutText(decision.type), true);
    return;
  }
  if (typeof reply === 'string') {
    postActionResult(bridged, actionId, null, unknownOutcomeText({ isTimedOut: false, cause: reply }) ?? `${decision.type} failed: ${reply}`);
    return;
  }
  const result: Record<string, unknown> = { ...reply };
  postActionResult(bridged, actionId, result, replyErrorOf(decision.type, result));
}

function onPanelMessage(event: MessageEvent): void {
  const bridged = [...bridgedFrameByViewId.values()].find((candidate) => candidate.frame.contentWindow !== null && candidate.frame.contentWindow === event.source);
  if (!bridged) return;
  const action = PanelActionEnvelope.safeParse(event.data);
  if (action.success) {
    void runPanelAction(bridged, action.data.id, action.data.request);
    return;
  }
  const request = PanelToHost.safeParse(event.data);
  if (!request.success) return;
  if (request.data.kind === 'store-set') {
    void saveStoreKey(bridged, request.data.key, request.data.value);
    return;
  }
  if (request.data.kind === 'open') {
    openPanelTarget(bridged, request.data.target);
    return;
  }
  if (request.data.kind === 'log') {
    forwardPanelLog(bridged, request.data.level, request.data.text);
    return;
  }
  if (request.data.kind === 'subscribe') subscribe(bridged, request.data.topics);
}

export function bridgePackFrame(viewId: string, frame: HTMLIFrameElement, grant: PanelGrant, onSilentChange: (isSilent: boolean) => void): void {
  if (bridgedFrameByViewId.size === 0) window.addEventListener('message', onPanelMessage);
  const replaced = bridgedFrameByViewId.get(viewId);
  if (replaced) stopHelloTimer(replaced);
  const bridged: BridgedFrame = {
    viewId, frame, packName: grant.pack, panelId: grant.id, acts: grant.acts, grantedTopics: new Set(grant.reads), subscribedTopics: new Set(), lastSentJsonByTopic: new Map(),
    connection: 'waiting', helloTimer: null, logLineTimesMs: [], lastPostedStoreJson: null, onSilentChange,
  };
  bridgedFrameByViewId.set(viewId, bridged);
  if (grant.reads.length > 0) watchHello(bridged);
}
