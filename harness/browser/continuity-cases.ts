import type { Locator, Page } from 'playwright-core';
import type { CLIENT_MESSAGE_CLASS, CollectionName } from '#shared/contracts/control/message-classes.ts';
import type { Layout } from './cases-core.ts';
import { ACTION_CONTINUITY_STUBS, COLLECTION_CONTINUITY_STUBS } from './continuity-stubs.ts';
import type { ControlFaultController } from './continuity.ts';

type MutatingClientMessageType = {
  [Type in keyof typeof CLIENT_MESSAGE_CLASS]: (typeof CLIENT_MESSAGE_CLASS)[Type] extends 'mutating' ? Type : never;
}[keyof typeof CLIENT_MESSAGE_CLASS];

export type ActionCheckId = 'C1' | 'C2' | 'C5';
export type ActionPrepareCheck = Exclude<ActionCheckId, 'C1'>;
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
  prepare: (ctx: ContinuityCaseContext, check: ActionPrepareCheck) => Promise<ActionCaseHandle>;
}

export interface CollectionContinuityCase {
  name: CollectionName;
  checks: readonly CollectionCheckId[];
  stub?: boolean;
  prepare: (ctx: ContinuityCaseContext, check: CollectionCheckId) => Promise<CollectionCaseHandle>;
}

const PHONE_MORE_SELECTOR = 'button.phone-nav-item[aria-expanded]';
const PHONE_BOARD_TAB_SELECTOR = 'button.phone-nav-item[data-screen="board"]';
const PHONE_BACK_SELECTOR = 'button[data-action="back-to-board"]';

const MODULE_URLS = {
  defineCollection: '/state/define-collection.ts',
  ingest: '/state/ingest.ts',
  seq: '/state/seq.ts',
  sessionsCollection: '/state/collections/sessions.ts',
  studioCollection: '/state/collections/studio.ts',
  packDataCollection: '/state/collections/pack-data.ts',
  packBridgeHost: '/packs/pack-bridge-host.ts',
  repoRootsAdder: '/onboarding/RepoRootsAdder.tsx',
  studioGuide: '/board-session/StudioGuide.tsx',
  reviewReader: '/review/review-reader.ts',
  docEditor: '/doc-editor/doc-editor.ts',
  sessionDocsCollection: '/state/collections/session-docs.ts',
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
  agentAccountsCollection: '/state/collections/agent-accounts.ts',
  addSession: '/state/actions/add-session.ts',
  agentAccountDefault: '/state/actions/agent-account-default.ts',
  agentAccountRemove: '/state/actions/agent-account-remove.ts',
  agentAccountRename: '/state/actions/agent-account-rename.ts',
  agentLaneAccount: '/state/actions/agent-lane-account.ts',
  deleteHook: '/state/actions/delete-hook.ts',
  openIssueSession: '/state/actions/open-issue-session.ts',
  packApprove: '/state/actions/pack-approve.ts',
  packFolderRemove: '/state/actions/pack-folder-remove.ts',
  packLaunch: '/state/actions/pack-launch.ts',
  packSourceEnable: '/state/actions/pack-source-enable.ts',
  packSourceRemove: '/state/actions/pack-source-remove.ts',
  removeSession: '/state/actions/remove-session.ts',
  renameSession: '/state/actions/rename-session.ts',
  restart: '/state/actions/restart.ts',
  saveHook: '/state/actions/save-hook.ts',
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
      if (check === 'C5') {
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
      if (check === 'C5') {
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
      if (check === 'C5') {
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

function registerPastedCloneAction(page: Page, requestType: 'start-repository-clones' | 'cancel-repository-clone', optimisticSuffix: string, fireSelector: string | null, source: string): Promise<void> {
  return page.evaluate(({ containerId, suffix, buttonSelector, cloneSource, requestType }) => {
    const container = document.getElementById(containerId);
    const readStatus = (): string => container?.querySelector<HTMLElement>('.repo-roots-adder-url-progress [role="status"]')?.textContent ?? '';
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
        Reflect.set(window, '__continuityActionPromise', (Reflect.get(window, '__continuityRequestSettled') as (requestType: string) => Promise<void>)(requestType));
      },
    });
  }, { containerId: CLONE_ADDER_CONTAINER_ID, suffix: optimisticSuffix, buttonSelector: fireSelector, cloneSource: source, requestType });
}

const STUDIO_CASE_CONTAINER_ID = 'continuity-studio-case';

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

async function unmountContinuityStudioCase(page: Page): Promise<void> {
  await page.evaluate((containerId) => { document.getElementById(containerId)?.remove(); }, STUDIO_CASE_CONTAINER_ID);
}

const DOC_CASE_PATH = 'docs/continuity.md';

async function seedContinuitySessionDoc(page: Page, sessionId: string): Promise<void> {
  await preloadModules(page, [MODULE_URLS.defineCollection, MODULE_URLS.sessionDocsCollection, MODULE_URLS.docEditor, MODULE_URLS.reviewReader]);
  await page.evaluate(({ defineCollectionUrl, targetSessionId, docPath }) => {
    const cache = Reflect.get(window, '__continuityModules') as Record<string, Record<string, unknown>>;
    (cache[defineCollectionUrl].applyCollectionServerMessage as (name: string, message: Record<string, unknown>) => void)('session-docs', { type: 'session-docs-changed', id: targetSessionId, docs: [{ path: docPath, name: 'continuity.md', surfacedAt: 1 }] });
  }, { defineCollectionUrl: MODULE_URLS.defineCollection, targetSessionId: sessionId, docPath: DOC_CASE_PATH });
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

const SECRETS_CASE_CONTAINER_ID = 'continuity-secrets-case';
const SECRETS_CASE_PROJECT = 'continuity-project';
const SECRETS_CASE_APPROVAL = 'CONTINUITY_TOKEN';
const SECRETS_CASE_AGE_NAME = 'CONTINUITY_AGE';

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
      if (check === 'C5') {
        const remaining = name === 'secret-revoke'
          ? { projects: [], ageFileNames: [SECRETS_CASE_AGE_NAME] }
          : { projects: [{ project: SECRETS_CASE_PROJECT, approvals: [{ name: SECRETS_CASE_APPROVAL, isAllowed: true }] }], ageFileNames: [] };
        faults.stubRequestReply(name, (_frame, nextSeq) => ({
          reply: { type: 'session-action-result', ok: true, appliedSeq: nextSeq },
          push: { type: 'secret-approvals', ...remaining },
        }));
      }
      await page.evaluate(({ containerId, title, action, requestType }) => {
        const rowOf = (): HTMLElement | null => [...document.querySelectorAll<HTMLElement>(`#${containerId} .vault-list-row`)].find((row) => row.querySelector('.vault-list-name')?.textContent === title) ?? null;
        const readValue = (): string => (rowOf() ? 'shown' : 'gone');
        Reflect.set(window, '__continuityActiveAction', {
          readValue,
          isOptimisticShown: () => readValue() === 'gone',
          fire: () => {
            rowOf()?.click();
            setTimeout(() => {
              document.querySelector<HTMLButtonElement>(`#${containerId} .vault-detail button[data-action="${action}"]`)?.click();
              setTimeout(() => document.querySelector<HTMLButtonElement>('button[data-action="confirm-dialog"]')?.click(), 0);
            }, 0);
            Reflect.set(window, '__continuityActionPromise', (Reflect.get(window, '__continuityRequestSettled') as (requestType: string) => Promise<void>)(requestType));
          },
        });
      }, { containerId: SECRETS_CASE_CONTAINER_ID, title: rowTitle, action: buttonAction, requestType: name });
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
    show: async ({ page, faults }) => {
      faults.overrideServerFrames('health-snapshot', { stats: CONTINUITY_HEALTH_SNAPSHOT });
      await setHealthFooterShown(page, true);
      await ingestStoreMessage(page, { type: 'health-snapshot', stats: CONTINUITY_HEALTH_SNAPSHOT });
    },
    problem: ({ page }) => page.evaluate(() => {
      const footerText = document.querySelector('.health-footer:not([hidden]) .health-stats')?.textContent ?? '';
      return footerText.includes('1m 0s') ? null : `the health footer showed no snapshot: ${footerText}`;
    }),
    restore: async ({ page, faults }) => {
      faults.clearServerFrameOverrides();
      await setHealthFooterShown(page, false);
    },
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
      await page.locator('.secret-request-field-input').fill(CONTINUITY_SECRET_VALUE);
      await page.evaluate(({ sessionsUrl, refusedText, typedValue }) => {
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
            Reflect.set(window, '__continuityActionPromise', (Reflect.get(window, '__continuityRequestSettled') as (requestType: string) => Promise<void>)('secret-decision'));
          },
        });
      }, { sessionsUrl: MODULE_URLS.sessionsCollection, refusedText: SECRET_DECISION_REFUSED_TEXT, typedValue: CONTINUITY_SECRET_VALUE });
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
          if (check === 'C2' && said.focus !== 'Allow once') throw new Error(`a refused Allow once left focus on ${JSON.stringify(said.focus.slice(0, 40))}`);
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
      await page.evaluate(({ wakesUrl, id, refusedText }) => {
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
            Reflect.set(window, '__continuityActionPromise', (Reflect.get(window, '__continuityRequestSettled') as (requestType: string) => Promise<void>)('cancel-wake'));
          },
        });
      }, { wakesUrl: MODULE_URLS.sessionWakes, id: sessionId, refusedText: CANCEL_WAKE_REFUSED_TEXT });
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
  accountRequestCase('agent-account-default', MODULE_URLS.agentAccountDefault),
  accountRequestCase('agent-account-remove', MODULE_URLS.agentAccountRemove),
  accountRequestCase('agent-account-rename', MODULE_URLS.agentAccountRename),
  accountRequestCase('agent-lane-account', MODULE_URLS.agentLaneAccount),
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
      if (check === 'C5') {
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
      if (check === 'C5') {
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
      if (check === 'C5') {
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
      if (check === 'C5') {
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
      if (check === 'C5') {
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
      if (check === 'C5') {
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
      if (check === 'C5') {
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
            Reflect.set(window, '__continuityActionPromise', (Reflect.get(window, '__continuityRequestSettled') as (requestType: string) => Promise<void>)('pack-data-set'));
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
      if (check === 'C5') {
        faults.stubRequestReply('start-repository-clones', (_frame, nextSeq) => ({
          reply: { type: 'repository-clones-result', appliedSeq: nextSeq },
          push: { type: 'repository-clones', jobs: [cloneJobFor(source, 'cloning')] },
        }));
      }
      await registerPastedCloneAction(page, 'start-repository-clones', ': Queued', null, source);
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
      if (check === 'C5') {
        faults.stubRequestReply('cancel-repository-clone', (_frame, nextSeq) => ({
          reply: { type: 'repository-clones-result', appliedSeq: nextSeq },
          push: { type: 'repository-clones', jobs: [cloneJobFor(source, 'cancelled')] },
        }));
      }
      await registerPastedCloneAction(page, 'cancel-repository-clone', ': Cancelled', 'button[aria-label="Cancel the clone of the pasted URL"]', source);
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
      faults.overrideServerFrames('agent-accounts', { accounts: [continuityAccountOf('signed-out')] });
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
          const titles = [...document.querySelectorAll(`#${containerId} .vault-list-name`)].map((name) => name.textContent);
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
