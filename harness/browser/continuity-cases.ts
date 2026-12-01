import assert from 'node:assert/strict';
import type { Locator, Page } from 'playwright-core';
import type { CLIENT_MESSAGE_CLASS, CollectionName } from '#shared/contracts/control/message-classes.ts';
import type { Layout } from './cases-core.ts';
import { toggleChatView } from './chat-page.ts';
import { ACTION_CONTINUITY_STUBS, COLLECTION_CONTINUITY_STUBS } from './continuity-stubs.ts';
import type { ControlFaultController } from './continuity.ts';

type MutatingClientMessageType = {
  [Type in keyof typeof CLIENT_MESSAGE_CLASS]: (typeof CLIENT_MESSAGE_CLASS)[Type] extends 'mutating' ? Type : never;
}[keyof typeof CLIENT_MESSAGE_CLASS];

export type ActionCheckId = 'C1' | 'C2' | 'C5';
export type CollectionCheckId = 'C3' | 'C4';

export interface ContinuityCaseContext {
  page: Page;
  layout: Layout;
  sessionId: string;
  projectDirectory: string;
  faults: ControlFaultController;
}

export interface ActionCaseHandle {
  cleanup: () => Promise<void>;
}

export interface CollectionCaseHandle {
  listSelector: string;
  scrollSelector: string;
  focusSelector: string | null;
  observeRemovedNodesOnC4?: boolean;
  allowControlRequestsOnC4?: boolean;
  switchAwayAndBack: () => Promise<void>;
  verifyAfterReturn?: () => Promise<string | null>;
  cleanup: () => Promise<void>;
}

export interface ActionContinuityCase {
  name: MutatingClientMessageType;
  checks: readonly ActionCheckId[];
  stub?: boolean;
  prepare: (ctx: ContinuityCaseContext, check: ActionCheckId) => Promise<ActionCaseHandle>;
}

export interface CollectionContinuityCase {
  name: CollectionName;
  checks: readonly CollectionCheckId[];
  stub?: boolean;
  prepare: (ctx: ContinuityCaseContext, check: CollectionCheckId) => Promise<CollectionCaseHandle>;
}

const PHONE_MORE_SELECTOR = 'button.phone-nav-item[aria-expanded]';
const PHONE_BOARD_TAB_SELECTOR = 'button.phone-nav-item[data-screen="board"]';
const PHONE_SESSION_TAB_SELECTOR = 'button.phone-nav-item[data-screen="terminal"]';
const PHONE_BACK_SELECTOR = 'button[data-action="back-to-board"]';

const MODULE_URLS = {
  defineCollection: '/state/define-collection.ts',
  ingest: '/state/ingest.ts',
  seq: '/state/seq.ts',
  settingsCollection: '/state/collections/settings.ts',
  sessionsCollection: '/state/collections/sessions.ts',
  studioCollection: '/state/collections/studio.ts',
  chatOutboxCollection: '/state/collections/chat-outbox.ts',
  packsCollection: '/state/collections/packs.ts',
  packDataCollection: '/state/collections/pack-data.ts',
  packBridgeHost: '/packs/pack-bridge-host.ts',
  repoRootsAdder: '/onboarding/repo-roots-adder.ts',
  studioGuide: '/board-session/studio-guide.ts',
  reviewReader: '/review/review-reader.ts',
  docEditor: '/doc-editor/doc-editor.ts',
  sessionDocsCollection: '/state/collections/session-docs.ts',
  askCard: '/board-session/ask-card.ts',
  boardAskAnswer: '/state/actions/board-ask-answer.ts',
  repositoryClonesCollection: '/state/collections/repository-clones.ts',
  secretsCollection: '/state/collections/secrets.ts',
  sessionWakes: '/session-card/session-wakes.ts',
  sessionWakesCollection: '/state/collections/session-wakes.ts',
  settingsBridge: '/settings/settings-panel-bridge.ts',
  agentLogins: '/agent-logins.ts',
  secretsSettings: '/secrets/secrets-settings.ts',
  serverPower: '/server-power.ts',
  healthMonitor: '/health-monitor.ts',
  reviewStore: '/review/review-store.ts',
  previewPage: '/preview/preview-page.ts',
  pageRegistry: '/page-registry.ts',
  secretApprovalsCollection: '/state/collections/secret-approvals.ts',
  dialogs: '/dialogs.ts',
  agentAccountsCollection: '/state/collections/agent-accounts.ts',
  addRepoRoots: '/state/actions/add-repo-roots.ts',
  addSession: '/state/actions/add-session.ts',
  agentAccountDefault: '/state/actions/agent-account-default.ts',
  agentAccountRemove: '/state/actions/agent-account-remove.ts',
  agentAccountRename: '/state/actions/agent-account-rename.ts',
  agentLaneAccount: '/state/actions/agent-lane-account.ts',
  answerApproval: '/state/actions/answer-approval.ts',
  branchSpawn: '/state/actions/branch-spawn.ts',
  chatCancel: '/state/actions/chat-cancel.ts',
  chatSend: '/state/actions/chat-send.ts',
  chatStop: '/state/actions/chat-stop.ts',
  codemapFolderSet: '/state/actions/codemap-folder-set.ts',
  decideApproval: '/state/actions/decide-approval.ts',
  deleteHook: '/state/actions/delete-hook.ts',
  openIssueSession: '/state/actions/open-issue-session.ts',
  packApprove: '/state/actions/pack-approve.ts',
  packFolderRemove: '/state/actions/pack-folder-remove.ts',
  packLaunch: '/state/actions/pack-launch.ts',
  packSourceEnable: '/state/actions/pack-source-enable.ts',
  packSourceRemove: '/state/actions/pack-source-remove.ts',
  planDecision: '/state/actions/plan-decision.ts',
  removeSession: '/state/actions/remove-session.ts',
  renameSession: '/state/actions/rename-session.ts',
  restart: '/state/actions/restart.ts',
  saveHook: '/state/actions/save-hook.ts',
  studioMainEnsure: '/state/actions/studio-main-ensure.ts',
  studioProgressAsk: '/state/actions/studio-progress-ask.ts',
  switchSessionAgent: '/state/actions/switch-session-agent.ts',
  updateApply: '/state/actions/update-apply.ts',
  updateCheck: '/state/actions/update-check.ts',
  updateSettings: '/state/actions/update-settings.ts',
} as const;

async function preloadModules(page: Page, urls: readonly string[]): Promise<void> {
  await page.evaluate(async (moduleUrls) => {
    const existingCache = Reflect.get(window, '__continuityModules') as Record<string, unknown> | undefined;
    const cache = existingCache ?? {};
    Reflect.set(window, '__continuityModules', cache);
    for (const url of moduleUrls) {
      if (cache[url]) continue;
      cache[url] = await import(url);
    }
  }, [...urls]);
}

async function readActiveActionValue(page: Page): Promise<string> {
  return page.evaluate(() => {
    const action = Reflect.get(window, '__continuityActiveAction') as { readValue: () => string } | undefined;
    return action ? action.readValue() : '';
  });
}

async function openFocusBoard(page: Page, layout: Layout): Promise<void> {
  if (layout === 'phone') {
    const backButton = page.locator(PHONE_BACK_SELECTOR).first();
    if (await backButton.isVisible()) {
      await backButton.click();
      return;
    }
    const boardNav = page.locator(PHONE_BOARD_TAB_SELECTOR).first();
    if (await boardNav.isVisible()) {
      await boardNav.click();
    }
    return;
  }
  const focusTab = page.locator('#tab-focus').first();
  if (await focusTab.isVisible()) await focusTab.click();
}

async function openSettingsSection(page: Page, layout: Layout, sectionName: string | null): Promise<void> {
  if (layout === 'phone') {
    const moreButton = page.locator(PHONE_MORE_SELECTOR).first();
    await moreButton.waitFor({ state: 'visible', timeout: 5000 });
    await moreButton.click();
    const settingsItem = page.locator('button.phone-nav-menu-item[data-screen="settings"]').first();
    await settingsItem.waitFor({ state: 'visible', timeout: 5000 });
    await settingsItem.click();
    if (sectionName === null) return;
    if (sectionName === 'Hooks' && await page.locator('.hooks-panel').isVisible()) return;
    const settingsBack = page.locator('button[data-action="back-to-settings-list"]').first();
    if (await settingsBack.isVisible()) await settingsBack.click();
  }
  if (layout !== 'phone') {
    const settingsTab = page.locator('#tab-settings').first();
    await settingsTab.waitFor({ state: 'visible', timeout: 5000 });
    await settingsTab.click();
  }
  if (sectionName === null) return;
  const navItem = page.locator('button.settings-view-nav-item', { hasText: new RegExp(`^${sectionName}$`) }).first();
  await navItem.waitFor({ state: 'visible', timeout: 5000 });
  await navItem.click();
}

const SETTINGS_TEXT_FIELD_SELECTOR = 'input[aria-labelledby="team-review-org"]';
const SETTINGS_LIST_FIELD_SELECTOR = 'textarea[aria-labelledby="github-teams"]';
const SETTINGS_KEY_SETTLE_MS = 300;

async function countSettingsUpdatesDuring(page: Page, faults: ControlFaultController, keyActions: () => Promise<void>): Promise<number> {
  faults.startCountingClientFrames();
  await keyActions();
  await page.waitForTimeout(SETTINGS_KEY_SETTLE_MS);
  return faults.stopCountingClientFrames().filter((frameType) => frameType === 'update-settings').length;
}

interface DraftKeydown {
  key: string;
  keyCode: number;
  isComposing: boolean;
}

async function checkKeydownKeepsDraft(page: Page, faults: ControlFaultController, field: Locator, draftText: string, keydown: DraftKeydown, keydownName: string): Promise<string | null> {
  const updatesDuringKeydown = await countSettingsUpdatesDuring(page, faults, async () => {
    await field.fill(draftText);
    await field.evaluate((element, keydownInit) => {
      const keydownEvent = new KeyboardEvent('keydown', { key: keydownInit.key, isComposing: keydownInit.isComposing, bubbles: true, cancelable: true });
      Object.defineProperty(keydownEvent, 'keyCode', { value: keydownInit.keyCode });
      element.dispatchEvent(keydownEvent);
    }, keydown);
  });
  const textAfterKeydown = await field.inputValue();
  if (textAfterKeydown !== draftText) return `${keydownName} changed the text setting to ${JSON.stringify(textAfterKeydown)}`;
  if (updatesDuringKeydown !== 0) return `${keydownName} sent ${updatesDuringKeydown} settings update(s)`;
  return null;
}

async function verifySettingsFieldKeys(page: Page, layout: Layout, faults: ControlFaultController): Promise<string | null> {
  await openSettingsSection(page, layout, 'Reviews');
  const textField = page.locator(SETTINGS_TEXT_FIELD_SELECTOR).first();
  await textField.waitFor({ state: 'visible', timeout: 5000 });
  const savedText = await textField.inputValue();
  const draftText = `${savedText}harness-draft`;
  const compositionFailure = await checkKeydownKeepsDraft(page, faults, textField, draftText, { key: 'Enter', keyCode: 13, isComposing: true }, 'Enter during text composition');
  if (compositionFailure) return compositionFailure;
  const imeKeyCodeFailure = await checkKeydownKeepsDraft(page, faults, textField, draftText, { key: 'Enter', keyCode: 229, isComposing: false }, 'Enter with IME key code 229');
  if (imeKeyCodeFailure) return imeKeyCodeFailure;
  const processKeyFailure = await checkKeydownKeepsDraft(page, faults, textField, draftText, { key: 'Process', keyCode: 13, isComposing: false }, 'The IME Process key');
  if (processKeyFailure) return processKeyFailure;
  const updatesDuringEscape = await countSettingsUpdatesDuring(page, faults, () => textField.press('Escape'));
  const textAfterEscape = await textField.inputValue();
  if (textAfterEscape !== savedText) return `Escape left the text setting at ${JSON.stringify(textAfterEscape)} instead of its saved value ${JSON.stringify(savedText)}`;
  if (updatesDuringEscape !== 0) return `Escape in a text setting sent ${updatesDuringEscape} settings update(s)`;
  const listField = page.locator(SETTINGS_LIST_FIELD_SELECTOR).first();
  await listField.waitFor({ state: 'visible', timeout: 5000 });
  const savedListText = await listField.inputValue();
  const listDraftText = 'harness-org/harness-team';
  const updatesDuringShiftEnter = await countSettingsUpdatesDuring(page, faults, async () => {
    await listField.fill(listDraftText);
    await listField.press('Shift+Enter');
  });
  const listTextAfterShiftEnter = await listField.inputValue();
  if (listTextAfterShiftEnter !== `${listDraftText}\n`) return `Shift+Enter in a list setting left ${JSON.stringify(listTextAfterShiftEnter)} instead of starting a new line`;
  if (updatesDuringShiftEnter !== 0) return `Shift+Enter in a list setting sent ${updatesDuringShiftEnter} settings update(s)`;
  await listField.press('Escape');
  const listTextAfterEscape = await listField.inputValue();
  if (listTextAfterEscape !== savedListText) return `Escape left the list setting at ${JSON.stringify(listTextAfterEscape)} instead of its saved value ${JSON.stringify(savedListText)}`;
  faults.failRequestType('update-settings', 'Harness holds this save');
  const updatesDuringTextEnter = await countSettingsUpdatesDuring(page, faults, async () => {
    await textField.fill(draftText);
    await textField.press('Enter');
  });
  const updatesDuringListEnter = await countSettingsUpdatesDuring(page, faults, async () => {
    await listField.fill(listDraftText);
    await listField.press('Enter');
  });
  faults.clearFailedRequestTypes();
  await textField.press('Escape');
  await listField.press('Escape');
  if (updatesDuringTextEnter !== 1) return `Enter in a text setting sent ${updatesDuringTextEnter} settings update(s) instead of one`;
  if (updatesDuringListEnter !== 1) return `Enter in a list setting sent ${updatesDuringListEnter} settings update(s) instead of one`;
  const listTextAfterRestore = await listField.inputValue();
  if (listTextAfterRestore !== savedListText) return `the list setting stayed at ${JSON.stringify(listTextAfterRestore)} instead of its saved value ${JSON.stringify(savedListText)} after its held save`;
  return null;
}

async function openPacksScreen(page: Page, layout: Layout): Promise<void> {
  if (layout === 'phone') {
    const moreButton = page.locator(PHONE_MORE_SELECTOR).first();
    await moreButton.waitFor({ state: 'visible', timeout: 5000 });
    await moreButton.click();
    const packsItem = page.locator('button.phone-nav-menu-item[data-screen="packs"]').first();
    await packsItem.waitFor({ state: 'visible', timeout: 5000 });
    await packsItem.click();
  }
  if (layout !== 'phone') {
    const packsTab = page.locator('#tab-packs').first();
    await packsTab.waitFor({ state: 'visible', timeout: 5000 });
    await packsTab.click();
  }
  await page.locator('.packs-body').waitFor({ state: 'visible', timeout: 5000 });
}

async function openStudioScreen(page: Page, layout: Layout): Promise<void> {
  if (layout === 'phone') {
    const moreButton = page.locator(PHONE_MORE_SELECTOR).first();
    if (await moreButton.isVisible()) {
      await moreButton.click();
      const studioItem = page.locator('button.phone-nav-menu-item[data-screen="board-session"]').first();
      if (await studioItem.isVisible()) {
        await studioItem.click();
        return;
      }
      await moreButton.click();
    }
    return;
  }
  const studioTab = page.locator('#tab-board-session').first();
  if (await studioTab.isVisible()) await studioTab.click();
}

function rosterRowSelector(layout: Layout, sessionId: string): string {
  if (layout === 'phone') return `.phone-board-list button.session-row[data-id="${sessionId}"]`;
  return `.focus-rail button.session-row[data-id="${sessionId}"]`;
}

function buildPacksStatusPayload(overrides: {
  pendingState?: 'pending' | 'approved';
  includePending?: boolean;
  includeSourcePack?: boolean;
  includeSource?: boolean;
} = {}): Record<string, unknown> {
  const pendingState = overrides.pendingState ?? 'pending';
  const includePending = overrides.includePending ?? true;
  const includeSourcePack = overrides.includeSourcePack ?? true;
  const includeSource = overrides.includeSource ?? true;
  const packs: Record<string, unknown>[] = [];
  if (includePending) {
    packs.push({
      name: 'continuity-pending-pack',
      version: 1,
      description: 'Pending pack for continuity check',
      dir: '/tmp/continuity-pending-pack',
      state: pendingState,
      fingerprint: 'fp-continuity-pending',
      files: ['pack.json'],
      needs: [],
      missingRequires: [],
      prFlows: null,
      themes: [],
      previewDataUrl: null,
      panels: [],
      launchers: [],
      sessions: null,
      statusUrls: [],
      agent: null,
      mcpServers: [],
      hooks: [],
      settings: [],
      jobs: [],
      community: null,
      errors: [],
      isPlacedByHand: true,
    });
  }
  if (includeSourcePack) {
    packs.push({
      name: 'continuity-source-pack',
      version: 1,
      description: 'Source pack for continuity check',
      dir: '/tmp/continuity-source-pack',
      state: 'approved',
      fingerprint: 'fp-continuity-source',
      files: ['pack.json'],
      needs: [],
      missingRequires: [],
      prFlows: null,
      themes: [],
      previewDataUrl: null,
      panels: [],
      launchers: [],
      sessions: null,
      statusUrls: [],
      agent: null,
      mcpServers: [],
      hooks: [],
      settings: [],
      jobs: [],
      community: null,
      errors: [],
      isPlacedByHand: false,
    });
  }
  const sources = includeSource
    ? [
      {
        url: 'https://github.com/example/continuity-packs',
        slug: 'continuity-source-slug',
        dir: '/tmp/continuity-source',
        isBuiltIn: false,
        packs: [
          {
            name: 'continuity-source-pack',
            dir: '/tmp/continuity-source/continuity-source-pack',
            isEnabled: includeSourcePack,
            version: 1,
            description: 'Source pack for continuity check',
            kinds: ['Panel'],
            iconDataUrl: null,
            themeSwatches: [],
            previewDataUrl: null,
          },
        ],
        error: null,
      },
    ]
    : [];
  return {
    type: 'packs-status',
    packs,
    sources,
    themes: [],
    panels: [],
    launchers: [],
    providers: [],
    warnings: [],
  };
}

async function seedPacksFixture(page: Page): Promise<void> {
  await preloadModules(page, [MODULE_URLS.ingest, MODULE_URLS.seq]);
  const payload = buildPacksStatusPayload();
  await page.evaluate(({ ingestUrl, seqUrl, statusPayload }) => {
    const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
    const ingestControlMessage = cache[ingestUrl].ingestControlMessage as (msg: Record<string, unknown>) => string;
    const currentSeq = cache[seqUrl].currentSeq as () => number;
    ingestControlMessage({ ...statusPayload, seq: currentSeq() + 1 });
  }, { ingestUrl: MODULE_URLS.ingest, seqUrl: MODULE_URLS.seq, statusPayload: payload });
}

async function seedStudioAreaFixture(page: Page, sessionId: string, repoDir: string): Promise<void> {
  await preloadModules(page, [MODULE_URLS.studioCollection]);
  await page.evaluate(({ studioUrl, targetSessionId, targetRepoDir }) => {
    const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
    const applyStudioReply = cache[studioUrl].applyStudioReply as (msg: Record<string, unknown>) => void;
    applyStudioReply({
      type: 'studio-main-ensure-result',
      requestId: 'continuity-seed-main',
      ok: true,
      mainId: targetSessionId,
      appliedSeq: 0,
    });
    applyStudioReply({
      type: 'codemap-boxes-of-response',
      requestId: 'continuity-seed-boxes',
      id: targetSessionId,
      ok: true,
      boardId: 'continuity-board-1',
      areas: [
        {
          repoKey: 'continuity-repo',
          repoName: 'continuity-repo',
          repoDir: targetRepoDir,
          anchorBoxId: 'area-box-1',
          isFolded: false,
          branchAgentId: 'claude-code',
        },
      ],
      boxesBySessionId: {},
      boxRectById: {},
      boxChoices: [],
    });
  }, { studioUrl: MODULE_URLS.studioCollection, targetSessionId: sessionId, targetRepoDir: repoDir });
}

async function prepareSessionWaitActionCase(
  ctx: ContinuityCaseContext,
  check: ActionCheckId,
  options: {
    requestType: 'answer-approval' | 'decide-approval' | 'plan-decision';
    actionUrl: string;
    payload: (sessionId: string) => Record<string, unknown>;
  },
): Promise<ActionCaseHandle> {
  const { page, sessionId, faults } = ctx;
  await preloadModules(page, [MODULE_URLS.defineCollection, MODULE_URLS.sessionsCollection, options.actionUrl]);
  if (check === 'C1' || check === 'C5') {
    const pushFields = options.requestType === 'plan-decision'
      ? { planGate: null }
      : { conversationApproval: null };
    faults.stubRequestReply(options.requestType, (_frame, nextSeq) => ({
      reply: { type: 'session-action-result', id: sessionId, ok: true, appliedSeq: nextSeq },
      push: {
        type: 'session-status',
        id: sessionId,
        session: 'continuity',
        timestamp: Date.now(),
        ...pushFields,
      },
    }));
  }
  await page.evaluate(({ defineCollectionUrl, sessionsUrl, actionUrl, targetSessionId, actionPayload }) => {
    const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
    const applyCollectionServerMessage = cache[defineCollectionUrl].applyCollectionServerMessage as (name: string, msg: Record<string, unknown>) => boolean;
    applyCollectionServerMessage('sessions', {
      type: 'session-status',
      id: targetSessionId,
      session: 'continuity',
      timestamp: Date.now(),
      transition: { from: 'RUNNING', to: 'WAITING', event: 'wait' },
    });
    const sessions = cache[sessionsUrl].default as { state: { byId: Record<string, { state: string }> } };
    const readState = (): string => sessions.state.byId[targetSessionId]?.state ?? '';
    Reflect.set(window, '__continuityActiveAction', {
      readValue: readState,
      isOptimisticShown: () => readState() === 'RUNNING',
      fire: () => {
        const runAction = cache[actionUrl].default as (input: Record<string, unknown>) => Promise<unknown>;
        Reflect.set(window, '__continuityActionPromise', runAction(actionPayload));
      },
    });
  }, {
    defineCollectionUrl: MODULE_URLS.defineCollection,
    sessionsUrl: MODULE_URLS.sessionsCollection,
    actionUrl: options.actionUrl,
    targetSessionId: sessionId,
    actionPayload: options.payload(sessionId),
  });
  return {
    cleanup: async () => {
      await page.evaluate(({ defineCollectionUrl, targetSessionId }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const applyCollectionServerMessage = cache[defineCollectionUrl].applyCollectionServerMessage as (name: string, msg: Record<string, unknown>) => boolean;
        applyCollectionServerMessage('sessions', {
          type: 'session-status',
          id: targetSessionId,
          session: 'continuity',
          timestamp: Date.now(),
          transition: { from: 'RUNNING', to: 'IDLE', event: 'cleanup' },
        });
      }, { defineCollectionUrl: MODULE_URLS.defineCollection, targetSessionId: sessionId });
    },
  };
}


type AccountRequestCaseName = 'agent-account-remove' | 'agent-account-default' | 'agent-account-rename' | 'agent-lane-account';

function accountRequestCase(name: AccountRequestCaseName, actionUrl: string): ActionContinuityCase {
  return {
    name,
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, faults } = ctx;
      await preloadModules(page, [MODULE_URLS.settingsBridge, MODULE_URLS.agentLogins, actionUrl]);
      await page.evaluate(({ bridgeUrl, requestName }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const bridge = cache[bridgeUrl];
        const statusFor = (bridge[requestName === 'agent-lane-account' ? 'laneAccountsStatus' : 'agentAccountsStatus'] as { element: HTMLElement; clear: () => void });
        statusFor.clear();
        const account = { accountId: 'continuity-account', label: 'Continuity' };
        const sendByName: Record<string, () => Promise<unknown>> = {
          'agent-account-remove': () => (bridge.removeAgentAccount as (input: unknown) => Promise<unknown>)(account),
          'agent-account-default': () => (bridge.makeAgentAccountDefault as (agent: string, input: unknown) => Promise<unknown>)('claude-code', account),
          'agent-account-rename': () => (bridge.renameAgentAccount as (accountId: string, label: string) => Promise<unknown>)('continuity-account', 'Continuity'),
          'agent-lane-account': () => (bridge.chooseLaneAccount as (lane: string, value: string) => Promise<unknown>)('radar', 'default'),
        };
        const readBusy = (): string => String(statusFor.element.dataset.tone === 'busy');
        Reflect.set(window, '__continuityActiveAction', {
          readValue: readBusy,
          isOptimisticShown: () => readBusy() === 'true',
          fire: () => {
            Reflect.set(window, '__continuityActionPromise', sendByName[requestName]());
          },
        });
      }, { bridgeUrl: MODULE_URLS.settingsBridge, requestName: name });
      if (check === 'C1' || check === 'C5') {
        faults.stubRequestReply(name, (_frame, nextSeq) => ({
          reply: { type: 'agent-accounts-result', ok: true, appliedSeq: nextSeq },
          push: { type: 'hooks-updated', count: 0 },
        }));
      }
      return {
        cleanup: async () => {
          await page.evaluate(({ bridgeUrl, agentLoginsUrl, requestName }) => {
            const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
            const bridge = cache[bridgeUrl];
            (bridge[requestName === 'agent-lane-account' ? 'laneAccountsStatus' : 'agentAccountsStatus'] as { clear: () => void }).clear();
            (cache[agentLoginsUrl].refreshAgentAccounts as () => void)();
          }, { bridgeUrl: MODULE_URLS.settingsBridge, agentLoginsUrl: MODULE_URLS.agentLogins, requestName: name });
        },
      };
    },
  };
}

type SessionsBatchReadField = 'state' | 'unseenOutcome' | 'taskTitle' | 'isQuestionManagerOn' | 'accountId' | 'pendingRequest';

interface SessionsBatchCaseSpec {
  name: MutatingClientMessageType;
  actionUrl: string;
  readField: SessionsBatchReadField;
  input: (sessionId: string) => Record<string, unknown>;
  optimisticValue: (sessionId: string) => string;
  pendingRequest?: { detail: string };
  seedStatus?: Record<string, unknown>;
  replyType?: string;
}

const SESSIONS_CORE_URL = '/state/sessions-core.ts';

function sessionsBatchActionCase(spec: SessionsBatchCaseSpec): ActionContinuityCase {
  return {
    name: spec.name,
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, sessionId, faults } = ctx;
      await preloadModules(page, [MODULE_URLS.defineCollection, MODULE_URLS.sessionsCollection, SESSIONS_CORE_URL, spec.actionUrl]);
      if (check === 'C1' || check === 'C5') {
        faults.stubRequestReply(spec.name, (_frame, nextSeq) => ({
          reply: { type: spec.replyType ?? 'session-action-result', id: sessionId, ok: true, appliedSeq: nextSeq },
          push: { type: 'session-status', id: sessionId, session: 'continuity', timestamp: Date.now() },
        }));
      }
      await page.evaluate(({ defineCollectionUrl, sessionsUrl, sessionsCoreUrl, actionUrl, actionType, targetSessionId, readField, actionInput, optimisticValue, pendingDetail, seedStatus }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const pendingRequestKeyOf = cache[sessionsCoreUrl].sessionPendingRequestKey as (type: string, sessionId: string, detail?: string) => string;
        const pendingKey = pendingRequestKeyOf(actionType, targetSessionId, pendingDetail);
        if (seedStatus) {
          const applyCollectionServerMessage = cache[defineCollectionUrl].applyCollectionServerMessage as (name: string, msg: Record<string, unknown>) => boolean;
          applyCollectionServerMessage('sessions', { type: 'session-status', id: targetSessionId, session: 'continuity', timestamp: Date.now(), ...seedStatus });
        }
        const sessions = cache[sessionsUrl].default as { state: { byId: Record<string, Record<string, unknown>>; pendingRequests: string[] } };
        const readValue = (): string => {
          if (readField === 'pendingRequest') return sessions.state.pendingRequests.includes(pendingKey) ? 'pending' : 'idle';
          return String(sessions.state.byId[targetSessionId]?.[readField] ?? '');
        };
        Reflect.set(window, '__continuityActiveAction', {
          readValue,
          isOptimisticShown: () => readValue() === optimisticValue,
          fire: () => {
            const runAction = cache[actionUrl].default as (input: Record<string, unknown>) => Promise<unknown>;
            Reflect.set(window, '__continuityActionPromise', runAction(actionInput));
          },
        });
      }, {
        defineCollectionUrl: MODULE_URLS.defineCollection,
        sessionsUrl: MODULE_URLS.sessionsCollection,
        sessionsCoreUrl: SESSIONS_CORE_URL,
        actionUrl: spec.actionUrl,
        actionType: spec.name,
        targetSessionId: sessionId,
        readField: spec.readField,
        actionInput: spec.input(sessionId),
        optimisticValue: spec.optimisticValue(sessionId),
        pendingDetail: spec.pendingRequest?.detail ?? '',
        seedStatus: spec.seedStatus ?? null,
      });
      return {
        cleanup: async () => {},
      };
    },
  };
}

const CONTINUITY_PACK_NAME = 'continuity-pack';
const CONTINUITY_PACK_VIEW_ID = 'continuity-pack-view';

async function mountContinuityPackFrame(page: Page): Promise<void> {
  await preloadModules(page, [MODULE_URLS.packBridgeHost, MODULE_URLS.packDataCollection, MODULE_URLS.defineCollection]);
  await page.evaluate(async ({ bridgeUrl, defineCollectionUrl, packName, viewId }) => {
    const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
    const applyCollectionServerMessage = cache[defineCollectionUrl].applyCollectionServerMessage as (name: string, message: Record<string, unknown>) => void;
    applyCollectionServerMessage('pack-data', { type: 'pack-data-changed', pack: packName, data: {} });
    document.getElementById('continuity-pack-frame')?.remove();
    const frame = document.createElement('iframe');
    frame.id = 'continuity-pack-frame';
    frame.hidden = true;
    frame.srcdoc = '<script>window.receivedFromHost=[];addEventListener("message",(event)=>{window.receivedFromHost.push(event.data)});window.sendToHost=(message)=>parent.postMessage(message,"*");</script>';
    const loaded = new Promise<void>((resolve) => { frame.addEventListener('load', () => resolve(), { once: true }); });
    document.body.append(frame);
    await loaded;
    const bridgePackFrame = cache[bridgeUrl].bridgePackFrame as (id: string, element: HTMLIFrameElement, grant: Record<string, unknown>, onSilentChange: (isSilent: boolean) => void) => void;
    bridgePackFrame(viewId, frame, { id: 'continuity-panel', pack: packName, reads: [], acts: ['sessions'] }, () => {});
    const panel = { sendToHost: Reflect.get(frame.contentWindow ?? {}, 'sendToHost') as (message: unknown) => void, receivedFromHost: Reflect.get(frame.contentWindow ?? {}, 'receivedFromHost') as Record<string, unknown>[] };
    panel.sendToHost({ v: 1, kind: 'subscribe', topics: [] });
    const deadline = performance.now() + 5000;
    while (!panel.receivedFromHost.some((message) => message.kind === 'store') && performance.now() < deadline) {
      await new Promise<void>((resolve) => { setTimeout(resolve, 20); });
    }
    panel.receivedFromHost.length = 0;
  }, { bridgeUrl: MODULE_URLS.packBridgeHost, defineCollectionUrl: MODULE_URLS.defineCollection, packName: CONTINUITY_PACK_NAME, viewId: CONTINUITY_PACK_VIEW_ID });
}

async function unmountContinuityPackFrame(page: Page): Promise<void> {
  await page.evaluate(() => {
    document.getElementById('continuity-pack-frame')?.remove();
  });
}

function packPanelSessionCase(name: 'pack-session-start' | 'pack-session-send'): ActionContinuityCase {
  return {
    name,
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, faults, sessionId, projectDirectory } = ctx;
      await mountContinuityPackFrame(page);
      if (check === 'C1' || check === 'C5') {
        faults.stubRequestReply(name, (_frame, nextSeq) => ({
          reply: name === 'pack-session-start'
            ? { type: 'add-session-result', ok: true, sessionId, appliedSeq: nextSeq }
            : { type: 'pack-session-send-result', ok: true, error: null, appliedSeq: nextSeq },
          push: { type: 'session-renamed', id: sessionId, oldName: 'continuity', newName: 'continuity' },
        }));
      }
      const request = name === 'pack-session-start'
        ? { type: name, project: projectDirectory, agent: 'claude-code', prompt: 'continuity' }
        : { type: name, id: sessionId, text: 'continuity' };
      await page.evaluate(({ packDataUrl, viewId, panelRequest }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const isPanelActionInFlight = cache[packDataUrl].isPanelActionInFlight as (key: string) => boolean;
        const frame = document.getElementById('continuity-pack-frame') as HTMLIFrameElement;
        const panel = { sendToHost: Reflect.get(frame.contentWindow ?? {}, 'sendToHost') as (message: unknown) => void, receivedFromHost: Reflect.get(frame.contentWindow ?? {}, 'receivedFromHost') as Record<string, unknown>[] };
        const actionId = `continuity-${Date.now()}`;
        const readPanelAction = (): string => {
          if (isPanelActionInFlight(`${viewId}:${actionId}`)) return 'sending';
          const result = panel.receivedFromHost.find((message) => message.kind === 'action-result' && message.id === actionId);
          return result?.ok === true ? 'done' : 'idle';
        };
        Reflect.set(window, '__continuityActiveAction', {
          readValue: readPanelAction,
          isOptimisticShown: () => readPanelAction() === 'sending',
          fire: () => {
            panel.sendToHost({ v: 1, kind: 'action', id: actionId, request: panelRequest });
            Reflect.set(window, '__continuityActionPromise', new Promise<void>((resolve) => {
              const deadline = performance.now() + 5000;
              const poll = (): void => {
                const hasResult = panel.receivedFromHost.some((message) => message.kind === 'action-result' && message.id === actionId);
                if (hasResult || performance.now() > deadline) { resolve(); return; }
                setTimeout(poll, 20);
              };
              poll();
            }));
          },
        });
      }, { packDataUrl: MODULE_URLS.packDataCollection, viewId: CONTINUITY_PACK_VIEW_ID, panelRequest: request });
      return { cleanup: () => unmountContinuityPackFrame(page) };
    },
  };
}

function packSourceRequestCase(name: 'pack-source-add' | 'pack-source-update'): ActionContinuityCase {
  return {
    name,
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, layout, faults } = ctx;
      await openPacksScreen(page, layout);
      await seedPacksFixture(page);
      if (check === 'C1' || check === 'C5') {
        faults.stubRequestReply(name, (_frame, nextSeq) => ({
          reply: { type: 'pack-source-result', ok: true, text: 'Continuity done', appliedSeq: nextSeq },
          push: buildPacksStatusPayload(),
        }));
      }
      const sourcesSummary = page.locator('.packs-body details summary', { hasText: 'Sources' }).first();
      const sourcesDetails = page.locator('.packs-body details', { has: page.locator('summary', { hasText: 'Sources' }) }).first();
      if (!(await sourcesDetails.evaluate((details) => (details as HTMLDetailsElement).open))) await sourcesSummary.click();
      if (name === 'pack-source-add') {
        await page.locator('.settings-view-pack-source-add input').fill('https://github.com/example/continuity-added');
      }
      await page.evaluate((requestName) => {
        const statusSelector = requestName === 'pack-source-add'
          ? '.settings-view-pack-source-add [role="status"]'
          : '.settings-view-pack [data-action="pack-source-update"] ~ [role="status"]';
        const buttonSelector = requestName === 'pack-source-add'
          ? '.settings-view-pack-source-add [data-action="pack-source-add"]'
          : '.settings-view-pack [data-action="pack-source-update"]';
        const readBusy = (): string => {
          const status = document.querySelector<HTMLElement>(statusSelector);
          return status?.dataset.tone === 'busy' ? 'busy' : 'idle';
        };
        Reflect.set(window, '__continuityActiveAction', {
          readValue: readBusy,
          isOptimisticShown: () => readBusy() === 'busy',
          fire: () => {
            document.querySelector<HTMLButtonElement>(buttonSelector)?.click();
            Reflect.set(window, '__continuityActionPromise', new Promise<void>((resolve) => {
              const deadline = performance.now() + 5000;
              const poll = (): void => {
                if (readBusy() !== 'busy' || performance.now() > deadline) { resolve(); return; }
                setTimeout(poll, 20);
              };
              setTimeout(poll, 20);
            }));
          },
        });
      }, name);
      return {
        cleanup: async () => {
          await seedPacksFixture(page);
        },
      };
    },
  };
}

const SESSION_IDLE_SEED = { transition: { from: 'RUNNING', to: 'IDLE', event: 'idle' } };
const SESSION_DORMANT_SEED = { transition: { from: 'IDLE', to: 'DORMANT', event: 'user_snooze' } };
const CONTINUITY_TASK_TITLE = 'continuity task';
const CONTINUITY_PULL_REQUEST_KEY = 'continuity/repo#1';
const CONTINUITY_MANAGER_SEEN_SEQ = 7;
const CONTINUITY_ACCOUNT_ID = 'continuity-account';
const CONTINUITY_CONVERSATION_ID = 'continuity-conversation';

const SESSIONS_BATCH_ACTION_CASES: readonly ActionContinuityCase[] = [
  sessionsBatchActionCase({
    name: 'start-session',
    actionUrl: '/state/actions/start-session.ts',
    readField: 'state',
    seedStatus: SESSION_DORMANT_SEED,
    input: (id) => ({ id }),
    optimisticValue: () => 'INITIALIZING',
  }),
  sessionsBatchActionCase({
    name: 'force-restart',
    actionUrl: '/state/actions/force-restart.ts',
    readField: 'state',
    seedStatus: SESSION_IDLE_SEED,
    input: (id) => ({ id }),
    optimisticValue: () => 'INITIALIZING',
  }),
  sessionsBatchActionCase({
    name: 'snooze-session',
    actionUrl: '/state/actions/snooze-session.ts',
    readField: 'state',
    seedStatus: SESSION_IDLE_SEED,
    input: (id) => ({ id }),
    optimisticValue: () => 'DORMANT',
  }),
  sessionsBatchActionCase({
    name: 'dismiss',
    actionUrl: '/state/actions/dismiss.ts',
    readField: 'unseenOutcome',
    seedStatus: { unseenOutcome: 'finished' },
    input: (id) => ({ id }),
    optimisticValue: () => '',
  }),
  sessionsBatchActionCase({
    name: 'set-session-title',
    actionUrl: '/state/actions/set-session-title.ts',
    readField: 'taskTitle',
    input: (id) => ({ id, title: CONTINUITY_TASK_TITLE }),
    optimisticValue: () => CONTINUITY_TASK_TITLE,
  }),
  sessionsBatchActionCase({
    name: 'set-session-question-manager',
    actionUrl: '/state/actions/set-session-question-manager.ts',
    readField: 'isQuestionManagerOn',
    seedStatus: { isQuestionManagerOn: false },
    input: (id) => ({ id, isOn: true }),
    optimisticValue: () => 'true',
  }),
  sessionsBatchActionCase({
    name: 'link-session-pr',
    actionUrl: '/state/actions/link-session-pr.ts',
    readField: 'pendingRequest',
    input: (id) => ({ id, key: CONTINUITY_PULL_REQUEST_KEY }),
    pendingRequest: { detail: CONTINUITY_PULL_REQUEST_KEY },
    optimisticValue: () => 'pending',
  }),
  sessionsBatchActionCase({
    name: 'manager-seen',
    actionUrl: '/state/actions/manager-seen.ts',
    readField: 'pendingRequest',
    input: (id) => ({ id, throughSeq: CONTINUITY_MANAGER_SEEN_SEQ }),
    pendingRequest: { detail: String(CONTINUITY_MANAGER_SEEN_SEQ) },
    optimisticValue: () => 'pending',
  }),
  sessionsBatchActionCase({
    name: 'switch-session-account',
    actionUrl: '/state/actions/switch-session-account.ts',
    readField: 'accountId',
    replyType: 'switch-session-account-result',
    seedStatus: { accountId: null },
    input: (id) => ({ id, accountId: CONTINUITY_ACCOUNT_ID }),
    optimisticValue: () => CONTINUITY_ACCOUNT_ID,
  }),
  sessionsBatchActionCase({
    name: 'switch-session-model',
    actionUrl: '/state/actions/switch-session-model.ts',
    readField: 'pendingRequest',
    replyType: 'switch-session-model-result',
    input: (id) => ({ id, setup: { agent: 'claude-code', model: null, effort: null } }),
    pendingRequest: { detail: '' },
    optimisticValue: () => 'pending',
  }),
  sessionsBatchActionCase({
    name: 'resume-conversation',
    actionUrl: '/state/actions/resume-conversation.ts',
    readField: 'pendingRequest',
    replyType: 'resume-conversation-ack',
    input: (id) => ({ id, conversationId: CONTINUITY_CONVERSATION_ID }),
    pendingRequest: { detail: CONTINUITY_CONVERSATION_ID },
    optimisticValue: () => 'pending',
  }),
  sessionsBatchActionCase({
    name: 'set-workspace-repos',
    actionUrl: '/state/actions/set-workspace-repos.ts',
    readField: 'pendingRequest',
    replyType: 'set-workspace-repos-result',
    input: (id) => ({ id, repos: ['/continuity/one', '/continuity/two'] }),
    pendingRequest: { detail: '' },
    optimisticValue: () => 'pending',
  }),
  sessionsBatchActionCase({
    name: 'quick-session',
    actionUrl: '/state/actions/quick-session.ts',
    readField: 'pendingRequest',
    replyType: 'add-session-result',
    input: (id) => ({ id }),
    pendingRequest: { detail: '' },
    optimisticValue: () => 'pending',
  }),
  sessionsBatchActionCase({
    name: 'unlink-session-pr',
    actionUrl: '/state/actions/unlink-session-pr.ts',
    readField: 'pendingRequest',
    input: (id) => ({ id, key: CONTINUITY_PULL_REQUEST_KEY }),
    pendingRequest: { detail: CONTINUITY_PULL_REQUEST_KEY },
    optimisticValue: () => 'pending',
  }),
  sessionsBatchActionCase({
    name: 'run-session-review',
    actionUrl: '/state/actions/run-session-review.ts',
    readField: 'pendingRequest',
    input: (id) => ({ id }),
    pendingRequest: { detail: '' },
    optimisticValue: () => 'pending',
  }),
];


const CLONE_ADDER_CONTAINER_ID = 'continuity-clone-adder';
const START_CLONE_SETTLE_MS = 250;

async function mountContinuityCloneAdder(page: Page): Promise<string> {
  await preloadModules(page, [MODULE_URLS.repoRootsAdder, MODULE_URLS.defineCollection]);
  const source = `https://github.com/continuity/clone-${Date.now()}`;
  await page.evaluate(({ adderUrl, defineCollectionUrl, containerId }) => {
    const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
    (cache[defineCollectionUrl].applyCollectionServerMessage as (name: string, message: Record<string, unknown>) => void)('repository-clones', { type: 'repository-clones', jobs: [] });
    document.getElementById(containerId)?.remove();
    const container = document.createElement('div');
    container.id = containerId;
    const createRepoRootsAdder = cache[adderUrl].createRepoRootsAdder as (options: { onAdded: () => void }) => { element: HTMLElement };
    container.append(createRepoRootsAdder({ onAdded: () => {} }).element);
    document.body.append(container);
  }, { adderUrl: MODULE_URLS.repoRootsAdder, defineCollectionUrl: MODULE_URLS.defineCollection, containerId: CLONE_ADDER_CONTAINER_ID });
  return source;
}

async function unmountContinuityCloneAdder(page: Page): Promise<void> {
  await page.evaluate(({ defineCollectionUrl, containerId }) => {
    document.getElementById(containerId)?.remove();
    const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
    (cache[defineCollectionUrl].applyCollectionServerMessage as (name: string, message: Record<string, unknown>) => void)('repository-clones', { type: 'repository-clones', jobs: [] });
  }, { defineCollectionUrl: MODULE_URLS.defineCollection, containerId: CLONE_ADDER_CONTAINER_ID });
}

function cloneJobFor(source: string, state: string): Record<string, unknown> {
  return { source, name: source.split('/').slice(-2).join('/'), state, progress: '' };
}

async function clickPastedClone(page: Page, source: string): Promise<void> {
  await page.evaluate(({ containerId, cloneSource }) => {
    const container = document.getElementById(containerId);
    const input = container?.querySelector<HTMLInputElement>('input[aria-label="Repository URL to clone"]');
    if (!input) throw new Error('clone adder has no URL input');
    input.value = cloneSource;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const cloneButton = input.closest('.repo-roots-adder-row')?.querySelector<HTMLButtonElement>('button');
    cloneButton?.click();
  }, { containerId: CLONE_ADDER_CONTAINER_ID, cloneSource: source });
}

function registerPastedCloneAction(page: Page, optimisticSuffix: string, fireSelector: string | null, source: string): Promise<void> {
  return page.evaluate(({ containerId, suffix, buttonSelector, cloneSource }) => {
    const container = document.getElementById(containerId);
    const readStatus = (): string => container?.querySelector<HTMLElement>('.repo-roots-adder-url-progress [role="status"]')?.textContent ?? '';
    const before = readStatus();
    Reflect.set(window, '__continuityActiveAction', {
      readValue: readStatus,
      isOptimisticShown: () => readStatus().endsWith(suffix),
      fire: () => {
        if (buttonSelector) {
          container?.querySelector<HTMLButtonElement>(buttonSelector)?.click();
        }
        if (!buttonSelector) {
          const input = container?.querySelector<HTMLInputElement>('input[aria-label="Repository URL to clone"]');
          if (input) {
            input.value = cloneSource;
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.closest('.repo-roots-adder-row')?.querySelector<HTMLButtonElement>('button')?.click();
          }
        }
        Reflect.set(window, '__continuityActionPromise', new Promise<void>((resolve) => {
          const deadline = performance.now() + 4000;
          let sawOptimistic = false;
          const poll = (): void => {
            const status = readStatus();
            sawOptimistic ||= status.endsWith(suffix);
            const isSettledBack = sawOptimistic && status === before;
            const isServerShown = sawOptimistic && !status.endsWith(suffix) && status !== before;
            if (isSettledBack || isServerShown || performance.now() > deadline) { resolve(); return; }
            setTimeout(poll, 20);
          };
          poll();
        }));
      },
    });
  }, { containerId: CLONE_ADDER_CONTAINER_ID, suffix: optimisticSuffix, buttonSelector: fireSelector, cloneSource: source });
}


const STUDIO_CASE_CONTAINER_ID = 'continuity-studio-case';
const ASK_CASE_BOARD_ID = 'continuity-board';
const ASK_CASE_BOX_ID = 'continuity-ask';

function stubStudioGuideReplies(faults: ControlFaultController): void {
  faults.stubRequestReply('studio-guide', (frame, nextSeq) => ({
    reply: { type: 'studio-guide-result', ok: true, doneSteps: typeof frame.step === 'string' ? [frame.step] : [], appliedSeq: nextSeq },
    push: { type: 'hooks-updated', count: 0 },
  }));
}

async function mountContinuityStudioGuide(page: Page): Promise<void> {
  await preloadModules(page, [MODULE_URLS.studioGuide, MODULE_URLS.studioCollection, MODULE_URLS.defineCollection]);
  await page.evaluate(({ guideUrl, defineCollectionUrl, containerId }) => {
    const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
    (cache[defineCollectionUrl].applyCollectionServerMessage as (name: string, message: Record<string, unknown>) => void)('studio', { type: 'studio-guide-result', ok: true, doneSteps: [] });
    document.getElementById(containerId)?.remove();
    const container = document.createElement('div');
    container.id = containerId;
    const createStudioGuide = cache[guideUrl].createStudioGuide as () => { element: HTMLElement; show: (mapState: string, repoLabel: string) => void; markDone: (step: string) => Promise<void> };
    const guide = createStudioGuide();
    container.append(guide.element);
    document.body.append(container);
    guide.show('drawn', 'continuity');
    Reflect.set(window, '__continuityStudioGuide', guide);
  }, { guideUrl: MODULE_URLS.studioGuide, defineCollectionUrl: MODULE_URLS.defineCollection, containerId: STUDIO_CASE_CONTAINER_ID });
  await page.locator(`#${STUDIO_CASE_CONTAINER_ID} .bs-guide-step`).first().waitFor({ state: 'visible', timeout: 5000 });
}

async function mountContinuityAskCard(page: Page): Promise<void> {
  await preloadModules(page, [MODULE_URLS.askCard, MODULE_URLS.studioCollection, MODULE_URLS.boardAskAnswer]);
  await page.evaluate(({ askCardUrl, containerId, boardId, askBoxId }) => {
    const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
    document.getElementById(containerId)?.remove();
    const container = document.createElement('div');
    container.id = containerId;
    const createAskCards = cache[askCardUrl].createAskCards as () => { element: HTMLElement; paint: (board: string, asks: unknown[], camera: { x: number; y: number; scale: number }) => unknown };
    const askCards = createAskCards();
    container.append(askCards.element);
    document.body.append(container);
    askCards.paint(boardId, [{ askBoxId, ask: { sessionId: 'continuity', question: 'Which way?', options: ['Left', 'Right'] }, rect: { x: 0, y: 0, width: 320, height: 200 } }], { x: 0, y: 0, scale: 1 });
  }, { askCardUrl: MODULE_URLS.askCard, containerId: STUDIO_CASE_CONTAINER_ID, boardId: ASK_CASE_BOARD_ID, askBoxId: ASK_CASE_BOX_ID });
}

async function unmountContinuityStudioCase(page: Page): Promise<void> {
  await page.evaluate((containerId) => { document.getElementById(containerId)?.remove(); }, STUDIO_CASE_CONTAINER_ID);
}


const DOC_CASE_CONTAINER_ID = 'continuity-doc-case';
const DOC_CASE_PATH = 'docs/continuity.md';
const DOC_EDITOR_CLOSE_TIMEOUT_MS = 20000;

async function seedContinuitySessionDoc(page: Page, sessionId: string): Promise<void> {
  await preloadModules(page, [MODULE_URLS.defineCollection, MODULE_URLS.sessionDocsCollection, MODULE_URLS.docEditor, MODULE_URLS.reviewReader]);
  await page.evaluate(({ defineCollectionUrl, targetSessionId, docPath }) => {
    const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
    (cache[defineCollectionUrl].applyCollectionServerMessage as (name: string, message: Record<string, unknown>) => void)('session-docs', { type: 'session-docs-changed', id: targetSessionId, docs: [{ path: docPath, name: 'continuity.md', surfacedAt: 1 }] });
  }, { defineCollectionUrl: MODULE_URLS.defineCollection, targetSessionId: sessionId, docPath: DOC_CASE_PATH });
}

function registerDocInFlightAction(page: Page, listName: 'docOpensInFlight' | 'docSavesInFlight', sessionId: string, fireScript: 'open' | 'save'): Promise<void> {
  return page.evaluate(({ collectionUrl, list, targetSessionId, docPath, containerId, fireKind }) => {
    const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
    const sessionDocs = cache[collectionUrl].default as { state: Record<string, string[]> };
    const keyOf = cache[collectionUrl].sessionDocKey as (id: string, path: string) => string;
    const key = keyOf(targetSessionId, docPath);
    const readValue = (): string => (sessionDocs.state[list].includes(key) ? 'in-flight' : 'idle');
    Reflect.set(window, '__continuityActiveAction', {
      readValue,
      isOptimisticShown: () => readValue() === 'in-flight',
      fire: () => {
        if (fireKind === 'open') document.querySelector<HTMLButtonElement>(`#${containerId} .review-edit-file`)?.click();
        if (fireKind === 'save') {
          const paper = document.querySelector<HTMLElement>('.doc-editor [contenteditable="true"]');
          const walker = paper ? document.createTreeWalker(paper, NodeFilter.SHOW_TEXT) : null;
          let lastText: Text | null = null;
          while (walker?.nextNode()) lastText = walker.currentNode as Text;
          if (paper && lastText) {
            paper.focus();
            const caret = document.createRange();
            caret.setStart(lastText, lastText.length);
            caret.collapse(true);
            window.getSelection()?.removeAllRanges();
            window.getSelection()?.addRange(caret);
            paper.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data: '!', bubbles: true, cancelable: true }));
            paper.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }));
          }
        }
        Reflect.set(window, '__continuityActionPromise', new Promise<void>((resolve) => {
          const deadline = performance.now() + 20000;
          const poll = (): void => {
            if (readValue() === 'idle' || performance.now() > deadline) { resolve(); return; }
            setTimeout(poll, 20);
          };
          setTimeout(poll, 20);
        }));
      },
    });
  }, { collectionUrl: MODULE_URLS.sessionDocsCollection, list: listName, targetSessionId: sessionId, docPath: DOC_CASE_PATH, containerId: DOC_CASE_CONTAINER_ID, fireKind: fireScript });
}

function stubSessionDocRead(faults: ControlFaultController, sessionId: string): void {
  faults.stubRequestReply('session-doc-read', () => ({
    reply: { type: 'session-doc-response', id: sessionId, path: DOC_CASE_PATH, ok: true, text: 'Continuity doc', hash: 'continuity-hash' },
  }));
}

function stubSessionDocSave(faults: ControlFaultController, sessionId: string): void {
  faults.stubRequestReply('session-doc-save', (_frame, nextSeq) => ({
    reply: { type: 'session-doc-save-result', id: sessionId, path: DOC_CASE_PATH, ok: true, hash: `continuity-hash-${nextSeq}`, appliedSeq: nextSeq },
    push: { type: 'hooks-updated', count: 0 },
  }));
}

async function closeContinuityDocEditor(page: Page, faults: ControlFaultController, sessionId: string): Promise<void> {
  faults.clearFailedRequestTypes();
  stubSessionDocSave(faults, sessionId);
  const closeButton = page.locator('.doc-editor [data-action="close-doc-editor"]');
  if (await closeButton.count() === 0) return;
  await closeButton.click();
  const discardButton = page.getByRole('button', { name: 'Discard' });
  await Promise.race([
    page.locator('.doc-editor').waitFor({ state: 'detached', timeout: DOC_EDITOR_CLOSE_TIMEOUT_MS }),
    discardButton.waitFor({ state: 'visible', timeout: DOC_EDITOR_CLOSE_TIMEOUT_MS }).then(() => discardButton.click()),
  ]).catch(() => {});
  await page.locator('.doc-editor').waitFor({ state: 'detached', timeout: DOC_EDITOR_CLOSE_TIMEOUT_MS });
}


const SIGN_IN_CASE_ACCOUNT_ID = 'continuity-account';

type SignInCaseLogin = 'signed-out' | 'connecting' | 'connecting-with-code';

function continuityAccountOf(login: SignInCaseLogin): Record<string, unknown> {
  const isConnecting = login !== 'signed-out';
  return {
    accountId: SIGN_IN_CASE_ACCOUNT_ID,
    agent: 'claude-code',
    label: 'Continuity',
    plan: null,
    detail: null,
    login: { state: isConnecting ? 'connecting' : 'signed-out', verificationUrl: isConnecting ? 'https://example.test/login' : null, userCode: null, needsPastedCode: login === 'connecting-with-code', reason: null },
    usedBy: [],
    isPending: false,
    isDefault: false,
    lanes: [],
  };
}

async function openContinuitySignInDialog(page: Page, faults: ControlFaultController, login: SignInCaseLogin | null): Promise<void> {
  await preloadModules(page, [MODULE_URLS.dialogs, MODULE_URLS.agentAccountsCollection, MODULE_URLS.defineCollection]);
  const accounts = login === null ? [] : [continuityAccountOf(login)];
  faults.stubRequestReply('get-agent-accounts', (_frame, nextSeq) => ({
    reply: { type: 'agent-accounts', accounts, seq: nextSeq },
  }));
  await page.evaluate(({ dialogsUrl, defineCollectionUrl, seededAccounts, existingAccountId }) => {
    const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
    (cache[defineCollectionUrl].applyCollectionServerMessage as (name: string, message: Record<string, unknown>) => void)('agent-accounts', { type: 'agent-accounts', accounts: seededAccounts });
    (cache[dialogsUrl].openAgentAccountDialog as (agent: string, accountId: string | null) => void)('claude-code', existingAccountId);
  }, { dialogsUrl: MODULE_URLS.dialogs, defineCollectionUrl: MODULE_URLS.defineCollection, seededAccounts: accounts, existingAccountId: login === null ? null : SIGN_IN_CASE_ACCOUNT_ID });
  await page.locator('#agent-connect-title').waitFor({ state: 'visible', timeout: 5000 });
}

async function closeContinuityDialog(page: Page, faults: ControlFaultController): Promise<void> {
  faults.clearStubbedReplies();
  const closeButton = page.locator('.dialog-overlay button', { hasText: /^(Close|Cancel)$/ }).first();
  if (await closeButton.count() > 0) await closeButton.click();
  await page.locator('.dialog-overlay').first().waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});
}

function registerInFlightAction(page: Page, collectionUrl: string, listName: string, key: string, fireButtonText: string, typedCode: string | null): Promise<void> {
  return page.evaluate(({ url, list, inFlightKey, buttonText, code }) => {
    const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
    const collection = cache[url].default as { state: Record<string, string[]> };
    const readValue = (): string => (collection.state[list].includes(inFlightKey) ? 'in-flight' : 'idle');
    Reflect.set(window, '__continuityActiveAction', {
      readValue,
      isOptimisticShown: () => readValue() === 'in-flight',
      fire: () => {
        if (code !== null) {
          const pasteInput = document.querySelector<HTMLInputElement>('#agent-connect-paste');
          if (pasteInput) pasteInput.value = code;
        }
        const target = [...document.querySelectorAll<HTMLButtonElement>('.dialog-overlay button')].find((candidate) => candidate.textContent?.trim() === buttonText && !candidate.hidden);
        target?.click();
        Reflect.set(window, '__continuityActionPromise', new Promise<void>((resolve) => {
          const deadline = performance.now() + 20000;
          const poll = (): void => {
            if (readValue() === 'idle' || performance.now() > deadline) { resolve(); return; }
            setTimeout(poll, 20);
          };
          setTimeout(poll, 20);
        }));
      },
    });
  }, { url: collectionUrl, list: listName, inFlightKey: key, buttonText: fireButtonText, code: typedCode });
}

interface SignInCaseSpec {
  name: 'agent-account-add' | 'agent-account-sign-in' | 'agent-account-cancel' | 'agent-account-code';
  login: SignInCaseLogin | null;
  target: string;
  buttonText: string;
  typedCode: string | null;
}

function signInRequestCase(spec: SignInCaseSpec): ActionContinuityCase {
  return {
    name: spec.name,
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, faults } = ctx;
      await openContinuitySignInDialog(page, faults, spec.login);
      if (check === 'C1' || check === 'C5') {
        faults.stubRequestReply(spec.name, (_frame, nextSeq) => ({
          reply: { type: 'agent-accounts-result', ok: true, appliedSeq: nextSeq },
          push: { type: 'hooks-updated', count: 0 },
        }));
      }
      await page.locator('.dialog-overlay button', { hasText: spec.buttonText }).first().waitFor({ state: 'visible', timeout: 5000 });
      await registerInFlightAction(page, MODULE_URLS.agentAccountsCollection, 'signInRequestsInFlight', `${spec.name}:${spec.target}`, spec.buttonText, spec.typedCode);
      return { cleanup: () => closeContinuityDialog(page, faults) };
    },
  };
}


const SECRETS_CASE_CONTAINER_ID = 'continuity-secrets-case';
const SECRETS_CASE_PROJECT = 'continuity-project';
const SECRETS_CASE_APPROVAL = 'CONTINUITY_TOKEN';
const SECRETS_CASE_AGE_NAME = 'CONTINUITY_AGE';
const SECRETS_ACTION_SETTLE_MS = 6000;

async function mountContinuitySecretsPage(page: Page): Promise<void> {
  await preloadModules(page, [MODULE_URLS.secretsSettings, MODULE_URLS.secretApprovalsCollection, MODULE_URLS.defineCollection]);
  await page.evaluate(({ settingsUrl, defineCollectionUrl, containerId, project, approvalName, ageName }) => {
    const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
    (cache[defineCollectionUrl].applyCollectionServerMessage as (name: string, message: Record<string, unknown>) => void)('secret-approvals', { type: 'secret-approvals', projects: [{ project, approvals: [{ name: approvalName, isAllowed: true }] }], ageFileNames: [ageName] });
    document.getElementById(containerId)?.remove();
    const container = document.createElement('div');
    container.id = containerId;
    document.body.append(container);
    (cache[settingsUrl].renderSecretsPage as (host: HTMLElement) => void)(container);
  }, { settingsUrl: MODULE_URLS.secretsSettings, defineCollectionUrl: MODULE_URLS.defineCollection, containerId: SECRETS_CASE_CONTAINER_ID, project: SECRETS_CASE_PROJECT, approvalName: SECRETS_CASE_APPROVAL, ageName: SECRETS_CASE_AGE_NAME });
}

async function unmountContinuitySecretsPage(page: Page): Promise<void> {
  await page.evaluate(({ defineCollectionUrl, containerId }) => {
    document.getElementById(containerId)?.remove();
    const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
    (cache[defineCollectionUrl].applyCollectionServerMessage as (name: string, message: Record<string, unknown>) => void)('secret-approvals', { type: 'secret-approvals', projects: [], ageFileNames: [] });
  }, { defineCollectionUrl: MODULE_URLS.defineCollection, containerId: SECRETS_CASE_CONTAINER_ID });
}

function secretsActionCase(name: 'secret-revoke' | 'age-file-remove', rowTitle: string, buttonAction: string): ActionContinuityCase {
  return {
    name,
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, faults } = ctx;
      await mountContinuitySecretsPage(page);
      if (check === 'C1' || check === 'C5') {
        const remaining = name === 'secret-revoke'
          ? { projects: [], ageFileNames: [SECRETS_CASE_AGE_NAME] }
          : { projects: [{ project: SECRETS_CASE_PROJECT, approvals: [{ name: SECRETS_CASE_APPROVAL, isAllowed: true }] }], ageFileNames: [] };
        faults.stubRequestReply(name, (_frame, nextSeq) => ({
          reply: { type: 'session-action-result', ok: true, appliedSeq: nextSeq },
          push: { type: 'secret-approvals', ...remaining },
        }));
      }
      await page.evaluate(({ containerId, title, action, settleMs }) => {
        const rowOf = (): HTMLElement | null => [...document.querySelectorAll<HTMLElement>(`#${containerId} article`)].find((article) => article.querySelector('h2')?.textContent === title) ?? null;
        const readValue = (): string => (rowOf() ? 'shown' : 'gone');
        Reflect.set(window, '__continuityActiveAction', {
          readValue,
          isOptimisticShown: () => readValue() === 'gone',
          fire: () => {
            rowOf()?.querySelector<HTMLButtonElement>(`button[data-action="${action}"]`)?.click();
            Reflect.set(window, '__continuityActionPromise', new Promise<void>((resolve) => { setTimeout(resolve, settleMs); }));
          },
        });
      }, { containerId: SECRETS_CASE_CONTAINER_ID, title: rowTitle, action: buttonAction, settleMs: SECRETS_ACTION_SETTLE_MS });
      return { cleanup: () => unmountContinuitySecretsPage(page) };
    },
  };
}

async function ingestStoreMessage(page: Page, message: Record<string, unknown>): Promise<void> {
  await preloadModules(page, [MODULE_URLS.ingest]);
  await page.evaluate(({ ingestUrl, storeMessage }) => {
    const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
    const route = (cache[ingestUrl].ingestControlMessage as (message: Record<string, unknown>) => string)(storeMessage);
    if (route !== 'collection') throw new Error(`${String(storeMessage.type)} was not handled by the store`);
  }, { ingestUrl: MODULE_URLS.ingest, storeMessage: message });
}

function currentUpdateStatus(): Record<string, unknown> {
  return { type: 'update-status', current: '0.66.0', latest: '0.66.0', updateAvailable: false, flavor: 'npm', checkedAt: Date.now() };
}

interface StoreReaderCaseSpec {
  name: CollectionName;
  show: (ctx: ContinuityCaseContext) => Promise<void>;
  problem: (ctx: ContinuityCaseContext) => Promise<string | null>;
  restore: (ctx: ContinuityCaseContext) => Promise<void>;
}

function storeReaderCase({ name, show, problem, restore }: StoreReaderCaseSpec): CollectionContinuityCase {
  return {
    name,
    checks: ['C3', 'C4'],
    async prepare(ctx) {
      const { page, layout } = ctx;
      await openFocusBoard(page, layout);
      await show(ctx);
      const problemWhenShown = await problem(ctx);
      if (problemWhenShown !== null) throw new Error(problemWhenShown);
      return {
        listSelector: 'body',
        scrollSelector: 'body',
        focusSelector: null,
        switchAwayAndBack: async () => {
          await openPacksScreen(page, layout);
          await openFocusBoard(page, layout);
        },
        verifyAfterReturn: () => problem(ctx),
        cleanup: () => restore(ctx),
      };
    },
  };
}

async function isShutdownOffered(page: Page): Promise<boolean> {
  await preloadModules(page, [MODULE_URLS.serverPower]);
  return page.evaluate((serverPowerUrl) => {
    const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
    return (cache[serverPowerUrl].isShutdownShown as () => boolean)();
  }, MODULE_URLS.serverPower);
}

const CONTINUITY_HEALTH_SNAPSHOT = {
  uptimeSeconds: 60,
  process: { rss: 1, heapUsed: 1, heapTotal: 1, external: 1, arrayBuffers: 1, activeResources: 1 },
  sessions: { total: 0, alivePty: 0, totalDataListeners: 0, totalOutputBufferBytes: 0, list: [] },
  websockets: { control: 1, data: 0, dataPerSessionTotal: 0 },
  anomalies: { listenerMismatch: false, orphanPty: false, destroyedReachable: false },
};

async function setHealthFooterShown(page: Page, isShown: boolean): Promise<void> {
  await preloadModules(page, [MODULE_URLS.healthMonitor]);
  await page.evaluate(({ healthUrl, isDebugMode }) => {
    const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
    (cache[healthUrl].setHealthMonitorDebugMode as (on: boolean) => void)(isDebugMode);
  }, { healthUrl: MODULE_URLS.healthMonitor, isDebugMode: isShown });
}

const CONTINUITY_UPDATE_VERSION = '99.1.0';

const CONTINUITY_JOURNAL = { state: 'running', fromSha: null, toSha: null, toVersion: CONTINUITY_UPDATE_VERSION, channel: 'release', steps: [], activeStep: null, reason: null, startedAt: 1, finishedAt: null };

interface ReviewReaderCaseSpec {
  name: 'verification' | 'session-review';
  messageType: string;
  payloadName: 'run' | 'result';
  readerName: 'verification' | 'reviewerResult';
  payload: Record<string, unknown>;
}

function reviewReaderCase({ name, messageType, payloadName, readerName, payload }: ReviewReaderCaseSpec): CollectionContinuityCase {
  return storeReaderCase({
    name,
    show: async ({ page, sessionId }) => {
      await preloadModules(page, [MODULE_URLS.reviewStore]);
      await page.evaluate(({ reviewUrl, targetSessionId }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        Reflect.set(window, '__continuityReviewChanges', 0);
        const unsubscribe = (cache[reviewUrl].onReviewChange as (listener: (id: string) => void) => () => void)((id) => {
          if (id === targetSessionId) Reflect.set(window, '__continuityReviewChanges', Number(Reflect.get(window, '__continuityReviewChanges')) + 1);
        });
        Reflect.set(window, '__continuityReviewUnsubscribe', unsubscribe);
      }, { reviewUrl: MODULE_URLS.reviewStore, targetSessionId: sessionId });
      await ingestStoreMessage(page, { type: messageType, id: sessionId, [payloadName]: { sessionId, ...payload } });
    },
    problem: ({ page, sessionId }) => page.evaluate(({ reviewUrl, targetSessionId, reader }) => {
      const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
      const review = (cache[reviewUrl].reviewOf as (id: string) => Record<string, { status: string } | null> | null)(targetSessionId);
      const status = review?.[reader]?.status;
      if (status !== 'running') return `the review read ${reader} ${String(status)}`;
      return Number(Reflect.get(window, '__continuityReviewChanges')) > 0 ? null : `the review was not told its ${reader} changed`;
    }, { reviewUrl: MODULE_URLS.reviewStore, targetSessionId: sessionId, reader: readerName }),
    restore: async ({ page, sessionId }) => {
      await page.evaluate(() => (Reflect.get(window, '__continuityReviewUnsubscribe') as () => void)());
      await ingestStoreMessage(page, { type: messageType, id: sessionId, [payloadName]: null });
    },
  });
}

function isPreviewOffered(page: Page, sessionId: string): Promise<boolean> {
  return page.evaluate(({ previewUrl, targetSessionId }) => {
    const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
    return (cache[previewUrl].previewPage as { isAvailableFor(id: string): boolean }).isAvailableFor(targetSessionId);
  }, { previewUrl: MODULE_URLS.previewPage, targetSessionId: sessionId });
}

async function expectPreview(page: Page, sessionId: string, message: Record<string, unknown>, isExpected: boolean): Promise<void> {
  await page.evaluate(() => Reflect.set(window, '__continuityPreviewTold', false));
  await ingestStoreMessage(page, message);
  const wasTold = await page.evaluate(() => Reflect.get(window, '__continuityPreviewTold') === true);
  const isOffered = await isPreviewOffered(page, sessionId);
  if (isOffered !== isExpected) throw new Error(`after ${JSON.stringify(message)} the preview was ${isOffered ? 'offered' : 'not offered'}`);
  if (!wasTold) throw new Error(`the session pages were not told of ${JSON.stringify(message)}`);
}

const CONTINUITY_GONE_SESSION_ID = 'continuity-gone-session';

function wakesMessage(sessionId: string, wakeIds: readonly string[]): Record<string, unknown> {
  const wakes = wakeIds.map((wakeId) => ({ id: wakeId, kind: 'in', pattern: null, text: wakeId, nextFireAt: Date.now() + 3_600_000, nextFire: '' }));
  return { type: 'session-wakes', id: sessionId, wakes };
}

function shownWakeChips(page: Page, sessionId: string): Promise<number> {
  return page.evaluate((id) => document.querySelectorAll(`[data-wake-chip-for="${CSS.escape(id)}"]:not([hidden]) .session-wake-chip`).length, sessionId);
}

function storedWakeCount(page: Page, sessionId: string): Promise<number> {
  return page.evaluate(({ wakesUrl, id }) => {
    const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
    return (cache[wakesUrl].wakesOf as (wakesSessionId: string) => readonly unknown[])(id).length;
  }, { wakesUrl: MODULE_URLS.sessionWakesCollection, id: sessionId });
}

async function assertWakeChip(page: Page, sessionId: string, isExpected: boolean, when: string): Promise<void> {
  const chipCount = await shownWakeChips(page, sessionId);
  const storedCount = await storedWakeCount(page, sessionId);
  if ((chipCount > 0) !== isExpected || (storedCount > 0) !== isExpected) throw new Error(`${when} the session showed ${chipCount} wake chips and the store held ${storedCount} wakes`);
}

const sessionWakesReaderCase = storeReaderCase({
  name: 'session-wakes',
  show: async ({ page, sessionId }) => {
    await preloadModules(page, [MODULE_URLS.sessionWakesCollection]);
    await ingestStoreMessage(page, wakesMessage(CONTINUITY_GONE_SESSION_ID, ['w1']));
    await ingestStoreMessage(page, { type: 'session-removed', id: CONTINUITY_GONE_SESSION_ID, session: CONTINUITY_GONE_SESSION_ID });
    await assertWakeChip(page, CONTINUITY_GONE_SESSION_ID, false, 'after its removal');
    await ingestStoreMessage(page, wakesMessage(sessionId, []));
    await assertWakeChip(page, sessionId, false, 'after a push with no wakes');
    await ingestStoreMessage(page, wakesMessage(sessionId, ['w1']));
  },
  problem: async ({ page, sessionId }) => ((await shownWakeChips(page, sessionId)) > 0 ? null : 'the wake chip was not shown'),
  restore: ({ page, sessionId }) => ingestStoreMessage(page, wakesMessage(sessionId, [])),
});

const SESSION_WAKES_CASE: CollectionContinuityCase = {
  ...sessionWakesReaderCase,
  async prepare(ctx, check) {
    const handle = await sessionWakesReaderCase.prepare(ctx, check);
    if (check !== 'C3') return handle;
    return {
      ...handle,
      cleanup: async () => {
        try {
          await assertWakeChip(ctx.page, ctx.sessionId, false, 'after a reconnect to a server with no wakes');
        } finally {
          await handle.cleanup();
        }
      },
    };
  },
};

const CANCEL_WAKE_REFUSED_TEXT = 'Continuity C2 injected failure for cancel-wake';

const SECRET_DECISION_REFUSED_TEXT = 'Continuity C2 injected failure for secret-decision';
const CONTINUITY_SECRET_NAME = 'CONTINUITY_KEY';
const CONTINUITY_SECRET_VALUE = 'zq81-continuity-typed-value';

function secretCardMessage(sessionId: string, missingNames: readonly string[] | null): Record<string, unknown> {
  const card = missingNames === null ? null : { names: [CONTINUITY_SECRET_NAME], reason: null, phase: 'asking', readingName: null, missingNames, from: 'the age file', failure: null };
  return { type: 'session-secret-request', id: sessionId, card };
}

function shownSecretCards(page: Page): Promise<number> {
  return page.locator('.secret-request').count();
}

function storedSecretCards(page: Page): Promise<string> {
  return page.evaluate((secretsUrl) => {
    const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
    return JSON.stringify((cache[secretsUrl].default as { state: unknown }).state);
  }, MODULE_URLS.secretsCollection);
}

const secretsReaderCase = storeReaderCase({
  name: 'secrets',
  show: async ({ page, sessionId }) => {
    await preloadModules(page, [MODULE_URLS.secretsCollection]);
    await ingestStoreMessage(page, secretCardMessage(sessionId, []));
    if ((await shownSecretCards(page)) !== 1) throw new Error('a pushed secret request was not shown');
    await ingestStoreMessage(page, secretCardMessage(sessionId, null));
    if ((await shownSecretCards(page)) !== 0) throw new Error('a closed secret request stayed shown');
    await ingestStoreMessage(page, { type: 'secret-requests-snapshot', requests: { [sessionId]: secretCardMessage(sessionId, []).card } });
  },
  problem: async ({ page, sessionId }) => {
    const shownCount = await shownSecretCards(page);
    const isStored = (await storedSecretCards(page)).includes(sessionId);
    return shownCount === 1 && isStored ? null : `the secret request was shown ${shownCount} times, stored ${isStored}`;
  },
  restore: ({ page, sessionId }) => ingestStoreMessage(page, secretCardMessage(sessionId, null)),
});

const SECRETS_CASE: CollectionContinuityCase = {
  ...secretsReaderCase,
  async prepare(ctx, check) {
    const handle = await secretsReaderCase.prepare(ctx, check);
    if (check !== 'C3') return handle;
    return {
      ...handle,
      cleanup: async () => {
        try {
          const shownCount = await shownSecretCards(ctx.page);
          const isStored = (await storedSecretCards(ctx.page)).includes(ctx.sessionId);
          if (shownCount !== 0 || isStored) throw new Error(`after a reconnect to a server with no secret request it was shown ${shownCount} times, stored ${isStored}`);
        } finally {
          await handle.cleanup();
        }
      },
    };
  },
};

const STORE_READER_CASES: readonly CollectionContinuityCase[] = [
  storeReaderCase({
    name: 'client-trust',
    show: async ({ page }) => {
      await ingestStoreMessage(page, { type: 'client-trust', trust: 'local' });
      if (!(await isShutdownOffered(page))) throw new Error('a local dashboard was not offered Shut down');
      await ingestStoreMessage(page, { type: 'client-trust', trust: 'remote' });
    },
    problem: async ({ page }) => (await isShutdownOffered(page) ? 'a remote dashboard was offered Shut down' : null),
    restore: ({ page }) => ingestStoreMessage(page, { type: 'client-trust', trust: 'local' }),
  }),
  storeReaderCase({
    name: 'health',
    show: async ({ page }) => {
      await setHealthFooterShown(page, true);
      await page.evaluate(() => document.querySelector('.health-stats')?.replaceChildren());
      await ingestStoreMessage(page, { type: 'health-snapshot', stats: CONTINUITY_HEALTH_SNAPSHOT });
    },
    problem: ({ page }) => page.evaluate(() => {
      const footerText = document.querySelector('.health-footer:not([hidden]) .health-stats')?.textContent ?? '';
      return footerText.includes('Uptime') ? null : `the health footer showed no snapshot: ${footerText}`;
    }),
    restore: ({ page }) => setHealthFooterShown(page, false),
  }),
  storeReaderCase({
    name: 'update',
    show: async ({ page }) => {
      await preloadModules(page, [MODULE_URLS.settingsBridge]);
      await ingestStoreMessage(page, { ...currentUpdateStatus(), latest: CONTINUITY_UPDATE_VERSION, updateAvailable: true });
      await ingestStoreMessage(page, { type: 'update-progress', journal: CONTINUITY_JOURNAL });
    },
    problem: ({ page }) => page.evaluate(({ bridgeUrl, version }) => {
      const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
      const { status, journal } = (cache[bridgeUrl].settingsUpdateState as () => { status: { latest?: string } | null; journal: { toVersion?: string } | null })();
      if (status?.latest !== version) return `Settings read latest ${String(status?.latest)}`;
      if (journal?.toVersion !== version) return `Settings read journal ${String(journal?.toVersion)}`;
      const noticeText = document.getElementById('update-notice')?.textContent ?? '';
      return noticeText.includes(version) ? null : `the update notice read "${noticeText}"`;
    }, { bridgeUrl: MODULE_URLS.settingsBridge, version: CONTINUITY_UPDATE_VERSION }),
    restore: async ({ page }) => {
      await ingestStoreMessage(page, currentUpdateStatus());
      await ingestStoreMessage(page, { type: 'update-progress', journal: { ...CONTINUITY_JOURNAL, state: 'idle' } });
    },
  }),
  reviewReaderCase({ name: 'verification', messageType: 'verification-run', payloadName: 'run', readerName: 'verification', payload: { sig: 'continuity', status: 'running', checks: [], finishedAt: null } }),
  reviewReaderCase({ name: 'session-review', messageType: 'session-review', payloadName: 'result', readerName: 'reviewerResult', payload: { sig: 'continuity', reviewer: { agent: 'codex', model: null }, status: 'running', verdict: null, summary: '', findings: [], error: null, startedAt: 1, finishedAt: null } }),
  storeReaderCase({
    name: 'session-previews',
    show: async ({ page, sessionId }) => {
      await preloadModules(page, [MODULE_URLS.previewPage, MODULE_URLS.pageRegistry]);
      await page.evaluate(({ registryUrl, targetSessionId }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const unsubscribe = (cache[registryUrl].onSessionPageChange as (listener: (pageId: string, id: string | null) => void) => () => void)((pageId, id) => {
          if (pageId === 'preview' && id === targetSessionId) Reflect.set(window, '__continuityPreviewTold', true);
        });
        Reflect.set(window, '__continuityPreviewUnsubscribe', unsubscribe);
      }, { registryUrl: MODULE_URLS.pageRegistry, targetSessionId: sessionId });
      await expectPreview(page, sessionId, { type: 'session-preview-changed', id: sessionId, port: 5173 }, true);
      await expectPreview(page, sessionId, { type: 'session-preview-changed', id: sessionId, port: null }, false);
      await expectPreview(page, sessionId, { type: 'session-previews-snapshot', ports: { [sessionId]: 5173 } }, true);
      await expectPreview(page, sessionId, { type: 'session-previews-snapshot', ports: {} }, false);
      await expectPreview(page, sessionId, { type: 'session-preview-changed', id: sessionId, port: 5173 }, true);
    },
    problem: async ({ page, sessionId }) => (await isPreviewOffered(page, sessionId) ? null : 'the preview was no longer offered'),
    restore: async ({ page, sessionId }) => {
      await page.evaluate(() => (Reflect.get(window, '__continuityPreviewUnsubscribe') as () => void)());
      await ingestStoreMessage(page, { type: 'session-preview-changed', id: sessionId, port: null });
    },
  }),
  SESSION_WAKES_CASE,
  SECRETS_CASE,
];

export const ACTION_CONTINUITY_CASES: readonly ActionContinuityCase[] = [
  {
    name: 'secret-decision',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, layout, sessionId, faults } = ctx;
      let sentValue = '';
      await openFocusBoard(page, layout);
      await preloadModules(page, [MODULE_URLS.secretsCollection, MODULE_URLS.sessionsCollection]);
      await ingestStoreMessage(page, secretCardMessage(sessionId, [CONTINUITY_SECRET_NAME]));
      if (check !== 'C2') {
        faults.stubRequestReply('secret-decision', (frame, nextSeq) => {
          sentValue = (frame.newValuesByName as Record<string, string> | undefined)?.[CONTINUITY_SECRET_NAME] ?? '';
          return {
            reply: { type: 'session-action-result', id: sessionId, ok: true, appliedSeq: nextSeq },
            push: secretCardMessage(sessionId, null),
          };
        });
      }
      if (layout === 'phone') await page.locator(PHONE_SESSION_TAB_SELECTOR).first().click();
      await page.locator('.secret-request-field-input').fill(CONTINUITY_SECRET_VALUE);
      await page.evaluate(({ sessionsUrl, settleMs, refusedText, typedValue }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const choiceButtons = (): HTMLButtonElement[] => [...document.querySelectorAll<HTMLButtonElement>('.secret-request-actions button')];
        const pressedButton = choiceButtons().find((choice) => choice.textContent === 'Allow once');
        const said = { notice: false, card: false, leak: '', typed: '', focus: '' };
        const readValue = (): string => {
          const shownButtons = choiceButtons();
          const noticeText = document.getElementById('header-error-notice')?.textContent ?? '';
          said.notice ||= noticeText.includes(refusedText);
          said.card ||= [...document.querySelectorAll('.session-action-status:not([hidden])')].some((status) => status.textContent?.trim().endsWith(refusedText));
          if (document.documentElement.outerHTML.includes(typedValue)) said.leak = 'the page text';
          if (JSON.stringify((cache[sessionsUrl].default as { state: unknown }).state).includes(typedValue)) said.leak = 'the sessions store';
          said.typed = document.querySelector<HTMLInputElement>('.secret-request-field-input')?.value ?? '';
          said.focus = document.activeElement?.textContent ?? '';
          if (shownButtons.length === 0) return 'gone';
          const disabledCount = shownButtons.filter((choice) => choice.disabled).length;
          if (disabledCount === shownButtons.length) return 'busy';
          return disabledCount === 0 ? 'idle' : `${disabledCount} of ${shownButtons.length} disabled`;
        };
        Reflect.set(window, '__continuitySecretSaid', said);
        Reflect.set(window, '__continuityActiveAction', {
          readValue,
          isOptimisticShown: () => readValue() === 'busy' && pressedButton?.isConnected === true,
          fire: () => {
            pressedButton?.focus();
            pressedButton?.click();
            Reflect.set(window, '__continuityActionPromise', new Promise<void>((resolve) => { setTimeout(resolve, settleMs); }));
          },
        });
      }, { sessionsUrl: MODULE_URLS.sessionsCollection, settleMs: SECRETS_ACTION_SETTLE_MS, refusedText: SECRET_DECISION_REFUSED_TEXT, typedValue: CONTINUITY_SECRET_VALUE });
      return {
        cleanup: async () => {
          const said = await page.evaluate(() => {
            (Reflect.get(window, '__continuityActiveAction') as { readValue: () => string }).readValue();
            return Reflect.get(window, '__continuitySecretSaid') as { notice: boolean; card: boolean; leak: string; typed: string; focus: string };
          });
          const storedText = await storedSecretCards(page);
          const cardCount = await shownSecretCards(page);
          await ingestStoreMessage(page, secretCardMessage(sessionId, null));
          await openFocusBoard(page, layout);
          if (said.leak !== '' || storedText.includes(CONTINUITY_SECRET_VALUE)) throw new Error(`the typed value reached ${said.leak === '' ? 'the secrets store' : said.leak}`);
          if (check !== 'C2' && sentValue !== CONTINUITY_SECRET_VALUE) throw new Error('the request did not carry the typed value');
          if (check === 'C2' && !(said.notice && said.card)) throw new Error(`the refusal was shown ${JSON.stringify({ notice: said.notice, card: said.card })}, expected the same words in both`);
          if (check === 'C2' && said.typed !== CONTINUITY_SECRET_VALUE) throw new Error('a refused answer lost the typed value');
          if (check === 'C2' && layout === 'desktop' && said.focus !== 'Allow once') throw new Error(`a refused Allow once left focus on ${JSON.stringify(said.focus.slice(0, 40))}`);
          const expectedCardCount = check === 'C2' ? 1 : 0;
          if (cardCount !== expectedCardCount) throw new Error(`after ${check} the secret request was shown ${cardCount} times, expected ${expectedCardCount}`);
        },
      };
    },
  },
  {
    name: 'cancel-wake',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, layout, sessionId, faults } = ctx;
      await openFocusBoard(page, layout);
      await preloadModules(page, [MODULE_URLS.sessionWakes, MODULE_URLS.sessionWakesCollection]);
      await ingestStoreMessage(page, wakesMessage(sessionId, ['w1', 'w2']));
      if (check !== 'C2') {
        faults.stubRequestReply('cancel-wake', (_frame, nextSeq) => ({
          reply: { type: 'session-action-result', id: sessionId, ok: true, appliedSeq: nextSeq },
          push: wakesMessage(sessionId, ['w1']),
        }));
      }
      await page.evaluate(({ wakesUrl, id, settleMs, refusedText }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        (cache[wakesUrl].openSessionWakes as (wakesSessionId: string) => void)(id);
        const cancelButton = (): HTMLButtonElement | null => document.querySelector<HTMLButtonElement>('.session-wake-rows button[aria-label="Cancel wake w2"]');
        const pressedButton = cancelButton();
        const readValue = (): string => {
          const shownButton = cancelButton();
          if (!shownButton) return 'gone';
          if ((document.getElementById('header-error-notice')?.textContent ?? '').includes(refusedText)) Reflect.set(window, '__continuityWakeNoticeSaid', true);
          Reflect.set(window, '__continuityWakeFocus', document.activeElement?.getAttribute('aria-label') ?? 'none');
          return shownButton.disabled ? 'busy' : 'idle';
        };
        Reflect.set(window, '__continuityWakeNoticeSaid', false);
        Reflect.set(window, '__continuityActiveAction', {
          readValue,
          isOptimisticShown: () => readValue() === 'busy' && cancelButton() === pressedButton,
          fire: () => {
            pressedButton?.focus();
            pressedButton?.click();
            Reflect.set(window, '__continuityActionPromise', new Promise<void>((resolve) => { setTimeout(resolve, settleMs); }));
          },
        });
      }, { wakesUrl: MODULE_URLS.sessionWakes, id: sessionId, settleMs: SECRETS_ACTION_SETTLE_MS, refusedText: CANCEL_WAKE_REFUSED_TEXT });
      return {
        cleanup: async () => {
          const said = await page.evaluate((refusedText) => ({
            notice: Reflect.get(window, '__continuityWakeNoticeSaid') === true,
            focus: String(Reflect.get(window, '__continuityWakeFocus')),
            card: [...document.querySelectorAll('.session-action-status:not([hidden])')].some((status) => status.textContent?.trim().endsWith(refusedText)),
          }), CANCEL_WAKE_REFUSED_TEXT);
          const rowCount = await page.locator('.session-wake-rows .session-wake-row').count();
          await page.locator('.dialog').getByRole('button', { name: 'Close', exact: true }).click();
          await ingestStoreMessage(page, wakesMessage(sessionId, []));
          if (check === 'C2' && !(said.notice && said.card)) throw new Error(`the refusal was shown ${JSON.stringify(said)}, expected the same words in both`);
          if (check === 'C2' && said.focus !== 'Cancel wake w2') throw new Error(`a refused Cancel wake w2 left focus on ${said.focus}`);
          const expectedRowCount = check === 'C2' ? 2 : 1;
          if (rowCount !== expectedRowCount) throw new Error(`after ${check} the list showed ${rowCount} wakes, expected ${expectedRowCount}`);
        },
      };
    },
  },
  {
    name: 'sign-in-start',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, layout, sessionId, faults } = ctx;
      await openFocusBoard(page, layout);
      const sessionRow = page.locator(`button.session-row[data-id="${sessionId}"]`).first();
      if (layout === 'phone' && await sessionRow.isVisible()) await sessionRow.click();
      await preloadModules(page, [MODULE_URLS.sessionsCollection, SESSIONS_CORE_URL]);
      if (check === 'C1' || check === 'C5') {
        const isAccepted = check === 'C5';
        faults.stubRequestReply('sign-in-start', (_frame, nextSeq) => ({
          reply: { type: 'sign-in-start-result', id: sessionId, ok: isAccepted, error: isAccepted ? null : 'Continuity keeps the card offered for the next check', appliedSeq: nextSeq },
          push: { type: 'hooks-updated', count: 0 },
        }));
      }
      const offeredSignInCards = page.locator('.session-chat .chat-card[data-card-type="sign-in"][data-keys-ready]:not([data-resolved="true"])');
      const anySignInCards = page.locator('.session-chat .chat-card[data-card-type="sign-in"]');
      if ((await page.locator('.session-chat').count()) === 0) await toggleChatView(page);
      const composer = page.locator('.session-chat').getByRole('textbox', { name: 'Message the agent' });
      await composer.waitFor({ timeout: 10000 });
      if ((await anySignInCards.count()) === 0) {
        await composer.fill('login-expired');
        await composer.press('Enter');
      }
      await offeredSignInCards.first().waitFor({ state: 'attached', timeout: 15000 });
      const pendingKey = await page.evaluate(({ coreUrl, targetSessionId }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        return (cache[coreUrl].sessionPendingRequestKey as (type: string, id: string) => string)('sign-in-start', targetSessionId);
      }, { coreUrl: SESSIONS_CORE_URL, targetSessionId: sessionId });
      await page.evaluate(({ sessionsUrl, key }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const sessions = cache[sessionsUrl].default as { state: { pendingRequests: string[] } };
        const readValue = (): string => (sessions.state.pendingRequests.includes(key) ? 'in-flight' : 'idle');
        Reflect.set(window, '__continuityActiveAction', {
          readValue,
          isOptimisticShown: () => readValue() === 'in-flight',
          fire: () => {
            const openCards = [...document.querySelectorAll<HTMLElement>('.session-chat .chat-card[data-card-type="sign-in"]:not([data-resolved="true"])')];
            const signInButton = [...(openCards.at(-1)?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find((candidate) => candidate.textContent?.includes('Sign in'));
            signInButton?.click();
            Reflect.set(window, '__continuityActionPromise', new Promise<void>((resolve) => {
              const deadline = performance.now() + 20000;
              const poll = (): void => {
                if (readValue() === 'idle' || performance.now() > deadline) { resolve(); return; }
                setTimeout(poll, 20);
              };
              setTimeout(poll, 20);
            }));
          },
        });
      }, { sessionsUrl: MODULE_URLS.sessionsCollection, key: pendingKey });
      return {
        cleanup: async () => {
          if (check !== 'C5') return;
          await page.evaluate(async ({ targetSessionId, sessionsUrl }) => {
            const tokenResponse = await fetch('/control-token');
            const { token } = await tokenResponse.json() as { token: string };
            const controlSocket = new WebSocket(`ws://${location.host}/control?token=${encodeURIComponent(token)}`);
            await new Promise((resolve) => { controlSocket.addEventListener('open', resolve); });
            controlSocket.send(JSON.stringify({ type: 'sign-in-start', id: targetSessionId, requestId: 'continuity-sign-in-cleanup' }));
            const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
            const sessions = cache[sessionsUrl].default as { state: { byId: Record<string, { state?: string }> } };
            const deadline = performance.now() + 15000;
            while (sessions.state.byId[targetSessionId]?.state === 'WAITING' && performance.now() < deadline) {
              await new Promise((resolve) => { setTimeout(resolve, 100); });
            }
            controlSocket.close();
          }, { targetSessionId: sessionId, sessionsUrl: MODULE_URLS.sessionsCollection });
        },
      };
    },
  },
  {
    name: 'wake-at-limit-reset',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, layout, sessionId, faults } = ctx;
      await openFocusBoard(page, layout);
      const sessionRow = page.locator(`button.session-row[data-id="${sessionId}"]`).first();
      if (layout === 'phone' && await sessionRow.isVisible()) await sessionRow.click();
      await preloadModules(page, [MODULE_URLS.sessionsCollection, SESSIONS_CORE_URL]);
      if (check === 'C1' || check === 'C5') {
        const isAccepted = check === 'C5';
        faults.stubRequestReply('wake-at-limit-reset', (_frame, nextSeq) => ({
          reply: { type: 'wake-at-limit-reset-result', id: sessionId, ok: isAccepted, error: isAccepted ? null : 'Continuity keeps the card open for the next check', appliedSeq: nextSeq },
          push: { type: 'hooks-updated', count: 0 },
        }));
      }
      const openLimitCards = page.locator('.session-chat .chat-card[data-card-type="usage-limit"][data-keys-ready]:not([data-resolved="true"])');
      const anyLimitCards = page.locator('.session-chat .chat-card[data-card-type="usage-limit"]');
      if ((await page.locator('.session-chat').count()) === 0) await toggleChatView(page);
      const composer = page.locator('.session-chat').getByRole('textbox', { name: 'Message the agent' });
      await composer.waitFor({ timeout: 10000 });
      if ((await anyLimitCards.count()) === 0) {
        await composer.fill('limit-soon');
        await composer.press('Enter');
      }
      await openLimitCards.first().waitFor({ state: 'attached', timeout: 15000 });
      if (check === 'C1') {
        const shownRow = page.locator(`${layout === 'phone' ? '.phone-board-list ' : ''}button.session-row[data-id="${sessionId}"]`).first();
        const leaveSession = async (): Promise<void> => {
          if (layout !== 'phone') {
            await openPacksScreen(page, layout);
            return;
          }
          for (let step = 0; step < 3 && !(await shownRow.isVisible()); step += 1) {
            await openFocusBoard(page, layout);
            await page.waitForTimeout(300);
          }
        };
        const returnToSession = async (): Promise<void> => {
          if (layout === 'phone') await shownRow.click();
          if (layout !== 'phone') await openFocusBoard(page, layout);
          await page.waitForTimeout(1500);
        };
        await leaveSession();
        await returnToSession();
        const reopenedSession = await page.evaluate(({ sessionsUrl, targetSessionId }) => {
          const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
          const sessions = cache[sessionsUrl].default as { state: { byId: Record<string, { state?: string; pendingPromptKind?: string | null }> } };
          const record = sessions.state.byId[targetSessionId];
          return `${String(record?.state)} ${String(record?.pendingPromptKind)}`;
        }, { sessionsUrl: MODULE_URLS.sessionsCollection, targetSessionId: sessionId });
        if (layout === 'phone') await leaveSession();
        await shownRow.waitFor({ state: 'visible', timeout: 5000 });
        const reopenedRowText = await shownRow.innerText();
        const problems = [
          ...(reopenedSession === 'WAITING rate-limit' ? [] : [`the session is ${reopenedSession}`]),
          ...(/limit until/i.test(reopenedRowText) ? [] : [`the row reads ${JSON.stringify(reopenedRowText)}`]),
        ];
        if (problems.length > 0) throw new Error(`opening a session waiting on its usage limit changed it: ${problems.join('; ')}`);
        if (layout === 'phone') await returnToSession();
        if ((await page.locator('.session-chat').count()) === 0) await toggleChatView(page);
        await openLimitCards.first().waitFor({ state: 'attached', timeout: 15000 });
      }
      const pendingKey = await page.evaluate(({ coreUrl, targetSessionId }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        return (cache[coreUrl].sessionPendingRequestKey as (type: string, id: string) => string)('wake-at-limit-reset', targetSessionId);
      }, { coreUrl: SESSIONS_CORE_URL, targetSessionId: sessionId });
      await page.evaluate(({ sessionsUrl, key }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const sessions = cache[sessionsUrl].default as { state: { pendingRequests: string[] } };
        const readValue = (): string => (sessions.state.pendingRequests.includes(key) ? 'in-flight' : 'idle');
        Reflect.set(window, '__continuityActiveAction', {
          readValue,
          isOptimisticShown: () => readValue() === 'in-flight',
          fire: () => {
            const openCards = [...document.querySelectorAll<HTMLElement>('.session-chat .chat-card[data-card-type="usage-limit"]:not([data-resolved="true"])')];
            const continueButton = [...(openCards.at(-1)?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find((candidate) => candidate.textContent?.includes('Continue at reset'));
            continueButton?.click();
            Reflect.set(window, '__continuityActionPromise', new Promise<void>((resolve) => {
              const deadline = performance.now() + 20000;
              const poll = (): void => {
                if (readValue() === 'idle' || performance.now() > deadline) { resolve(); return; }
                setTimeout(poll, 20);
              };
              setTimeout(poll, 20);
            }));
          },
        });
      }, { sessionsUrl: MODULE_URLS.sessionsCollection, key: pendingKey });
      return {
        cleanup: async () => {
          if (check !== 'C5') return;
          const deliveryProblem = await page.evaluate(async ({ targetSessionId, sessionsUrl }) => {
            const tokenResponse = await fetch('/control-token');
            const { token } = await tokenResponse.json() as { token: string };
            const controlSocket = new WebSocket(`ws://${location.host}/control?token=${encodeURIComponent(token)}`);
            await new Promise((resolve) => { controlSocket.addEventListener('open', resolve); });
            const wakeReply = new Promise<{ ok?: boolean; error?: string }>((resolve) => {
              controlSocket.addEventListener('message', (event) => {
                const frame = JSON.parse(String(event.data)) as { requestId?: string; ok?: boolean; error?: string };
                if (frame.requestId === 'continuity-real-limit-wake') resolve(frame);
              });
              setTimeout(() => resolve({ ok: false, error: 'the server gave no answer' }), 10000);
            });
            controlSocket.send(JSON.stringify({ type: 'wake-at-limit-reset', id: targetSessionId, requestId: 'continuity-real-limit-wake' }));
            const reply = await wakeReply;
            const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
            const sessions = cache[sessionsUrl].default as { state: { byId: Record<string, { state?: string }> } };
            const deadline = performance.now() + 120000;
            while (reply.ok === true && sessions.state.byId[targetSessionId]?.state === 'WAITING' && performance.now() < deadline) {
              await new Promise((resolve) => { setTimeout(resolve, 250); });
            }
            controlSocket.close();
            if (reply.ok !== true) return `the server set no wake at the limit reset: ${String(reply.error)}`;
            const finalState = sessions.state.byId[targetSessionId]?.state;
            return finalState === 'RUNNING' ? null : `the wake at the limit reset was not delivered: ${String(finalState)}`;
          }, { targetSessionId: sessionId, sessionsUrl: MODULE_URLS.sessionsCollection });
          if (deliveryProblem !== null) throw new Error(deliveryProblem);
        },
      };
    },
  },
  {
    name: 'add-repo-roots',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx) {
      const { page, projectDirectory } = ctx;
      await preloadModules(page, [MODULE_URLS.settingsCollection, MODULE_URLS.addRepoRoots, MODULE_URLS.updateSettings]);
      const addedRoot = projectDirectory;
      await page.evaluate(async ({ settingsUrl, updateUrl, actionUrl, rootPath }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const snapshot = cache[settingsUrl].settingsPayloadSnapshot as () => { repoRoots?: string[] };
        const updateSettings = cache[updateUrl].default as (input: { settings: Record<string, unknown> }) => Promise<unknown>;
        const current = snapshot().repoRoots ?? [];
        const filtered = current.filter((entry) => entry !== rootPath);
        if (filtered.length !== current.length) await updateSettings({ settings: { repoRoots: filtered } });
        const readRoots = (): string => JSON.stringify(snapshot().repoRoots ?? []);
        Reflect.set(window, '__continuityActiveAction', {
          readValue: readRoots,
          isOptimisticShown: () => readRoots().includes(rootPath),
          fire: () => {
            const runAction = cache[actionUrl].default as (input: { roots: string[] }) => Promise<unknown>;
            Reflect.set(window, '__continuityActionPromise', runAction({ roots: [rootPath] }));
          },
        });
      }, { settingsUrl: MODULE_URLS.settingsCollection, updateUrl: MODULE_URLS.updateSettings, actionUrl: MODULE_URLS.addRepoRoots, rootPath: addedRoot });
      return {
        cleanup: async () => {
          await page.evaluate(async ({ settingsUrl, updateUrl, rootPath }) => {
            const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
            const snapshot = cache[settingsUrl].settingsPayloadSnapshot as () => { repoRoots?: string[] };
            const updateSettings = cache[updateUrl].default as (input: { settings: Record<string, unknown> }) => Promise<unknown>;
            const current = snapshot().repoRoots ?? [];
            const filtered = current.filter((entry) => entry !== rootPath);
            if (filtered.length !== current.length) await updateSettings({ settings: { repoRoots: filtered } });
          }, { settingsUrl: MODULE_URLS.settingsCollection, updateUrl: MODULE_URLS.updateSettings, rootPath: addedRoot });
        },
      };
    },
  },
  {
    name: 'add-session',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, sessionId, projectDirectory, faults } = ctx;
      await preloadModules(page, [MODULE_URLS.studioCollection, MODULE_URLS.addSession]);
      await seedStudioAreaFixture(page, sessionId, projectDirectory);
      const nextAgent = 'codex';
      if (check === 'C1' || check === 'C5') {
        faults.stubRequestReply('add-session', (_frame, nextSeq) => ({
          reply: { type: 'add-session-result', ok: true, sessionId, appliedSeq: nextSeq },
          push: { type: 'session-renamed', id: sessionId, oldName: 'continuity', newName: 'continuity-studio' },
        }));
      }
      await page.evaluate(({ studioUrl, actionUrl, targetPath, targetAgent }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const studio = cache[studioUrl].default as { state: { areas: Array<{ branchAgentId?: string | null }> } };
        const readAgent = (): string => studio.state.areas[0]?.branchAgentId ?? '';
        Reflect.set(window, '__continuityActiveAction', {
          readValue: readAgent,
          isOptimisticShown: () => readAgent() === targetAgent,
          fire: () => {
            const runAction = cache[actionUrl].runStudioAddSession as (input: { name: string; path: string; agent: string }) => Promise<unknown>;
            Reflect.set(window, '__continuityActionPromise', runAction({
              name: `continuity-branch-${Date.now()}`,
              path: targetPath,
              agent: targetAgent,
            }));
          },
        });
      }, { studioUrl: MODULE_URLS.studioCollection, actionUrl: MODULE_URLS.addSession, targetPath: projectDirectory, targetAgent: nextAgent });
      return {
        cleanup: async () => {
          await seedStudioAreaFixture(page, sessionId, projectDirectory);
        },
      };
    },
  },
  accountRequestCase('agent-account-default', MODULE_URLS.agentAccountDefault),
  accountRequestCase('agent-account-remove', MODULE_URLS.agentAccountRemove),
  accountRequestCase('agent-account-rename', MODULE_URLS.agentAccountRename),
  accountRequestCase('agent-lane-account', MODULE_URLS.agentLaneAccount),
  {
    name: 'answer-approval',
    checks: ['C1', 'C2', 'C5'],
    prepare: (ctx, check) => prepareSessionWaitActionCase(ctx, check, {
      requestType: 'answer-approval',
      actionUrl: MODULE_URLS.answerApproval,
      payload: (id) => ({ id, approvalRequestId: 'continuity-approval-1', answers: { 'Proceed?': 'Yes' } }),
    }),
  },
  {
    name: 'decide-approval',
    checks: ['C1', 'C2', 'C5'],
    prepare: (ctx, check) => prepareSessionWaitActionCase(ctx, check, {
      requestType: 'decide-approval',
      actionUrl: MODULE_URLS.decideApproval,
      payload: (id) => ({ id, approvalRequestId: 'continuity-approval-2', decision: 'allow' }),
    }),
  },
  {
    name: 'plan-decision',
    checks: ['C1', 'C2', 'C5'],
    prepare: (ctx, check) => prepareSessionWaitActionCase(ctx, check, {
      requestType: 'plan-decision',
      actionUrl: MODULE_URLS.planDecision,
      payload: (id) => ({ id, decision: 'approve' }),
    }),
  },
  {
    name: 'branch-spawn',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, sessionId, projectDirectory, faults } = ctx;
      await preloadModules(page, [MODULE_URLS.studioCollection, MODULE_URLS.branchSpawn]);
      await seedStudioAreaFixture(page, sessionId, projectDirectory);
      const targetBoxId = 'area-box-1';
      if (check === 'C1' || check === 'C5') {
        faults.stubRequestReply('branch-spawn', (_frame, nextSeq) => ({
          reply: { type: 'branch-spawn-result', id: sessionId, ok: true, branchId: `continuity-branch-${nextSeq}`, appliedSeq: nextSeq },
          push: { type: 'director-digest-kept', id: sessionId },
        }));
      }
      await page.evaluate(({ studioUrl, actionUrl, targetSessionId, boxId }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const studio = cache[studioUrl].default as { state: { spawningBoxIds: string[] } };
        const readSpawning = (): string => (studio.state.spawningBoxIds.includes(boxId) ? 'spawning' : 'idle');
        Reflect.set(window, '__continuityActiveAction', {
          readValue: readSpawning,
          isOptimisticShown: () => readSpawning() === 'spawning',
          fire: () => {
            const runAction = cache[actionUrl].default as (input: { id: string; aboutBoxId: string; prompt: string }) => Promise<unknown>;
            Reflect.set(window, '__continuityActionPromise', runAction({
              id: targetSessionId,
              aboutBoxId: boxId,
              prompt: 'Continuity branch spawn check',
            }));
          },
        });
      }, { studioUrl: MODULE_URLS.studioCollection, actionUrl: MODULE_URLS.branchSpawn, targetSessionId: sessionId, boxId: targetBoxId });
      return {
        cleanup: async () => {
          await seedStudioAreaFixture(page, sessionId, projectDirectory);
        },
      };
    },
  },
  {
    name: 'chat-cancel',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, sessionId, faults } = ctx;
      await preloadModules(page, [MODULE_URLS.ingest, MODULE_URLS.seq, MODULE_URLS.chatOutboxCollection, MODULE_URLS.chatCancel]);
      const entryId = `continuity-held-${Date.now()}`;
      if (check === 'C5') {
        faults.stubRequestReply('chat-cancel', (_frame, nextSeq) => ({
          reply: { type: 'chat-cancel-result', id: sessionId, entryId, cancelledTexts: ['held message for cancel check'], appliedSeq: nextSeq },
          push: { type: 'session-status', id: sessionId, session: 'continuity', timestamp: Date.now(), chatOutbox: [] },
        }));
      }
      await page.evaluate(({ ingestUrl, seqUrl, outboxUrl, actionUrl, targetSessionId, targetEntryId }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const ingestControlMessage = cache[ingestUrl].ingestControlMessage as (msg: Record<string, unknown>) => string;
        const currentSeq = cache[seqUrl].currentSeq as () => number;
        ingestControlMessage({
          type: 'session-status',
          seq: currentSeq() + 1,
          id: targetSessionId,
          session: 'continuity',
          timestamp: Date.now(),
          chatOutbox: [
            {
              entryId: targetEntryId,
              text: 'held message for cancel check',
              attachments: [],
              state: 'held',
              failure: null,
              shouldOpenTerminal: false,
              origin: 'operator',
            },
          ],
        });
        const entriesOf = cache[outboxUrl].chatOutboxEntriesOf as (id: string) => ReadonlyArray<{ entryId: string }>;
        const readCount = (): string => (entriesOf(targetSessionId).some((entry) => entry.entryId === targetEntryId) ? 'present' : 'removed');
        Reflect.set(window, '__continuityActiveAction', {
          readValue: readCount,
          isOptimisticShown: () => readCount() === 'removed',
          fire: () => {
            const runAction = cache[actionUrl].default as (input: { id: string; entryId: string }) => Promise<unknown>;
            Reflect.set(window, '__continuityActionPromise', runAction({ id: targetSessionId, entryId: targetEntryId }));
          },
        });
      }, { ingestUrl: MODULE_URLS.ingest, seqUrl: MODULE_URLS.seq, outboxUrl: MODULE_URLS.chatOutboxCollection, actionUrl: MODULE_URLS.chatCancel, targetSessionId: sessionId, targetEntryId: entryId });
      return {
        cleanup: async () => {
          await page.evaluate(({ ingestUrl, seqUrl, targetSessionId }) => {
            const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
            const ingestControlMessage = cache[ingestUrl].ingestControlMessage as (msg: Record<string, unknown>) => string;
            const currentSeq = cache[seqUrl].currentSeq as () => number;
            ingestControlMessage({
              type: 'session-status',
              seq: currentSeq() + 1,
              id: targetSessionId,
              session: 'continuity',
              timestamp: Date.now(),
              chatOutbox: [],
            });
          }, { ingestUrl: MODULE_URLS.ingest, seqUrl: MODULE_URLS.seq, targetSessionId: sessionId });
        },
      };
    },
  },
  {
    name: 'chat-send',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, sessionId, faults } = ctx;
      await preloadModules(page, [MODULE_URLS.ingest, MODULE_URLS.seq, MODULE_URLS.chatOutboxCollection, MODULE_URLS.chatSend]);
      const probeText = `continuity chat probe ${Date.now()}`;
      if (check === 'C5') {
        faults.stubRequestReply('chat-send', (_frame, nextSeq) => ({
          reply: { type: 'chat-send-result', id: sessionId, ok: true, acceptedAt: Date.now(), appliedSeq: nextSeq },
          push: {
            type: 'session-status',
            id: sessionId,
            session: 'continuity',
            timestamp: Date.now(),
            chatOutbox: [
              {
                entryId: `server-outbox-${nextSeq}`,
                text: probeText,
                attachments: [],
                state: 'held',
                failure: null,
                shouldOpenTerminal: false,
                origin: 'operator',
              },
            ],
          },
        }));
      }
      await page.evaluate(({ outboxUrl, actionUrl, targetSessionId, expectedText }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const entriesOf = cache[outboxUrl].chatOutboxEntriesOf as (id: string) => ReadonlyArray<{ text: string }>;
        const readHasPrompt = (): string => (entriesOf(targetSessionId).some((entry) => entry.text === expectedText) ? 'shown' : 'absent');
        Reflect.set(window, '__continuityActiveAction', {
          readValue: readHasPrompt,
          isOptimisticShown: () => readHasPrompt() === 'shown',
          fire: () => {
            const runAction = cache[actionUrl].default as (input: { id: string; text: string; attachments: string[]; isTurnRunning: boolean }) => Promise<unknown>;
            Reflect.set(window, '__continuityActionPromise', runAction({
              id: targetSessionId,
              text: expectedText,
              attachments: [],
              isTurnRunning: true,
            }));
          },
        });
      }, { outboxUrl: MODULE_URLS.chatOutboxCollection, actionUrl: MODULE_URLS.chatSend, targetSessionId: sessionId, expectedText: probeText });
      return {
        cleanup: async () => {
          await page.evaluate(({ ingestUrl, seqUrl, targetSessionId }) => {
            const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
            const ingestControlMessage = cache[ingestUrl].ingestControlMessage as (msg: Record<string, unknown>) => string;
            const currentSeq = cache[seqUrl].currentSeq as () => number;
            ingestControlMessage({
              type: 'session-status',
              seq: currentSeq() + 1,
              id: targetSessionId,
              session: 'continuity',
              timestamp: Date.now(),
              chatOutbox: [],
            });
          }, { ingestUrl: MODULE_URLS.ingest, seqUrl: MODULE_URLS.seq, targetSessionId: sessionId });
        },
      };
    },
  },
  {
    name: 'chat-stop',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, sessionId, faults } = ctx;
      let stopRequestCount = 0;
      await preloadModules(page, [MODULE_URLS.ingest, MODULE_URLS.seq, MODULE_URLS.sessionsCollection, MODULE_URLS.chatStop]);
      if (check === 'C1' || check === 'C5') {
        faults.stubRequestReply('chat-stop', (_frame, nextSeq) => {
          stopRequestCount += 1;
          return {
            reply: { type: 'session-action-result', id: sessionId, ok: true, appliedSeq: nextSeq },
            push: { type: 'hooks-updated', count: 0 },
          };
        });
      }
      await page.evaluate(({ ingestUrl, seqUrl, sessionsUrl, actionUrl, targetSessionId }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const ingestControlMessage = cache[ingestUrl].ingestControlMessage as (msg: Record<string, unknown>) => string;
        const currentSeq = cache[seqUrl].currentSeq as () => number;
        ingestControlMessage({
          type: 'session-status',
          seq: currentSeq() + 1,
          id: targetSessionId,
          session: 'continuity',
          timestamp: Date.now(),
          transition: { from: 'IDLE', to: 'RUNNING', event: 'turn' },
        });
        const sessions = cache[sessionsUrl].default as { state: { byId: Record<string, { state: string }> } };
        const readState = (): string => sessions.state.byId[targetSessionId]?.state ?? '';
        let isInFlight = false;
        Reflect.set(window, '__continuityActiveAction', {
          readValue: () => (isInFlight ? `in-flight ${readState()}` : readState()),
          isOptimisticShown: () => isInFlight && readState() === 'RUNNING',
          fire: () => {
            const runAction = cache[actionUrl].runChatStop as (input: { id: string }) => Promise<unknown>;
            isInFlight = true;
            Reflect.set(window, '__continuityActionPromise', Promise.all([runAction({ id: targetSessionId }), runAction({ id: targetSessionId })]).finally(() => { isInFlight = false; }));
          },
        });
      }, { ingestUrl: MODULE_URLS.ingest, seqUrl: MODULE_URLS.seq, sessionsUrl: MODULE_URLS.sessionsCollection, actionUrl: MODULE_URLS.chatStop, targetSessionId: sessionId });
      return {
        cleanup: async () => {
          const stateAfterStop = await page.evaluate(({ sessionsUrl, targetSessionId }) => {
            const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
            const sessions = cache[sessionsUrl].default as { state: { byId: Record<string, { state: string }> } };
            return sessions.state.byId[targetSessionId]?.state;
          }, { sessionsUrl: MODULE_URLS.sessionsCollection, targetSessionId: sessionId });
          await page.evaluate(({ ingestUrl, seqUrl, targetSessionId }) => {
            const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
            const ingestControlMessage = cache[ingestUrl].ingestControlMessage as (msg: Record<string, unknown>) => string;
            const currentSeq = cache[seqUrl].currentSeq as () => number;
            ingestControlMessage({
              type: 'session-status',
              seq: currentSeq() + 1,
              id: targetSessionId,
              session: 'continuity',
              timestamp: Date.now(),
              transition: { from: 'RUNNING', to: 'IDLE', event: 'cleanup' },
            });
          }, { ingestUrl: MODULE_URLS.ingest, seqUrl: MODULE_URLS.seq, targetSessionId: sessionId });
          assert.equal(stateAfterStop, 'RUNNING', 'a Stop writes no state: the record says what the server last reported');
          assert.equal(stopRequestCount, check === 'C2' ? 0 : 1, 'a second Stop while the first is in flight sends nothing');
        },
      };
    },
  },
  {
    name: 'codemap-folder-set',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, sessionId, projectDirectory, faults } = ctx;
      await preloadModules(page, [MODULE_URLS.studioCollection, MODULE_URLS.codemapFolderSet]);
      await seedStudioAreaFixture(page, sessionId, projectDirectory);
      if (check === 'C1' || check === 'C5') {
        faults.stubRequestReply('codemap-folder-set', (_frame, nextSeq) => ({
          reply: { type: 'codemap-folder-set-result', id: sessionId, ok: true, isOpen: false, appliedSeq: nextSeq },
          push: { type: 'director-digest-kept', id: sessionId },
        }));
      }
      await page.evaluate(({ studioUrl, actionUrl, targetSessionId }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const studio = cache[studioUrl].default as { state: { areas: Array<{ isFolded: boolean }> } };
        const readFolded = (): string => String(studio.state.areas[0]?.isFolded ?? false);
        Reflect.set(window, '__continuityActiveAction', {
          readValue: readFolded,
          isOptimisticShown: () => readFolded() === 'true',
          fire: () => {
            const runAction = cache[actionUrl].runCodemapFolderSet as (input: { id: string; boxId: string; isOpen: boolean }) => Promise<unknown>;
            Reflect.set(window, '__continuityActionPromise', runAction({
              id: targetSessionId,
              boxId: 'area-box-1',
              isOpen: false,
            }));
          },
        });
      }, { studioUrl: MODULE_URLS.studioCollection, actionUrl: MODULE_URLS.codemapFolderSet, targetSessionId: sessionId });
      return {
        cleanup: async () => {
          await seedStudioAreaFixture(page, sessionId, projectDirectory);
        },
      };
    },
  },
  {
    name: 'delete-hook',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx) {
      const { page, layout } = ctx;
      await openSettingsSection(page, layout, 'Hooks');
      await preloadModules(page, [MODULE_URLS.saveHook, MODULE_URLS.deleteHook]);
      const hookName = `Continuity delete hook ${Date.now()}`;
      const hookId = await page.evaluate(async ({ saveUrl, deleteUrl, name }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const saveHook = cache[saveUrl].default as (input: { hook: Record<string, unknown> }) => Promise<{ ok: boolean; reply?: { hook?: { id?: string } } }>;
        const saveOutcome = await saveHook({
          hook: { name, event: 'PostToolUse', type: 'command', command: 'echo ok', enabled: true },
        });
        const id = saveOutcome.reply?.hook?.id ?? '';
        const readPresent = (): string => (document.querySelector(`article.hooks-row[aria-label="${name}"]`) !== null ? 'present' : 'deleted');
        Reflect.set(window, '__continuityActiveAction', {
          readValue: readPresent,
          isOptimisticShown: () => readPresent() === 'deleted',
          fire: () => {
            const deleteHook = cache[deleteUrl].default as (input: { id: string; name: string }) => Promise<unknown>;
            Reflect.set(window, '__continuityActionPromise', deleteHook({ id, name }));
          },
        });
        return id;
      }, { saveUrl: MODULE_URLS.saveHook, deleteUrl: MODULE_URLS.deleteHook, name: hookName });
      return {
        cleanup: async () => {
          if (!hookId) return;
          const stillExists = (await readActiveActionValue(page)) === 'present';
          if (!stillExists) return;
          await page.evaluate(async ({ deleteUrl, id, name }) => {
            const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
            const deleteHook = cache[deleteUrl].default as (input: { id: string; name: string }) => Promise<unknown>;
            await deleteHook({ id, name });
          }, { deleteUrl: MODULE_URLS.deleteHook, id: hookId, name: hookName });
        },
      };
    },
  },
  {
    name: 'pack-approve',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, layout, faults } = ctx;
      await openPacksScreen(page, layout);
      await preloadModules(page, [MODULE_URLS.packApprove]);
      await seedPacksFixture(page);
      if (check === 'C1' || check === 'C5') {
        faults.stubRequestReply('pack-approve', (_frame, nextSeq) => ({
          reply: { type: 'pack-approve-result', ok: true, appliedSeq: nextSeq },
          push: buildPacksStatusPayload({ pendingState: 'approved' }),
        }));
      }
      await page.evaluate((actionUrl) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const readState = (): string => {
          const cards = document.querySelectorAll<HTMLElement>('.packs-card[data-pack-state]');
          for (const card of cards) {
            if (card.querySelector('.packs-card-name')?.textContent?.startsWith('continuity-pending-pack')) {
              return card.dataset.packState ?? '';
            }
          }
          return 'missing';
        };
        Reflect.set(window, '__continuityActiveAction', {
          readValue: readState,
          isOptimisticShown: () => readState() === 'approved',
          fire: () => {
            const runAction = cache[actionUrl].default as (input: { fingerprint: string; packName: string }) => Promise<unknown>;
            Reflect.set(window, '__continuityActionPromise', runAction({ fingerprint: 'fp-continuity-pending', packName: 'continuity-pending-pack' }));
          },
        });
      }, MODULE_URLS.packApprove);
      return {
        cleanup: async () => {
          await seedPacksFixture(page);
        },
      };
    },
  },
  {
    name: 'open-issue-session',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, sessionId, projectDirectory, faults } = ctx;
      await preloadModules(page, [MODULE_URLS.openIssueSession]);
      const issueNumber = 128;
      if (check === 'C1' || check === 'C5') {
        faults.stubRequestReply('open-issue-session', (_frame, nextSeq) => ({
          reply: { type: 'add-session-result', ok: true, sessionId, appliedSeq: nextSeq },
          push: { type: 'session-renamed', id: sessionId, oldName: 'continuity', newName: 'continuity' },
        }));
      }
      await page.evaluate(async () => {
        const dialogsUrl = '/dialogs.ts';
        const { createAddSessionDialog } = await import(dialogsUrl);
        createAddSessionDialog();
      });
      await page.locator('#add-session-actions').waitFor({ state: 'visible', timeout: 10_000 });
      await page.evaluate(({ actionUrl, targetPath, targetIssue }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const readLaunch = (): string => {
          const status = document.querySelector<HTMLElement>('#add-session-actions p[role="status"]');
          const pick = document.querySelector<HTMLElement>('#add-session-pick');
          if (!status || !pick) return 'idle';
          return !status.hidden && status.textContent === 'Starting the session' && pick.inert ? 'starting' : 'idle';
        };
        Reflect.set(window, '__continuityActiveAction', {
          readValue: readLaunch,
          isOptimisticShown: () => readLaunch() === 'starting',
          fire: () => {
            const runAction = cache[actionUrl].default as (input: { path: string; issueNumber: number }) => Promise<unknown>;
            Reflect.set(window, '__continuityActionPromise', runAction({ path: targetPath, issueNumber: targetIssue }));
          },
        });
      }, { actionUrl: MODULE_URLS.openIssueSession, targetPath: projectDirectory, targetIssue: issueNumber });
      return {
        cleanup: async () => {
          await page.evaluate(() => {
            document.querySelector<HTMLButtonElement>('#add-session-actions button:not([data-variant="primary"])')?.click();
          });
        },
      };
    },
  },
  {
    name: 'pack-launch',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, sessionId, faults } = ctx;
      await preloadModules(page, [MODULE_URLS.packLaunch]);
      const pack = 'continuity-pack';
      const launcherId = 'continuity-launcher';
      if (check === 'C1' || check === 'C5') {
        faults.stubRequestReply('pack-launch', (_frame, nextSeq) => ({
          reply: { type: 'add-session-result', ok: true, sessionId, appliedSeq: nextSeq },
          push: { type: 'session-renamed', id: sessionId, oldName: 'continuity', newName: 'continuity' },
        }));
      }
      await page.evaluate(async () => {
        const dialogsUrl = '/dialogs.ts';
        const { createAddSessionDialog } = await import(dialogsUrl);
        createAddSessionDialog();
      });
      await page.locator('#add-session-actions').waitFor({ state: 'visible', timeout: 10_000 });
      await page.evaluate(({ actionUrl, targetPack, targetLauncherId }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const readLaunch = (): string => {
          const status = document.querySelector<HTMLElement>('#add-session-actions p[role="status"]');
          const pick = document.querySelector<HTMLElement>('#add-session-pick');
          if (!status || !pick) return 'idle';
          return !status.hidden && status.textContent === 'Starting the session' && pick.inert ? 'starting' : 'idle';
        };
        Reflect.set(window, '__continuityActiveAction', {
          readValue: readLaunch,
          isOptimisticShown: () => readLaunch() === 'starting',
          fire: () => {
            const runAction = cache[actionUrl].default as (input: { pack: string; launcherId: string }) => Promise<unknown>;
            Reflect.set(window, '__continuityActionPromise', runAction({ pack: targetPack, launcherId: targetLauncherId }));
          },
        });
      }, { actionUrl: MODULE_URLS.packLaunch, targetPack: pack, targetLauncherId: launcherId });
      return {
        cleanup: async () => {
          await page.evaluate(() => {
            document.querySelector<HTMLButtonElement>('#add-session-actions button:not([data-variant="primary"])')?.click();
          });
        },
      };
    },
  },
  {
    name: 'pack-folder-remove',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, layout, faults } = ctx;
      await openPacksScreen(page, layout);
      await preloadModules(page, [MODULE_URLS.packFolderRemove]);
      await seedPacksFixture(page);
      if (check === 'C1' || check === 'C5') {
        faults.stubRequestReply('pack-folder-remove', (_frame, nextSeq) => ({
          reply: { type: 'pack-source-result', ok: true, appliedSeq: nextSeq },
          push: buildPacksStatusPayload({ includePending: false }),
        }));
      }
      await page.evaluate((actionUrl) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const readState = (): string => {
          const cards = document.querySelectorAll<HTMLElement>('.packs-card[data-pack-state]');
          for (const card of cards) {
            if (card.querySelector('.packs-card-name')?.textContent?.startsWith('continuity-pending-pack')) {
              return 'present';
            }
          }
          return 'removed';
        };
        Reflect.set(window, '__continuityActiveAction', {
          readValue: readState,
          isOptimisticShown: () => readState() === 'removed',
          fire: () => {
            const runAction = cache[actionUrl].default as (input: { dir: string; packName: string }) => Promise<unknown>;
            Reflect.set(window, '__continuityActionPromise', runAction({ dir: '/tmp/continuity-pending-pack', packName: 'continuity-pending-pack' }));
          },
        });
      }, MODULE_URLS.packFolderRemove);
      return {
        cleanup: async () => {
          await seedPacksFixture(page);
        },
      };
    },
  },
  {
    name: 'pack-source-enable',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, layout, faults } = ctx;
      await openPacksScreen(page, layout);
      await preloadModules(page, [MODULE_URLS.packSourceEnable]);
      await seedPacksFixture(page);
      if (check === 'C1' || check === 'C5') {
        faults.stubRequestReply('pack-source-enable', (_frame, nextSeq) => ({
          reply: { type: 'pack-source-result', ok: true, appliedSeq: nextSeq },
          push: buildPacksStatusPayload({ includeSourcePack: false }),
        }));
      }
      await page.evaluate((actionUrl) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const readState = (): string => {
          const cards = document.querySelectorAll<HTMLElement>('.packs-card[data-pack-state]');
          for (const card of cards) {
            if (card.querySelector('.packs-card-name')?.textContent?.startsWith('continuity-source-pack')) {
              return 'present';
            }
          }
          return 'removed';
        };
        Reflect.set(window, '__continuityActiveAction', {
          readValue: readState,
          isOptimisticShown: () => readState() === 'removed',
          fire: () => {
            const runAction = cache[actionUrl].default as (input: { slug: string; pack: string; isEnabled: boolean }) => Promise<unknown>;
            Reflect.set(window, '__continuityActionPromise', runAction({ slug: 'continuity-source-slug', pack: 'continuity-source-pack', isEnabled: false }));
          },
        });
      }, MODULE_URLS.packSourceEnable);
      return {
        cleanup: async () => {
          await seedPacksFixture(page);
        },
      };
    },
  },
  {
    name: 'pack-source-remove',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, layout, faults } = ctx;
      await openPacksScreen(page, layout);
      await preloadModules(page, [MODULE_URLS.packSourceRemove]);
      await seedPacksFixture(page);
      if (check === 'C1' || check === 'C5') {
        faults.stubRequestReply('pack-source-remove', (_frame, nextSeq) => ({
          reply: { type: 'pack-source-result', ok: true, appliedSeq: nextSeq },
          push: buildPacksStatusPayload({ includeSourcePack: false, includeSource: false }),
        }));
      }
      await page.evaluate((actionUrl) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const readState = (): string => {
          const cards = document.querySelectorAll<HTMLElement>('.packs-card[data-pack-state]');
          for (const card of cards) {
            if (card.querySelector('.packs-card-name')?.textContent?.startsWith('continuity-source-pack')) {
              return 'present';
            }
          }
          return 'removed';
        };
        Reflect.set(window, '__continuityActiveAction', {
          readValue: readState,
          isOptimisticShown: () => readState() === 'removed',
          fire: () => {
            const runAction = cache[actionUrl].default as (input: { slug: string }) => Promise<unknown>;
            Reflect.set(window, '__continuityActionPromise', runAction({ slug: 'continuity-source-slug' }));
          },
        });
      }, MODULE_URLS.packSourceRemove);
      return {
        cleanup: async () => {
          await seedPacksFixture(page);
        },
      };
    },
  },
  {
    name: 'pack-data-set',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, faults } = ctx;
      await mountContinuityPackFrame(page);
      if (check === 'C1' || check === 'C5') {
        faults.stubRequestReply('pack-data-set', (_frame, nextSeq) => ({
          reply: { type: 'pack-data-set-result', ok: true, data: { continuityKey: 'saved' }, appliedSeq: nextSeq },
          push: { type: 'pack-data-changed', pack: CONTINUITY_PACK_NAME, data: { continuityKey: 'saved' } },
        }));
      }
      await page.evaluate(() => {
        const frame = document.getElementById('continuity-pack-frame') as HTMLIFrameElement;
        const panel = { sendToHost: Reflect.get(frame.contentWindow ?? {}, 'sendToHost') as (message: unknown) => void, receivedFromHost: Reflect.get(frame.contentWindow ?? {}, 'receivedFromHost') as Record<string, unknown>[] };
        const readShownStore = (): string => {
          const stores = panel.receivedFromHost.filter((message) => message.kind === 'store');
          const latest = stores[stores.length - 1];
          return latest ? JSON.stringify(latest.data) : '{}';
        };
        Reflect.set(window, '__continuityActiveAction', {
          readValue: readShownStore,
          isOptimisticShown: () => readShownStore() === JSON.stringify({ continuityKey: 'saved' }),
          fire: () => {
            panel.sendToHost({ v: 1, kind: 'store-set', key: 'continuityKey', value: 'saved' });
            Reflect.set(window, '__continuityActionPromise', new Promise<void>((resolve) => { setTimeout(resolve, 2500); }));
          },
        });
      });
      return { cleanup: () => unmountContinuityPackFrame(page) };
    },
  },
  packPanelSessionCase('pack-session-send'),
  packPanelSessionCase('pack-session-start'),
  packSourceRequestCase('pack-source-add'),
  packSourceRequestCase('pack-source-update'),
  {
    name: 'start-repository-clones',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, faults } = ctx;
      const source = await mountContinuityCloneAdder(page);
      if (check === 'C1' || check === 'C5') {
        faults.stubRequestReply('start-repository-clones', (_frame, nextSeq) => ({
          reply: { type: 'repository-clones-result', appliedSeq: nextSeq },
          push: { type: 'repository-clones', jobs: [cloneJobFor(source, 'cloning')] },
        }));
      }
      await registerPastedCloneAction(page, ': Queued', null, source);
      return { cleanup: () => unmountContinuityCloneAdder(page) };
    },
  },
  {
    name: 'cancel-repository-clone',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, faults } = ctx;
      const source = await mountContinuityCloneAdder(page);
      faults.stubRequestReply('start-repository-clones', (_frame, nextSeq) => ({
        reply: { type: 'repository-clones-result', appliedSeq: nextSeq },
        push: { type: 'repository-clones', jobs: [cloneJobFor(source, 'queued')] },
      }));
      await clickPastedClone(page, source);
      await page.locator(`#${CLONE_ADDER_CONTAINER_ID} .repo-roots-adder-url-progress [role="status"]`, { hasText: ': Queued' }).waitFor({ state: 'attached', timeout: 5000 });
      await page.waitForTimeout(START_CLONE_SETTLE_MS);
      if (check === 'C1' || check === 'C5') {
        faults.stubRequestReply('cancel-repository-clone', (_frame, nextSeq) => ({
          reply: { type: 'repository-clones-result', appliedSeq: nextSeq },
          push: { type: 'repository-clones', jobs: [cloneJobFor(source, 'cancelled')] },
        }));
      }
      await registerPastedCloneAction(page, ': Cancelled', 'button[aria-label="Cancel the clone of the pasted URL"]', source);
      return { cleanup: () => unmountContinuityCloneAdder(page) };
    },
  },
  {
    name: 'studio-guide',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx) {
      const { page, faults } = ctx;
      stubStudioGuideReplies(faults);
      await mountContinuityStudioGuide(page);
      await page.evaluate((containerId) => {
        const readValue = (): string => (document.querySelector(`#${containerId} .bs-guide-step`)?.hasAttribute('data-done') ? 'done' : 'open');
        Reflect.set(window, '__continuityActiveAction', {
          readValue,
          isOptimisticShown: () => readValue() === 'done',
          fire: () => {
            const guide = Reflect.get(window, '__continuityStudioGuide') as { markDone: (step: string) => Promise<void> };
            Reflect.set(window, '__continuityActionPromise', guide.markDone('talk'));
          },
        });
      }, STUDIO_CASE_CONTAINER_ID);
      return { cleanup: () => unmountContinuityStudioCase(page) };
    },
  },
  {
    name: 'board-ask-answer',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, faults } = ctx;
      if (check === 'C1' || check === 'C5') {
        faults.stubRequestReply('board-ask-answer', (_frame, nextSeq) => ({
          reply: { type: 'board-ask-answer-result', ok: true, appliedSeq: nextSeq },
          push: { type: 'hooks-updated', count: 0 },
        }));
      }
      await mountContinuityAskCard(page);
      await page.evaluate(({ containerId, studioUrl, answerUrl, boardId, askBoxId }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const studio = cache[studioUrl].default as { state: { askAnswersInFlight: string[] } };
        const askAnswerKey = cache[answerUrl].askAnswerKey as (board: string, box: string) => string;
        const key = askAnswerKey(boardId, askBoxId);
        const readValue = (): string => (studio.state.askAnswersInFlight.includes(key) ? 'sending' : 'idle');
        Reflect.set(window, '__continuityActiveAction', {
          readValue,
          isOptimisticShown: () => readValue() === 'sending',
          fire: () => {
            document.querySelector<HTMLElement>(`#${containerId} .chat-card-option`)?.click();
            Reflect.set(window, '__continuityActionPromise', new Promise<void>((resolve) => {
              const deadline = performance.now() + 12000;
              const poll = (): void => {
                if (readValue() === 'idle' || performance.now() > deadline) { resolve(); return; }
                setTimeout(poll, 20);
              };
              setTimeout(poll, 20);
            }));
          },
        });
      }, { containerId: STUDIO_CASE_CONTAINER_ID, studioUrl: MODULE_URLS.studioCollection, answerUrl: MODULE_URLS.boardAskAnswer, boardId: ASK_CASE_BOARD_ID, askBoxId: ASK_CASE_BOX_ID });
      return { cleanup: () => unmountContinuityStudioCase(page) };
    },
  },
  {
    name: 'session-doc-open',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, sessionId, faults } = ctx;
      await seedContinuitySessionDoc(page, sessionId);
      stubSessionDocRead(faults, sessionId);
      if (check === 'C1' || check === 'C5') {
        faults.stubRequestReply('session-doc-open', (_frame, nextSeq) => ({
          reply: { type: 'session-doc-open-result', id: sessionId, path: DOC_CASE_PATH, ok: true, appliedSeq: nextSeq },
          push: { type: 'hooks-updated', count: 0 },
        }));
      }
      await page.evaluate(({ readerUrl, containerId, targetSessionId, docPath }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        document.getElementById(containerId)?.remove();
        const container = document.createElement('div');
        container.id = containerId;
        const notice = document.createElement('p');
        const editFileButton = cache[readerUrl].editFileButton as (id: string, path: string, noticeElement: HTMLElement) => HTMLElement;
        container.append(editFileButton(targetSessionId, docPath, notice), notice);
        document.body.append(container);
      }, { readerUrl: MODULE_URLS.reviewReader, containerId: DOC_CASE_CONTAINER_ID, targetSessionId: sessionId, docPath: DOC_CASE_PATH });
      await registerDocInFlightAction(page, 'docOpensInFlight', sessionId, 'open');
      return {
        cleanup: async () => {
          await closeContinuityDocEditor(page, faults, sessionId);
          await page.evaluate((containerId) => { document.getElementById(containerId)?.remove(); }, DOC_CASE_CONTAINER_ID);
        },
      };
    },
  },
  {
    name: 'session-doc-save',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, sessionId, faults } = ctx;
      await seedContinuitySessionDoc(page, sessionId);
      stubSessionDocRead(faults, sessionId);
      if (check === 'C1' || check === 'C5') stubSessionDocSave(faults, sessionId);
      await page.evaluate(({ docEditorUrl, targetSessionId }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        (cache[docEditorUrl].openDocEditor as (id: string) => void)(targetSessionId);
      }, { docEditorUrl: MODULE_URLS.docEditor, targetSessionId: sessionId });
      await page.locator('.doc-editor .doc-editor-status-text').waitFor({ state: 'attached', timeout: 10000 });
      await page.locator('.doc-editor [contenteditable="true"]', { hasText: 'Continuity doc' }).waitFor({ state: 'visible', timeout: 10000 });
      await registerDocInFlightAction(page, 'docSavesInFlight', sessionId, 'save');
      return { cleanup: () => closeContinuityDocEditor(page, faults, sessionId) };
    },
  },
  signInRequestCase({ name: 'agent-account-add', login: null, target: 'claude-code', buttonText: 'Start sign-in', typedCode: null }),
  signInRequestCase({ name: 'agent-account-sign-in', login: 'signed-out', target: SIGN_IN_CASE_ACCOUNT_ID, buttonText: 'Start sign-in', typedCode: null }),
  signInRequestCase({ name: 'agent-account-cancel', login: 'connecting', target: SIGN_IN_CASE_ACCOUNT_ID, buttonText: 'Stop sign-in', typedCode: null }),
  signInRequestCase({ name: 'agent-account-code', login: 'connecting-with-code', target: SIGN_IN_CASE_ACCOUNT_ID, buttonText: 'Submit code', typedCode: 'continuity-code' }),
  {
    name: 'start-remote-setup',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, faults } = ctx;
      await preloadModules(page, [MODULE_URLS.dialogs, MODULE_URLS.sessionsCollection, SESSIONS_CORE_URL]);
      faults.stubRequestReply('list-agents', () => ({
        reply: { type: 'agents-listed', agents: [{ id: 'claude-code', label: 'Claude Code', resolvable: true }] },
      }));
      if (check === 'C1' || check === 'C5') {
        faults.stubRequestReply('start-remote-setup', (_frame, nextSeq) => ({
          reply: { type: 'start-remote-setup-result', ok: true, error: null, sessionId: 'continuity-remote', sessionName: 'remote setup', appliedSeq: nextSeq },
          push: { type: 'hooks-updated', count: 0 },
        }));
      }
      await page.evaluate((dialogsUrl) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        (cache[dialogsUrl].openRemoteSetupDialog as () => void)();
      }, MODULE_URLS.dialogs);
      await page.locator('.dialog-overlay button:not([disabled])', { hasText: 'Start setup' }).waitFor({ state: 'visible', timeout: 5000 });
      const pendingKey = await page.evaluate((coreUrl) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        return (cache[coreUrl].sessionPendingRequestKey as (type: string, sessionId: string) => string)('start-remote-setup', 'claude-code');
      }, SESSIONS_CORE_URL);
      await page.evaluate(({ sessionsUrl, key }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const sessions = cache[sessionsUrl].default as { state: { pendingRequests: string[] } };
        const readValue = (): string => (sessions.state.pendingRequests.includes(key) ? 'in-flight' : 'idle');
        Reflect.set(window, '__continuityActiveAction', {
          readValue,
          isOptimisticShown: () => readValue() === 'in-flight',
          fire: () => {
            const target = [...document.querySelectorAll<HTMLButtonElement>('.dialog-overlay button')].find((candidate) => candidate.textContent?.trim() === 'Start setup');
            target?.click();
            Reflect.set(window, '__continuityActionPromise', new Promise<void>((resolve) => {
              const deadline = performance.now() + 20000;
              const poll = (): void => {
                if (readValue() === 'idle' || performance.now() > deadline) { resolve(); return; }
                setTimeout(poll, 20);
              };
              setTimeout(poll, 20);
            }));
          },
        });
      }, { sessionsUrl: MODULE_URLS.sessionsCollection, key: pendingKey });
      return { cleanup: () => closeContinuityDialog(page, faults) };
    },
  },
  secretsActionCase('secret-revoke', SECRETS_CASE_APPROVAL, 'secret-revoke'),
  secretsActionCase('age-file-remove', SECRETS_CASE_AGE_NAME, 'age-file-remove'),
  {
    name: 'remove-session',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx) {
      const { page, layout, projectDirectory } = ctx;
      await openFocusBoard(page, layout);
      await preloadModules(page, [MODULE_URLS.addSession, MODULE_URLS.removeSession]);
      const createdSessionId = await page.evaluate(async ({ addUrl, dir }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const addSession = cache[addUrl].default as (input: { name: string; path: string }) => Promise<{ ok: boolean; reply?: { sessionId?: string } }>;
        const addOutcome = await addSession({ name: `continuity-remove-${Date.now()}`, path: dir });
        return addOutcome.reply?.sessionId ?? '';
      }, { addUrl: MODULE_URLS.addSession, dir: projectDirectory });
      const rowSel = rosterRowSelector(layout, createdSessionId);
      await page.locator(rowSel).first().waitFor({ state: 'attached', timeout: 5000 });
      await page.evaluate(({ removeUrl, selector, id }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const readPresent = (): string => (document.querySelector(selector) !== null ? 'present' : 'removed');
        Reflect.set(window, '__continuityActiveAction', {
          readValue: readPresent,
          isOptimisticShown: () => readPresent() === 'removed',
          fire: () => {
            const removeSession = cache[removeUrl].default as (input: { id: string; label: string }) => Promise<unknown>;
            Reflect.set(window, '__continuityActionPromise', removeSession({ id, label: 'continuity-remove' }));
          },
        });
      }, { removeUrl: MODULE_URLS.removeSession, selector: rowSel, id: createdSessionId });
      return {
        cleanup: async () => {
          if (!createdSessionId) return;
          if ((await readActiveActionValue(page)) !== 'present') return;
          await page.evaluate(async ({ removeUrl, id }) => {
            const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
            const removeSession = cache[removeUrl].default as (input: { id: string; discardWork: boolean }) => Promise<unknown>;
            await removeSession({ id, discardWork: true });
          }, { removeUrl: MODULE_URLS.removeSession, id: createdSessionId });
        },
      };
    },
  },
  {
    name: 'rename-session',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx) {
      const { page, layout, sessionId } = ctx;
      await openFocusBoard(page, layout);
      await preloadModules(page, [MODULE_URLS.renameSession]);
      const rowNameSelector = `${rosterRowSelector(layout, sessionId)} .session-row-name`;
      const originalName = (await page.locator(rowNameSelector).first().textContent())?.trim() ?? '';
      const targetName = `continuity-renamed-${Date.now()}`;
      await page.evaluate(({ renameUrl, selector, id, newName }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const readName = (): string => document.querySelector(selector)?.textContent?.trim() ?? '';
        Reflect.set(window, '__continuityActiveAction', {
          readValue: readName,
          isOptimisticShown: () => readName() === newName,
          fire: () => {
            const renameSession = cache[renameUrl].default as (input: { id: string; newName: string }) => Promise<unknown>;
            Reflect.set(window, '__continuityActionPromise', renameSession({ id, newName }));
          },
        });
      }, { renameUrl: MODULE_URLS.renameSession, selector: rowNameSelector, id: sessionId, newName: targetName });
      return {
        cleanup: async () => {
          if (!originalName) return;
          if ((await readActiveActionValue(page)) === originalName) return;
          await page.evaluate(async ({ renameUrl, id, newName }) => {
            const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
            const renameSession = cache[renameUrl].default as (input: { id: string; newName: string }) => Promise<unknown>;
            await renameSession({ id, newName });
          }, { renameUrl: MODULE_URLS.renameSession, id: sessionId, newName: originalName });
        },
      };
    },
  },
  {
    name: 'restart',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, layout, sessionId, faults } = ctx;
      await openFocusBoard(page, layout);
      await preloadModules(page, [MODULE_URLS.restart]);
      if (check === 'C5') {
        faults.stubRequestReply('restart', (_frame, nextSeq) => ({
          reply: { type: 'session-action-result', id: sessionId, action: 'restart', ok: true, appliedSeq: nextSeq },
          push: {
            type: 'session-status',
            id: sessionId,
            session: 'continuity',
            timestamp: Date.now(),
            transition: { from: 'IDLE', to: 'INITIALIZING', event: 'restart' },
          },
        }));
      }
      const rowSelector = rosterRowSelector(layout, sessionId);
      await page.evaluate(({ restartUrl, selector, id }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const readState = (): string => document.querySelector<HTMLElement>(selector)?.dataset.state ?? '';
        Reflect.set(window, '__continuityActiveAction', {
          readValue: readState,
          isOptimisticShown: () => readState() === 'INITIALIZING',
          fire: () => {
            const restartSession = cache[restartUrl].default as (input: { id: string }) => Promise<unknown>;
            Reflect.set(window, '__continuityActionPromise', restartSession({ id }));
          },
        });
      }, { restartUrl: MODULE_URLS.restart, selector: rowSelector, id: sessionId });
      return {
        cleanup: async () => {},
      };
    },
  },
  {
    name: 'save-hook',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx) {
      const { page, layout } = ctx;
      await openSettingsSection(page, layout, 'Hooks');
      await preloadModules(page, [MODULE_URLS.saveHook, MODULE_URLS.deleteHook]);
      const hookName = `Continuity save hook ${Date.now()}`;
      await page.evaluate(({ saveUrl, name }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const readPresent = (): string => (document.querySelector(`article.hooks-row[aria-label="${name}"]`) !== null ? 'shown' : 'absent');
        Reflect.set(window, '__continuityActiveAction', {
          readValue: readPresent,
          isOptimisticShown: () => readPresent() === 'shown',
          fire: () => {
            const saveHook = cache[saveUrl].default as (input: { hook: Record<string, unknown> }) => Promise<{ ok: boolean; reply?: { hook?: { id?: string } } }>;
            Reflect.set(window, '__continuitySavedHookId', '');
            Reflect.set(window, '__continuityActionPromise', saveHook({
              hook: { name, event: 'PostToolUse', type: 'command', command: 'echo ok', enabled: true },
            }).then((saveOutcome) => {
              Reflect.set(window, '__continuitySavedHookId', saveOutcome.reply?.hook?.id ?? '');
              return saveOutcome;
            }));
          },
        });
      }, { saveUrl: MODULE_URLS.saveHook, name: hookName });
      return {
        cleanup: async () => {
          await page.evaluate(async ({ deleteUrl, name }) => {
            const savedId = Reflect.get(window, '__continuitySavedHookId');
            const id = typeof savedId === 'string' ? savedId : '';
            Reflect.deleteProperty(window, '__continuitySavedHookId');
            if (!id) return;
            const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
            const deleteHook = cache[deleteUrl].default as (input: { id: string; name: string }) => Promise<unknown>;
            await deleteHook({ id, name });
          }, { deleteUrl: MODULE_URLS.deleteHook, name: hookName });
        },
      };
    },
  },
  {
    name: 'studio-main-ensure',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, sessionId, faults } = ctx;
      await preloadModules(page, [MODULE_URLS.studioCollection, MODULE_URLS.studioMainEnsure]);
      const targetMainId = `continuity-main-${Date.now()}`;
      if (check === 'C1' || check === 'C5') {
        faults.stubRequestReply('studio-main-ensure', (_frame, nextSeq) => ({
          reply: { type: 'studio-main-ensure-result', id: sessionId, ok: true, mainId: targetMainId, appliedSeq: nextSeq },
          push: { type: 'director-digest-kept', id: sessionId },
        }));
      }
      await page.evaluate(({ studioUrl, actionUrl, id }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const studio = cache[studioUrl].default as { state: { shownSessionId: string | null; pendingMainId: string | null } };
        const readMain = (): string => `${studio.state.shownSessionId ?? ''}:${studio.state.pendingMainId ?? ''}`;
        Reflect.set(window, '__continuityActiveAction', {
          readValue: readMain,
          isOptimisticShown: () => readMain().includes(id),
          fire: () => {
            const runAction = cache[actionUrl].runStudioMainEnsure as (input: { id: string }) => Promise<unknown>;
            Reflect.set(window, '__continuityActionPromise', runAction({ id }));
          },
        });
      }, { studioUrl: MODULE_URLS.studioCollection, actionUrl: MODULE_URLS.studioMainEnsure, id: targetMainId });
      return {
        cleanup: async () => {},
      };
    },
  },
  {
    name: 'studio-progress-ask',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, sessionId, projectDirectory, faults } = ctx;
      await preloadModules(page, [MODULE_URLS.studioCollection, MODULE_URLS.studioProgressAsk]);
      await seedStudioAreaFixture(page, sessionId, projectDirectory);
      const probeQuestion = `continuity progress ${Date.now()}`;
      if (check === 'C1' || check === 'C5') {
        faults.stubRequestReply('studio-progress-ask', (_frame, nextSeq) => ({
          reply: { type: 'studio-progress-ask-result', id: sessionId, ok: true, isAnswered: false, appliedSeq: nextSeq },
          push: { type: 'director-digest-kept', id: sessionId },
        }));
      }
      await page.evaluate(({ studioUrl, actionUrl, targetSessionId, question }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const studio = cache[studioUrl].default as { state: { pendingProgressQuestions: Array<{ sessionId: string; question: string }> } };
        const readAsking = (): string => (
          studio.state.pendingProgressQuestions.some((entry) => entry.sessionId === targetSessionId && entry.question === question)
            ? 'asking'
            : 'idle'
        );
        Reflect.set(window, '__continuityActiveAction', {
          readValue: readAsking,
          isOptimisticShown: () => readAsking() === 'asking',
          fire: () => {
            const runAction = cache[actionUrl].default as (input: { id: string; text: string }) => Promise<unknown>;
            Reflect.set(window, '__continuityActionPromise', runAction({ id: targetSessionId, text: question }));
          },
        });
      }, { studioUrl: MODULE_URLS.studioCollection, actionUrl: MODULE_URLS.studioProgressAsk, targetSessionId: sessionId, question: probeQuestion });
      return {
        cleanup: async () => {
          await seedStudioAreaFixture(page, sessionId, projectDirectory);
        },
      };
    },
  },
  {
    name: 'switch-session-agent',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, faults, sessionId } = ctx;
      await preloadModules(page, [MODULE_URLS.sessionsCollection, MODULE_URLS.switchSessionAgent]);
      const targetAgent = 'codex';
      if (check === 'C1' || check === 'C5') {
        faults.stubRequestReply('switch-session-agent', (_frame, nextSeq) => ({
          reply: { type: 'switch-session-agent-result', id: sessionId, ok: true, appliedSeq: nextSeq },
          push: { type: 'session-status', id: sessionId, session: 'Orchestrator', timestamp: Date.now() },
        }));
      }
      await page.evaluate(({ sessionsUrl, actionUrl, id, agent }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const sessions = cache[sessionsUrl].default as { state: { byId: Record<string, { agent: string }> } };
        const readAgent = (): string => sessions.state.byId[id]?.agent ?? '';
        Reflect.set(window, '__continuityActiveAction', {
          readValue: readAgent,
          isOptimisticShown: () => readAgent() === agent,
          fire: () => {
            const runAction = cache[actionUrl].default as (input: { id: string; agent: string }) => Promise<unknown>;
            Reflect.set(window, '__continuityActionPromise', runAction({ id, agent }));
          },
        });
      }, { sessionsUrl: MODULE_URLS.sessionsCollection, actionUrl: MODULE_URLS.switchSessionAgent, id: sessionId, agent: targetAgent });
      return {
        cleanup: async () => {},
      };
    },
  },
  {
    name: 'update-apply',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, faults } = ctx;
      await preloadModules(page, [MODULE_URLS.settingsBridge, MODULE_URLS.updateApply]);
      await page.evaluate((bridgeUrl) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const applyError = cache[bridgeUrl].applySettingsUpdateError as (msg: { scope: string; message: string }) => boolean;
        applyError({ scope: 'update', message: '' });
      }, MODULE_URLS.settingsBridge);
      await ingestStoreMessage(page, { ...currentUpdateStatus(), latest: '0.67.0', updateAvailable: true });
      await page.evaluate((bridgeUrl) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const readState = cache[bridgeUrl].settingsUpdateState as () => { request: { requested: boolean } };
        const readRequested = (): string => String(readState().request.requested);
        Reflect.set(window, '__continuityActiveAction', {
          readValue: readRequested,
          isOptimisticShown: () => readRequested() === 'true',
          fire: () => {
            const requestApply = cache[bridgeUrl].requestUpdateApply as () => Promise<void>;
            Reflect.set(window, '__continuityActionPromise', requestApply());
          },
        });
      }, MODULE_URLS.settingsBridge);
      if (check === 'C1' || check === 'C5') {
        faults.stubRequestReply('update-apply', (_frame, nextSeq) => ({
          reply: { type: 'update-action-result', ok: true, appliedSeq: nextSeq },
          push: { type: 'hooks-updated', count: 0 },
        }));
      }
      return {
        cleanup: async () => {
          await page.evaluate((bridgeUrl) => {
            const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
            const applyError = cache[bridgeUrl].applySettingsUpdateError as (msg: { scope: string; message: string }) => boolean;
            applyError({ scope: 'update', message: '' });
          }, MODULE_URLS.settingsBridge);
          await ingestStoreMessage(page, currentUpdateStatus());
        },
      };
    },
  },
  {
    name: 'update-check',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx, check) {
      const { page, faults } = ctx;
      await preloadModules(page, [MODULE_URLS.settingsBridge, MODULE_URLS.updateCheck]);
      await ingestStoreMessage(page, currentUpdateStatus());
      await page.evaluate(({ bridgeUrl, trackCompletion }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const readState = cache[bridgeUrl].settingsUpdateState as () => {
          isCheckInFlight: boolean;
          lastAutoCheckAt: number | null;
          checkSendFailure: string | null;
        };
        const priorTimestamp = readState().lastAutoCheckAt;
        Reflect.set(window, '__continuityActiveAction', {
          readValue: () => {
            const current = readState();
            if (!trackCompletion) return String(current.isCheckInFlight);
            const completed = current.lastAutoCheckAt !== priorTimestamp && current.checkSendFailure === null;
            return String(current.isCheckInFlight || completed);
          },
          isOptimisticShown: () => readState().isCheckInFlight,
          fire: () => {
            const requestCheck = cache[bridgeUrl].requestUpdateCheck as () => Promise<void>;
            Reflect.set(window, '__continuityActionPromise', requestCheck());
          },
        });
      }, { bridgeUrl: MODULE_URLS.settingsBridge, trackCompletion: check !== 'C2' });
      if (check === 'C1' || check === 'C5') {
        faults.stubRequestReply('update-check', (_frame, nextSeq) => ({
          reply: { type: 'update-action-result', ok: true, appliedSeq: nextSeq },
          push: { type: 'hooks-updated', count: 0 },
        }));
      }
      return {
        cleanup: async () => {
          await page.evaluate((bridgeUrl) => {
            const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
            const applyError = cache[bridgeUrl].applySettingsUpdateError as (msg: { scope: string; message: string }) => boolean;
            applyError({ scope: 'update', message: '' });
          }, MODULE_URLS.settingsBridge);
          await ingestStoreMessage(page, currentUpdateStatus());
        },
      };
    },
  },
  {
    name: 'update-settings',
    checks: ['C1', 'C2', 'C5'],
    async prepare(ctx) {
      const { page } = ctx;
      await preloadModules(page, [MODULE_URLS.settingsCollection, MODULE_URLS.updateSettings]);
      const initialTz = await page.evaluate(({ settingsUrl, updateUrl }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const snapshot = cache[settingsUrl].settingsPayloadSnapshot as () => { operatorTimezone?: string };
        const beforeTz = snapshot().operatorTimezone ?? 'UTC';
        const nextTz = beforeTz === 'America/Denver' ? 'Europe/London' : 'America/Denver';
        const readTz = (): string => snapshot().operatorTimezone ?? '';
        Reflect.set(window, '__continuityActiveAction', {
          readValue: readTz,
          isOptimisticShown: () => readTz() === nextTz,
          fire: () => {
            const runAction = cache[updateUrl].default as (input: { settings: Record<string, unknown> }) => Promise<unknown>;
            Reflect.set(window, '__continuityActionPromise', runAction({ settings: { operatorTimezone: nextTz } }));
          },
        });
        return beforeTz;
      }, { settingsUrl: MODULE_URLS.settingsCollection, updateUrl: MODULE_URLS.updateSettings });
      return {
        cleanup: async () => {
          if ((await readActiveActionValue(page)) === initialTz) return;
          await page.evaluate(async ({ updateUrl, tz }) => {
            const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
            const runAction = cache[updateUrl].default as (input: { settings: Record<string, unknown> }) => Promise<unknown>;
            await runAction({ settings: { operatorTimezone: tz } });
          }, { updateUrl: MODULE_URLS.updateSettings, tz: initialTz });
        },
      };
    },
  },
  ...SESSIONS_BATCH_ACTION_CASES,
  ...ACTION_CONTINUITY_STUBS,
];

export const COLLECTION_CONTINUITY_CASES: readonly CollectionContinuityCase[] = [
  {
    name: 'chat-outbox',
    checks: ['C3', 'C4'],
    async prepare(ctx) {
      const { page, layout } = ctx;
      await openFocusBoard(page, layout);
      return {
        listSelector: layout === 'phone' ? '.phone-board-list' : '.focus-rail-list',
        scrollSelector: layout === 'phone' ? '.phone-board-list' : '.focus-rail',
        focusSelector: rosterRowSelector(layout, ctx.sessionId),
        switchAwayAndBack: async () => {
          await openPacksScreen(page, layout);
          await openFocusBoard(page, layout);
        },
        cleanup: async () => {},
      };
    },
  },
  {
    name: 'hooks',
    checks: ['C3', 'C4'],
    async prepare(ctx) {
      const { page, layout } = ctx;
      await openSettingsSection(page, layout, 'Hooks');
      await page.locator('.hooks-panel [data-action="new-hook"]').waitFor({ state: 'visible', timeout: 5000 });
      await page.waitForTimeout(400);
      return {
        listSelector: '.hooks-panel',
        scrollSelector: '.settings-view-main, .settings-view-body',
        focusSelector: '.hooks-panel [data-action="new-hook"]',
        switchAwayAndBack: async () => {
          await openPacksScreen(page, layout);
          await openSettingsSection(page, layout, null);
        },
        verifyAfterReturn: async () => {
          await page.locator('.hooks-panel [data-action="new-hook"]').click();
          const nameInput = page.locator('.hooks-editor input[placeholder="Lint after edits"]');
          await nameInput.waitFor({ state: 'visible', timeout: 5000 });
          const draftName = 'Keep editor draft across view return';
          await nameInput.fill(draftName);
          await openPacksScreen(page, layout);
          await openSettingsSection(page, layout, null);
          const editorState = await page.evaluate((expectedName) => {
            const input = document.querySelector<HTMLInputElement>('.hooks-editor input[placeholder="Lint after edits"]');
            if (!input) return 'open hook editor was lost on view return';
            if (input.value !== expectedName) return `editor draft changed to ${JSON.stringify(input.value)}`;
            if (document.activeElement !== input) return 'editor input lost focus on view return';
            return null;
          }, draftName);
          const cancelButton = page.locator('.hooks-editor [data-action="cancel-hook-edit"]');
          if (await cancelButton.isVisible()) {
            await cancelButton.click();
            const discardButton = page.locator('dialog.dialog [data-action="confirm-dialog"]');
            if (await discardButton.isVisible()) await discardButton.click();
          }
          return editorState;
        },
        cleanup: async () => {},
      };
    },
  },
  {
    name: 'pack-data',
    checks: ['C3', 'C4'],
    async prepare(ctx) {
      const { page, layout } = ctx;
      await openPacksScreen(page, layout);
      await mountContinuityPackFrame(page);
      await preloadModules(page, [MODULE_URLS.ingest, MODULE_URLS.seq]);
      await page.evaluate(async ({ ingestUrl, seqUrl, packName }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        const ingestControlMessage = cache[ingestUrl].ingestControlMessage as (msg: Record<string, unknown>) => string;
        const currentSeq = cache[seqUrl].currentSeq as () => number;
        const frame = document.getElementById('continuity-pack-frame') as HTMLIFrameElement;
        const received = Reflect.get(frame.contentWindow ?? {}, 'receivedFromHost') as Record<string, unknown>[];
        const storePostCount = (): number => received.filter((message) => message.kind === 'store').length;
        const settlePanelMessages = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 100); });
        ingestControlMessage({ type: 'pack-data-changed', pack: packName, data: { continuityKey: 'kept' }, seq: currentSeq() + 1 });
        await settlePanelMessages();
        const afterFirstPush = storePostCount();
        ingestControlMessage({ type: 'pack-data-changed', pack: packName, data: { continuityKey: 'kept' }, seq: currentSeq() + 1 });
        await settlePanelMessages();
        Reflect.set(window, '__continuityPackRepeatedPushPosted', storePostCount() === afterFirstPush + 1);
        Reflect.set(window, '__continuityPackStorePostsBefore', storePostCount());
      }, { ingestUrl: MODULE_URLS.ingest, seqUrl: MODULE_URLS.seq, packName: CONTINUITY_PACK_NAME });
      return {
        listSelector: '.packs-grid, .packs-list',
        scrollSelector: '.packs-body',
        focusSelector: '.packs-body button',
        switchAwayAndBack: async () => {
          await openFocusBoard(page, layout);
          await openPacksScreen(page, layout);
        },
        verifyAfterReturn: () => page.evaluate(() => {
          const frame = document.getElementById('continuity-pack-frame') as HTMLIFrameElement | null;
          if (!frame) return 'the pack panel frame was lost on view return';
          const received = Reflect.get(frame.contentWindow ?? {}, 'receivedFromHost') as Record<string, unknown>[];
          const stores = received.filter((message) => message.kind === 'store');
          const postsBefore = Reflect.get(window, '__continuityPackStorePostsBefore') as number;
          if (stores.length === 0) return 'the pack panel never received the pushed store';
          if (Reflect.get(window, '__continuityPackRepeatedPushPosted') !== true) return 'a repeated pack-data-changed push with the same store posted no store message to the pack panel';
          if (JSON.stringify(stores[stores.length - 1].data) !== JSON.stringify({ continuityKey: 'kept' })) return `the pack panel shows ${JSON.stringify(stores[stores.length - 1].data)} after view return`;
          if (stores.length !== postsBefore) return `view return posted ${stores.length - postsBefore} extra store messages to the pack panel`;
          return null;
        }),
        cleanup: () => unmountContinuityPackFrame(page),
      };
    },
  },
  {
    name: 'repository-clones',
    checks: ['C3', 'C4'],
    async prepare(ctx) {
      const { page, layout, faults } = ctx;
      await openFocusBoard(page, layout);
      const source = await mountContinuityCloneAdder(page);
      faults.stubRequestReply('start-repository-clones', (_frame, nextSeq) => ({
        reply: { type: 'repository-clones-result', appliedSeq: nextSeq },
        push: { type: 'repository-clones', jobs: [cloneJobFor(source, 'cloning')] },
      }));
      await clickPastedClone(page, source);
      const statusSelector = `#${CLONE_ADDER_CONTAINER_ID} .repo-roots-adder-url-progress [role="status"]`;
      await page.locator(statusSelector, { hasText: ': Starting' }).waitFor({ state: 'attached', timeout: 5000 });
      faults.clearStubbedReplies();
      return {
        listSelector: `#${CLONE_ADDER_CONTAINER_ID}`,
        scrollSelector: `#${CLONE_ADDER_CONTAINER_ID}`,
        focusSelector: null,
        allowControlRequestsOnC4: true,
        switchAwayAndBack: async () => {
          await openPacksScreen(page, layout);
          await openFocusBoard(page, layout);
        },
        verifyAfterReturn: () => page.evaluate((selector) => {
          const status = document.querySelector<HTMLElement>(selector)?.textContent ?? '';
          return status.endsWith(': Starting') ? null : `the clone status read ${JSON.stringify(status)} after view return`;
        }, statusSelector),
        cleanup: () => unmountContinuityCloneAdder(page),
      };
    },
  },
  {
    name: 'session-docs',
    checks: ['C3', 'C4'],
    async prepare(ctx) {
      const { page, layout, sessionId } = ctx;
      await openFocusBoard(page, layout);
      await seedContinuitySessionDoc(page, sessionId);
      return {
        listSelector: 'body',
        scrollSelector: 'body',
        focusSelector: null,
        switchAwayAndBack: async () => {
          await openPacksScreen(page, layout);
          await openFocusBoard(page, layout);
        },
        verifyAfterReturn: () => page.evaluate(({ collectionUrl, targetSessionId, docPath }) => {
          const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
          const sessionDocsOf = cache[collectionUrl].sessionDocsOf as (id: string) => readonly { path: string }[];
          return sessionDocsOf(targetSessionId).some((doc) => doc.path === docPath) ? null : 'the session doc was gone after view return';
        }, { collectionUrl: MODULE_URLS.sessionDocsCollection, targetSessionId: sessionId, docPath: DOC_CASE_PATH }),
        cleanup: () => page.evaluate(({ defineCollectionUrl, targetSessionId }) => {
          const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
          (cache[defineCollectionUrl].applyCollectionServerMessage as (name: string, message: Record<string, unknown>) => void)('session-docs', { type: 'session-docs-changed', id: targetSessionId, docs: [] });
        }, { defineCollectionUrl: MODULE_URLS.defineCollection, targetSessionId: sessionId }),
      };
    },
  },
  {
    name: 'agent-accounts',
    checks: ['C3', 'C4'],
    async prepare(ctx) {
      const { page, layout, faults } = ctx;
      await openFocusBoard(page, layout);
      await preloadModules(page, [MODULE_URLS.agentAccountsCollection, MODULE_URLS.defineCollection]);
      faults.stubRequestReply('get-agent-accounts', (_frame, nextSeq) => ({
        reply: { type: 'agent-accounts', accounts: [continuityAccountOf('signed-out')], seq: nextSeq },
      }));
      await page.evaluate(({ defineCollectionUrl, account }) => {
        const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
        (cache[defineCollectionUrl].applyCollectionServerMessage as (name: string, message: Record<string, unknown>) => void)('agent-accounts', { type: 'agent-accounts', accounts: [account] });
      }, { defineCollectionUrl: MODULE_URLS.defineCollection, account: continuityAccountOf('signed-out') });
      return {
        listSelector: 'body',
        scrollSelector: 'body',
        focusSelector: null,
        switchAwayAndBack: async () => {
          await openPacksScreen(page, layout);
          await openFocusBoard(page, layout);
        },
        verifyAfterReturn: () => page.evaluate(({ collectionUrl, accountId }) => {
          const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
          const accounts = (cache[collectionUrl].agentAccountStatuses as () => readonly { accountId: string }[])();
          return accounts.some((account) => account.accountId === accountId) ? null : 'the seeded account was gone after view return';
        }, { collectionUrl: MODULE_URLS.agentAccountsCollection, accountId: SIGN_IN_CASE_ACCOUNT_ID }),
        cleanup: async () => {
          faults.clearStubbedReplies();
          await page.evaluate((defineCollectionUrl) => {
            const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
            (cache[defineCollectionUrl].applyCollectionServerMessage as (name: string, message: Record<string, unknown>) => void)('agent-accounts', { type: 'agent-accounts', accounts: [] });
          }, MODULE_URLS.defineCollection);
        },
      };
    },
  },
  {
    name: 'secret-approvals',
    checks: ['C3', 'C4'],
    async prepare(ctx) {
      const { page, layout } = ctx;
      await openFocusBoard(page, layout);
      await mountContinuitySecretsPage(page);
      return {
        listSelector: `#${SECRETS_CASE_CONTAINER_ID}`,
        scrollSelector: `#${SECRETS_CASE_CONTAINER_ID}`,
        focusSelector: null,
        switchAwayAndBack: async () => {
          await openPacksScreen(page, layout);
          await openFocusBoard(page, layout);
        },
        verifyAfterReturn: () => page.evaluate(({ containerId, title }) => {
          const titles = [...document.querySelectorAll(`#${containerId} article h2`)].map((heading) => heading.textContent);
          return titles.includes(title) ? null : `the approval row was gone after view return (rows: ${titles.join(', ')})`;
        }, { containerId: SECRETS_CASE_CONTAINER_ID, title: SECRETS_CASE_APPROVAL }),
        cleanup: () => unmountContinuitySecretsPage(page),
      };
    },
  },
  {
    name: 'packs',
    checks: ['C3', 'C4'],
    async prepare(ctx) {
      const { page, layout } = ctx;
      await openPacksScreen(page, layout);
      return {
        listSelector: '.packs-grid, .packs-list',
        scrollSelector: '.packs-body',
        focusSelector: '.packs-body button',
        switchAwayAndBack: async () => {
          await openFocusBoard(page, layout);
          await openPacksScreen(page, layout);
        },
        cleanup: async () => {},
      };
    },
  },
  {
    name: 'sessions',
    checks: ['C3', 'C4'],
    async prepare(ctx) {
      const { page, layout, sessionId } = ctx;
      await openFocusBoard(page, layout);
      return {
        listSelector: layout === 'phone' ? '.phone-board-list' : '.focus-rail-list',
        scrollSelector: layout === 'phone' ? '.phone-board-list' : '.focus-rail',
        focusSelector: rosterRowSelector(layout, sessionId),
        switchAwayAndBack: async () => {
          await openPacksScreen(page, layout);
          await openFocusBoard(page, layout);
        },
        cleanup: async () => {},
      };
    },
  },
  {
    name: 'settings',
    checks: ['C3', 'C4'],
    async prepare(ctx) {
      const { page, layout } = ctx;
      await openSettingsSection(page, layout, null);
      if (layout === 'phone') {
        const settingsBack = page.locator('button[data-action="back-to-settings-list"]').first();
        if (await settingsBack.isVisible()) await settingsBack.click();
      }
      return {
        listSelector: '.settings-view-nav',
        scrollSelector: '.settings-view-main, .settings-view-body',
        focusSelector: 'button.settings-view-nav-item',
        switchAwayAndBack: async () => {
          await openPacksScreen(page, layout);
          await openSettingsSection(page, layout, null);
        },
        verifyAfterReturn: () => verifySettingsFieldKeys(page, layout, ctx.faults),
        cleanup: async () => {},
      };
    },
  },
  {
    name: 'studio',
    checks: ['C3', 'C4'],
    async prepare(ctx, check) {
      const { page, layout, sessionId, projectDirectory } = ctx;
      await seedStudioAreaFixture(page, sessionId, projectDirectory);
      if (check === 'C4' && layout !== 'phone') {
        await openStudioScreen(page, layout);
        await page.locator('#view-board-session .bs-pill textarea.chat-composer-input').first().waitFor({ state: 'visible', timeout: 10000 });
        const settleDeadline = Date.now() + 3000;
        while (Date.now() < settleDeadline) {
          ctx.faults.startCountingClientFrames();
          await page.waitForTimeout(250);
          if (ctx.faults.stopCountingClientFrames().length === 0) break;
        }
      }
      return {
        listSelector: '.board-session-view, #view-board-session',
        scrollSelector: '.board-session-view, #view-board-session',
        focusSelector: check === 'C4' && layout !== 'phone'
          ? '#view-board-session .bs-pill textarea.chat-composer-input'
          : '#studio-view button, .board-session-view button',
        switchAwayAndBack: async () => {
          await openPacksScreen(page, layout);
          await openStudioScreen(page, layout);
        },
        cleanup: async () => {},
      };
    },
  },
  ...STORE_READER_CASES,
  ...COLLECTION_CONTINUITY_STUBS,
];
