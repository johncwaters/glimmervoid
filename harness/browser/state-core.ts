import type { Page } from 'playwright-core';
import type { ServerMessage } from '../../shared/contracts/control-messages.ts';
import type { clearHeaderError } from '../../public/action-status.ts';
import type {
  ActionOptions,
  ActionResult,
  ControlRequester,
  MutatingClientMessageType,
  OptimisticApplier,
  defineAction,
} from '../../public/state/define-action.ts';
import type {
  CollectionHandle,
  CollectionHelpers,
  CollectionKey,
  CollectionOptions,
  defineCollection,
  unregisterCollection,
  watchCollection,
} from '../../public/state/define-collection.ts';
import type { watchChatOutbox } from '../../public/state/collections/chat-outbox.ts';
import type { watchPacksCollection } from '../../public/state/collections/packs.ts';
import type sessionsCollection from '../../public/state/collections/sessions.ts';
import type { ingestControlMessage } from '../../public/state/ingest.ts';
import type {
  PersistedOptions,
  PersistedValue,
  cleanupSessionPersistedKeys,
  definePersisted,
} from '../../public/state/persist.ts';
import type { currentSeq, whenSeqReached } from '../../public/state/seq.ts';
import type { mountIsland } from '../../public/ui/island.ts';
import type { Notice } from '../../public/ui/Notice.tsx';

const SEQ_MODULE_URL = '/state/seq.ts';
const PERSIST_MODULE_URL = '/state/persist.ts';
const COLLECTION_MODULE_URL = '/state/define-collection.ts';
const CHAT_OUTBOX_MODULE_URL = '/state/collections/chat-outbox.ts';
const PACKS_MODULE_URL = '/state/collections/packs.ts';
const SESSIONS_MODULE_URL = '/state/collections/sessions.ts';
const INGEST_MODULE_URL = '/state/ingest.ts';
const ACTION_MODULE_URL = '/state/define-action.ts';
const ACTION_STATUS_MODULE_URL = '/action-status.ts';
const ISLAND_MODULE_URL = '/ui/island.ts';
const NOTICE_MODULE_URL = '/ui/Notice.tsx';

export interface StateCoreCheckResult {
  ok: boolean;
  detail: string;
}

interface SeqModule {
  currentSeq: typeof currentSeq;
  whenSeqReached: typeof whenSeqReached;
}

interface PersistModule {
  definePersisted: typeof definePersisted;
  cleanupSessionPersistedKeys: typeof cleanupSessionPersistedKeys;
}

interface CollectionModule {
  defineCollection: typeof defineCollection;
  unregisterCollection: typeof unregisterCollection;
  watchCollection: typeof watchCollection;
}

interface ChatOutboxModule {
  watchChatOutbox: typeof watchChatOutbox;
}

interface PacksModule {
  watchPacksCollection: typeof watchPacksCollection;
}

interface SessionsModule {
  default: typeof sessionsCollection;
}

interface IslandModule {
  mountIsland: typeof mountIsland;
}

interface NoticeModule {
  Notice: typeof Notice;
}

interface IngestModule {
  ingestControlMessage: typeof ingestControlMessage;
}

interface ActionModule {
  defineAction: typeof defineAction;
}

interface ActionStatusModule {
  clearHeaderError: typeof clearHeaderError;
}

type StateCoreTypeCheck = [
  ActionOptions,
  ActionResult,
  ControlRequester,
  MutatingClientMessageType,
  OptimisticApplier,
  CollectionHandle<object>,
  CollectionHelpers,
  CollectionKey,
  CollectionOptions<object>,
  PersistedOptions<unknown>,
  PersistedValue<unknown>,
];

const _ensureTypesReferenced: StateCoreTypeCheck | null = null;
void _ensureTypesReferenced;

export async function verifyStateCore(page: Page): Promise<StateCoreCheckResult> {
  return page.evaluate(
    async ({
      seqUrl,
      persistUrl,
      collectionUrl,
      chatOutboxUrl,
      packsUrl,
      sessionsUrl,
      ingestUrl,
      actionUrl,
      actionStatusUrl,
      islandUrl,
      noticeUrl,
    }: {
      seqUrl: string;
      persistUrl: string;
      collectionUrl: string;
      chatOutboxUrl: string;
      packsUrl: string;
      sessionsUrl: string;
      ingestUrl: string;
      actionUrl: string;
      actionStatusUrl: string;
      islandUrl: string;
      noticeUrl: string;
    }) => {
      const seqMod = (await import(seqUrl)) as Partial<SeqModule>;
      const persistMod = (await import(persistUrl)) as Partial<PersistModule>;
      const collectionMod = (await import(collectionUrl)) as Partial<CollectionModule>;
      const chatOutboxMod = (await import(chatOutboxUrl)) as Partial<ChatOutboxModule>;
      const packsMod = (await import(packsUrl)) as Partial<PacksModule>;
      const sessionsMod = (await import(sessionsUrl)) as Partial<SessionsModule>;
      const ingestMod = (await import(ingestUrl)) as Partial<IngestModule>;
      const actionMod = (await import(actionUrl)) as Partial<ActionModule>;
      const actionStatusMod = (await import(actionStatusUrl)) as Partial<ActionStatusModule>;
      const islandMod = (await import(islandUrl)) as Partial<IslandModule>;
      const noticeMod = (await import(noticeUrl)) as Partial<NoticeModule>;

      if (
        typeof seqMod.currentSeq !== 'function'
        || typeof seqMod.whenSeqReached !== 'function'
        || typeof persistMod.definePersisted !== 'function'
        || typeof persistMod.cleanupSessionPersistedKeys !== 'function'
        || typeof collectionMod.defineCollection !== 'function'
        || typeof collectionMod.unregisterCollection !== 'function'
        || typeof collectionMod.watchCollection !== 'function'
        || typeof chatOutboxMod.watchChatOutbox !== 'function'
        || typeof packsMod.watchPacksCollection !== 'function'
        || !sessionsMod.default
        || typeof ingestMod.ingestControlMessage !== 'function'
        || typeof actionMod.defineAction !== 'function'
        || typeof actionStatusMod.clearHeaderError !== 'function'
        || typeof islandMod.mountIsland !== 'function'
        || typeof noticeMod.Notice !== 'function'
      ) {
        return { ok: false, detail: 'one or more public/state/ exports are missing' };
      }

      const watchCollectionFn = collectionMod.watchCollection;
      const watchChatOutboxFn = chatOutboxMod.watchChatOutbox;
      const watchPacksCollectionFn = packsMod.watchPacksCollection;
      const mountIslandFn = islandMod.mountIsland;
      const NoticeComponent = noticeMod.Notice;

      const flushMicrotasks = async (): Promise<void> => {
        await Promise.resolve();
        await Promise.resolve();
      };

      const noticeSource = 'StateCoreProbe';
      const persistKey = 'glimmervoid-state-core-probe-value';
      const sessionPrefix = 'glimmervoid-state-core-probe-session:';
      const watcherCleanups: Array<() => void> = [];
      const probeHosts: HTMLElement[] = [];
      const originalConsoleWarn = console.warn;
      const solidDiagnosticWarnings: string[] = [];
      console.warn = (...args: unknown[]) => {
        const text = args.map((arg) => (typeof arg === 'string' ? arg : String(arg))).join(' ');
        if (text.includes('[STRICT_READ_UNTRACKED]') || text.includes('[FLUSH_IN_EFFECT_CALLBACK]')) {
          solidDiagnosticWarnings.push(text);
        }
        originalConsoleWarn.apply(console, args);
      };

      try {
        const baseSeq = seqMod.currentSeq();
        const collection = collectionMod.defineCollection<{ items: Array<{ id: string; count: number }> }>({
          name: 'wargames',
          key: 'id',
          initial: { items: [{ id: 'h1', count: 1 }] },
          apply(_draft, message, { replace }) {
            if (message.type !== 'wargames-status') return;
            replace({ items: [{ id: 'h1', count: message.matches.length }] });
          },
        });

        const readCount = (): number | undefined => collection.state.items[0]?.count;

        const observedCounts: number[] = [];
        let effectCallbackError: unknown = null;
        let hasSubscribedInEffectCallback = false;
        let mountedIslandInWatcher = false;
        const effectProbeHost = document.createElement('div');
        effectProbeHost.hidden = true;
        document.body.append(effectProbeHost);
        probeHosts.push(effectProbeHost);
        const disposeEffectProbe = mountIslandFn(effectProbeHost, () => NoticeComponent({
          id: 'telemetry-notice',
          shown: true,
          text: 'state-core watcher probe',
          dismissLabel: 'Dismiss',
          onDismiss() {},
          onShown() {
            try {
              watcherCleanups.push(
                watchCollectionFn(
                  collection,
                  (state) => state.items[0]?.count,
                  (nextCount) => {
                    const liveCount = readCount();
                    if (typeof liveCount === 'number' && liveCount === nextCount) observedCounts.push(nextCount);
                    if (mountedIslandInWatcher) return;
                    mountedIslandInWatcher = true;
                    const nestedHost = document.createElement('div');
                    nestedHost.hidden = true;
                    document.body.append(nestedHost);
                    probeHosts.push(nestedHost);
                    watcherCleanups.push(
                      mountIslandFn(nestedHost, () => NoticeComponent({
                        id: 'telemetry-notice',
                        shown: false,
                        text: 'nested watcher island',
                        dismissLabel: 'Dismiss',
                        onDismiss() {},
                      })),
                    );
                  },
                ),
                watchChatOutboxFn('state-core-probe-session', () => {}),
                watchPacksCollectionFn(() => {}),
              );
              hasSubscribedInEffectCallback = true;
            } catch (caught) {
              effectCallbackError = caught;
            }
          },
        }));
        watcherCleanups.push(disposeEffectProbe);

        await flushMicrotasks();
        if (effectCallbackError) {
          throw effectCallbackError;
        }
        if (!hasSubscribedInEffectCallback) {
          return { ok: false, detail: 'effect callback probe did not run onShown' };
        }
        if (readCount() !== 1) {
          return { ok: false, detail: `unexpected initial collection count: ${String(readCount())}` };
        }

        const makeProbeMatches = (count: number) => Array.from({ length: count }, (_, index) => ({
          id: `probe-${index}`,
        })) as never;

        const firstPushSeq = baseSeq + 10;
        const firstPush: ServerMessage = {
          type: 'wargames-status',
          seq: firstPushSeq,
          matches: makeProbeMatches(5),
        };
        const collectionRoute = ingestMod.ingestControlMessage(firstPush);

        await flushMicrotasks();
        if (collectionRoute !== 'collection') {
          return { ok: false, detail: `expected registered collection route "collection", got ${collectionRoute}` };
        }
        if (seqMod.currentSeq() !== firstPushSeq) {
          return { ok: false, detail: `expected currentSeq ${firstPushSeq}, got ${seqMod.currentSeq()}` };
        }
        if (readCount() !== 5) {
          return { ok: false, detail: `collection did not reconcile server push: ${String(readCount())}` };
        }

        const unregisteredPush: ServerMessage = {
          type: 'whiteboard-removed',
          seq: firstPushSeq + 1,
          boardId: 'wb-probe-nonexistent',
        };
        const legacyRoute = ingestMod.ingestControlMessage(unregisteredPush);
        if (legacyRoute !== 'legacy') {
          return { ok: false, detail: `expected unregistered collection route "legacy", got ${legacyRoute}` };
        }

        let resolveSuccessReply: (reply: ServerMessage) => void = () => {};
        const appliedSeq = firstPushSeq + 20;
        const runSave = actionMod.defineAction<{ count: number }>({
          type: 'save-hook',
          noticeSource,
          rollbackNotice: 'Save hook rolled back',
          optimistic(input, apply) {
            apply(collection, (draft) => {
              draft.items[0].count = input.count;
            });
          },
          request: () => new Promise<ServerMessage>((resolve) => {
            resolveSuccessReply = resolve;
          }),
        });

        let actionSettled = false;
        const actionPromise = runSave({ count: 42 }).then((actionOutcome) => {
          actionSettled = true;
          return actionOutcome;
        });

        await flushMicrotasks();
        if (readCount() !== 42) {
          return { ok: false, detail: `optimistic overlay did not appear immediately: ${String(readCount())}` };
        }

        resolveSuccessReply({
          type: 'save-hook-result',
          requestId: 'state-core-1',
          ok: true,
          appliedSeq,
        } as ServerMessage);

        await flushMicrotasks();
        if (actionSettled) {
          return { ok: false, detail: 'action settled before appliedSeq was reached' };
        }
        if (readCount() !== 42) {
          return { ok: false, detail: `optimistic overlay dropped before appliedSeq: ${String(readCount())}` };
        }

        const earlierConcurrentPush: ServerMessage = {
          type: 'wargames-status',
          seq: appliedSeq - 5,
          matches: makeProbeMatches(7),
        };
        ingestMod.ingestControlMessage(earlierConcurrentPush);
        await flushMicrotasks();
        if (actionSettled) {
          return { ok: false, detail: 'action settled on earlier concurrent push below appliedSeq' };
        }
        if (readCount() !== 42) {
          return { ok: false, detail: `earlier concurrent push wiped optimistic overlay: ${String(readCount())}` };
        }

        const confirmedPush: ServerMessage = {
          type: 'wargames-status',
          seq: appliedSeq,
          matches: makeProbeMatches(99),
        };
        ingestMod.ingestControlMessage(confirmedPush);

        const successResult = await actionPromise;
        await flushMicrotasks();
        if (!successResult.ok) {
          return { ok: false, detail: `expected action success, got error: ${successResult.error.message}` };
        }
        if (readCount() !== 99) {
          return { ok: false, detail: `collection did not settle to server truth: ${String(readCount())}` };
        }
        if (!mountedIslandInWatcher) {
          return { ok: false, detail: 'watchCollection listener did not mount a Solid island outside effect callback' };
        }
        if (observedCounts.join(',') !== '5,42,99') {
          return { ok: false, detail: `unexpected watchCollection transitions: ${observedCounts.join(',')}` };
        }

        const runTimeout = actionMod.defineAction<{ count: number }>({
          type: 'save-hook',
          noticeSource,
          timeoutMs: 80,
          rollbackNotice: (error) => `Timed out: ${error instanceof Error ? error.message : String(error)}`,
          optimistic(input, apply) {
            apply(collection, (draft) => {
              draft.items[0].count = input.count;
            });
          },
          request: async () => ({
            type: 'save-hook-result',
            requestId: 'state-core-timeout',
            ok: true,
            appliedSeq: appliedSeq + 500,
          }),
        });
        const timeoutResult = await runTimeout({ count: 555 });
        await flushMicrotasks();
        if (timeoutResult.ok) {
          return { ok: false, detail: 'expected timeout when appliedSeq never arrived' };
        }
        if (readCount() !== 99) {
          return { ok: false, detail: `timed-out action did not roll back overlay: ${String(readCount())}` };
        }
        if (!timeoutResult.error.message.includes('did not answer within')) {
          return { ok: false, detail: `expected formatted timeout message, got: ${timeoutResult.error.message}` };
        }

        let resolveFailReply: (reply: ServerMessage) => void = () => {};
        const runFail = actionMod.defineAction<{ count: number }>({
          type: 'save-hook',
          noticeSource,
          rollbackNotice: (error) => `Failed: ${error instanceof Error ? error.message : String(error)}`,
          optimistic(input, apply) {
            apply(collection, (draft) => {
              draft.items[0].count = input.count;
            });
          },
          request: () => new Promise<ServerMessage>((resolve) => {
            resolveFailReply = resolve;
          }),
        });

        const failPromise = runFail({ count: 777 });
        await flushMicrotasks();
        if (readCount() !== 777) {
          return { ok: false, detail: `optimistic overlay for fail path did not appear: ${String(readCount())}` };
        }

        const failReply: ServerMessage = {
          type: 'save-hook-result',
          requestId: 'state-core-2',
          ok: false,
          error: 'hook rejected',
          appliedSeq: appliedSeq + 1,
        };
        resolveFailReply(failReply);

        const failResult = await failPromise;
        await flushMicrotasks();
        if (failResult.ok) {
          return { ok: false, detail: 'expected failed action result, got ok=true' };
        }
        if (readCount() !== 99) {
          return { ok: false, detail: `failed action did not roll back overlay: ${String(readCount())}` };
        }

        const noticeElement = document.getElementById('header-error-notice');
        if (!noticeElement || noticeElement.hidden) {
          return { ok: false, detail: 'rollback notice #header-error-notice is not visible after action failure' };
        }
        const noticeText = noticeElement.textContent ?? '';
        if (!noticeText.includes('hook rejected')) {
          return { ok: false, detail: `unexpected rollback notice text: ${JSON.stringify(noticeText)}` };
        }

        const stringSchema = {
          safeParse: (value: unknown) => (
            typeof value === 'string'
              ? { success: true as const, data: value }
              : { success: false as const }
          ),
          parse: (value: unknown) => {
            if (typeof value !== 'string') throw new Error('not a string');
            return value;
          },
        };
        const persisted = persistMod.definePersisted<string>({
          key: persistKey,
          schema: stringSchema,
          fallback: 'fallback-val',
        });
        if (persisted.read() !== 'fallback-val') {
          return { ok: false, detail: `expected fallback-val, got ${JSON.stringify(persisted.read())}` };
        }
        persisted.write('persisted-val');
        await flushMicrotasks();
        if (persisted.read() !== 'persisted-val') {
          return { ok: false, detail: `expected persisted-val after write, got ${JSON.stringify(persisted.read())}` };
        }
        persisted.clear();
        await flushMicrotasks();
        if (persisted.read() !== 'fallback-val') {
          return { ok: false, detail: `expected fallback-val after clear, got ${JSON.stringify(persisted.read())}` };
        }

        const liveSessionKey = persistMod.definePersisted<string>({
          key: `${sessionPrefix}live-1`,
          schema: stringSchema,
          fallback: '',
        });
        const deadSessionKey = persistMod.definePersisted<string>({
          key: `${sessionPrefix}dead-1`,
          schema: stringSchema,
          fallback: '',
        });
        liveSessionKey.write('keep');
        deadSessionKey.write('drop');
        persistMod.cleanupSessionPersistedKeys(sessionPrefix, new Set(['live-1']));
        if (window.localStorage.getItem(`${sessionPrefix}live-1`) === null) {
          return { ok: false, detail: 'cleanupSessionPersistedKeys removed live session key' };
        }
        if (window.localStorage.getItem(`${sessionPrefix}dead-1`) !== null) {
          return { ok: false, detail: 'cleanupSessionPersistedKeys left dead session key behind' };
        }

        const liveSessionId = sessionsMod.default.state.order[0];
        if (!liveSessionId) {
          return { ok: false, detail: 'sessionsCollection has no live session to exercise session-frames watcher' };
        }
        const originalSessionName = sessionsMod.default.state.byId[liveSessionId]?.name;
        if (!originalSessionName) {
          return { ok: false, detail: `sessionsCollection missing record for ${liveSessionId}` };
        }
        ingestMod.ingestControlMessage({
          type: 'session-renamed',
          id: liveSessionId,
          oldName: originalSessionName,
          newName: `${originalSessionName}-probe`,
        } as ServerMessage);
        ingestMod.ingestControlMessage({
          type: 'session-renamed',
          id: liveSessionId,
          oldName: `${originalSessionName}-probe`,
          newName: originalSessionName,
        } as ServerMessage);
        await flushMicrotasks();

        if (solidDiagnosticWarnings.length > 0) {
          return { ok: false, detail: `unexpected Solid 2 diagnostic warnings: ${solidDiagnosticWarnings[0]}` };
        }

        return {
          ok: true,
          detail: 'ingest, defineCollection, defineAction (optimistic, appliedSeq hold, rollback notice), seq, and persist verified',
        };
      } catch (caughtError) {
        const message = caughtError instanceof Error
          ? `${caughtError.name}: ${caughtError.message}\n${caughtError.stack ?? ''}`
          : String(caughtError);
        return { ok: false, detail: `uncaught error: ${message}` };
      } finally {
        console.warn = originalConsoleWarn;
        for (let index = watcherCleanups.length - 1; index >= 0; index -= 1) {
          watcherCleanups[index]();
        }
        for (const host of probeHosts) {
          host.remove();
        }
        collectionMod.unregisterCollection('wargames');
        actionStatusMod.clearHeaderError(noticeSource);
        window.localStorage.removeItem(persistKey);
        window.localStorage.removeItem(`${sessionPrefix}live-1`);
        window.localStorage.removeItem(`${sessionPrefix}dead-1`);
      }
    },
    {
      seqUrl: SEQ_MODULE_URL,
      persistUrl: PERSIST_MODULE_URL,
      collectionUrl: COLLECTION_MODULE_URL,
      chatOutboxUrl: CHAT_OUTBOX_MODULE_URL,
      packsUrl: PACKS_MODULE_URL,
      sessionsUrl: SESSIONS_MODULE_URL,
      ingestUrl: INGEST_MODULE_URL,
      actionUrl: ACTION_MODULE_URL,
      actionStatusUrl: ACTION_STATUS_MODULE_URL,
      islandUrl: ISLAND_MODULE_URL,
      noticeUrl: NOTICE_MODULE_URL,
    },
  );
}

type SeqEdgesModule = typeof import('../../public/state/seq.ts');
type PersistEdgesModule = typeof import('../../public/state/persist.ts');
type HooksEdgesModule = typeof import('../../public/state/collections/hooks.ts');
type SettingsEdgesModule = typeof import('../../public/state/collections/settings.ts');
type SettingsCoreEdgesModule = typeof import('../../public/state/settings-core.ts');
type ActionEdgesModule = typeof import('../../public/state/define-action.ts');
type ChatStopEdgesModule = typeof import('../../public/state/actions/chat-stop.ts');
type ActionStatusEdgesModule = typeof import('../../public/action-status.ts');

export async function verifyStateCoreEdges(page: Page): Promise<StateCoreCheckResult> {
  return page.evaluate(async (moduleUrls: Record<string, string>) => {
    const seqMod = (await import(moduleUrls.seq)) as SeqEdgesModule;
    const persistMod = (await import(moduleUrls.persist)) as PersistEdgesModule;
    const hooksMod = (await import(moduleUrls.hooks)) as HooksEdgesModule;
    const settingsMod = (await import(moduleUrls.settings)) as SettingsEdgesModule;
    const settingsCoreMod = (await import(moduleUrls.settingsCore)) as SettingsCoreEdgesModule;
    const actionMod = (await import(moduleUrls.action)) as ActionEdgesModule;
    const actionStatusMod = (await import(moduleUrls.actionStatus)) as ActionStatusEdgesModule;
    const chatStopMod = (await import(moduleUrls.chatStop)) as ChatStopEdgesModule;
    const failures: string[] = [];
    const flushMicrotasks = () => new Promise<void>((resolve) => { setTimeout(resolve, 0); });
    const settlesWithin = (promise: Promise<unknown>, timeoutMs: number) => Promise.race([
      promise.then(() => true, () => true),
      new Promise<boolean>((resolve) => { setTimeout(() => resolve(false), timeoutMs); }),
    ]);

    const farSeqWait = seqMod.whenSeqReached(seqMod.currentSeq() + 100000);
    seqMod.resetSeq(seqMod.currentSeq());
    if (!(await settlesWithin(farSeqWait, 1000))) failures.push('seq: a snapshot reset did not settle a waiter for a seq never reached');

    const persistKey = 'glimmervoid-state-edges-probe';
    const sessionPrefix = 'glimmervoid-state-edges-session:';
    const draftSchema = {
      safeParse: (value: unknown) => {
        const isDraft = typeof value === 'object' && value !== null
          && typeof (value as { text?: unknown }).text === 'string'
          && typeof (value as { count?: unknown }).count === 'number'
          && (value as { count: number }).count >= 0;
        return isDraft ? { success: true as const, data: value as { text: string; count: number } } : { success: false as const };
      },
      parse: (value: unknown) => {
        const parsed = draftSchema.safeParse(value);
        if (!parsed.success) throw new Error('not a draft');
        return parsed.data;
      },
    };
    const originalSetItem = Storage.prototype.setItem;
    try {
      window.localStorage.setItem(persistKey, '{not-json');
      const corruptDraft = persistMod.definePersisted<{ text: string; count: number }>({ key: persistKey, schema: draftSchema, fallback: { text: '', count: 0 } });
      if (JSON.stringify(corruptDraft.read()) !== '{"text":"","count":0}') failures.push(`persist: corrupt JSON did not fall back: ${JSON.stringify(corruptDraft.read())}`);
      window.localStorage.setItem(persistKey, JSON.stringify({ text: 'ok', count: -5 }));
      const invalidDraft = persistMod.definePersisted<{ text: string; count: number }>({ key: persistKey, schema: draftSchema, fallback: { text: '', count: 0 } });
      const invalidRead = invalidDraft.read();
      if (JSON.stringify(invalidRead) !== '{"text":"","count":0}') failures.push(`persist: a value the schema refuses did not fall back: ${JSON.stringify(invalidRead)}`);
      invalidRead.count = 99;
      if (invalidDraft.clear().count !== 0) failures.push('persist: changing a returned fallback changed the next fallback');
      let didRefuseInvalidWrite = false;
      try {
        invalidDraft.write({ text: 'bad', count: -1 });
      } catch {
        didRefuseInvalidWrite = true;
      }
      if (!didRefuseInvalidWrite) failures.push('persist: a write the schema refuses was accepted');
      Storage.prototype.setItem = () => { throw new Error('QuotaExceededError'); };
      const quotaWrite = invalidDraft.write({ text: 'survives', count: 1 });
      Storage.prototype.setItem = originalSetItem;
      await flushMicrotasks();
      if (quotaWrite.text !== 'survives' || invalidDraft.read().text !== 'survives') failures.push('persist: a full storage lost the written value in the page');

      window.localStorage.setItem(`${sessionPrefix}live-2:cursor`, '12');
      window.localStorage.setItem(`${sessionPrefix}dead-2:cursor`, '4');
      window.localStorage.setItem('glimmervoid-state-edges-other:dead-2', '"untouched"');
      persistMod.cleanupSessionPersistedKeys(sessionPrefix, new Set(['live-2']));
      if (window.localStorage.getItem(`${sessionPrefix}live-2:cursor`) === null) failures.push('persist: cleanup removed a live session suffixed key');
      if (window.localStorage.getItem(`${sessionPrefix}dead-2:cursor`) !== null) failures.push('persist: cleanup left a dead session suffixed key');
      if (window.localStorage.getItem('glimmervoid-state-edges-other:dead-2') === null) failures.push('persist: cleanup removed a key under another prefix');
    } finally {
      Storage.prototype.setItem = originalSetItem;
      window.localStorage.removeItem(persistKey);
      window.localStorage.removeItem(`${sessionPrefix}live-2:cursor`);
      window.localStorage.removeItem(`${sessionPrefix}dead-2:cursor`);
      window.localStorage.removeItem('glimmervoid-state-edges-other:dead-2');
    }

    const probeHookId = 'state-edges-probe-hook';
    const hasProbeHook = () => (hooksMod.hooksSnapshot().report?.hooks ?? []).some((hook) => (hook as { id?: unknown }).id === probeHookId);
    const probeReport = (requestId?: string) => ({
      type: 'hooks-report' as const,
      ...(requestId ? { requestId } : {}),
      hooks: [{ id: probeHookId, name: 'Probe', event: 'Stop', type: 'command', command: 'true', enabled: true }],
    });
    hooksMod.requestHooksReport({ force: true });
    hooksMod.applyHooksReport(probeReport('state-edges-stale-request') as never);
    await flushMicrotasks();
    if (hasProbeHook()) failures.push('hooks: a report for an older request replaced the list');
    hooksMod.applyHooksReport(probeReport() as never);
    await flushMicrotasks();
    if (!hasProbeHook()) failures.push('hooks: an unsolicited report was dropped');
    hooksMod.requestHooksReport({ force: true });
    const hooksRestoreDeadline = Date.now() + 5000;
    while (hasProbeHook() && Date.now() < hooksRestoreDeadline) await new Promise((resolve) => { setTimeout(resolve, 50); });
    if (hasProbeHook()) failures.push('hooks: the real report did not come back after the probe');

    const noticeSource = 'State edges probe';
    const settingsBefore = JSON.stringify(settingsMod.settingsPayloadSnapshot());
    let refuseSettingsReply: (reply: never) => void = () => {};
    const runSettingsProbe = actionMod.defineAction<Record<string, never>>({
      type: 'update-settings',
      noticeSource,
      rollbackNotice: 'State edges settings probe rolled back',
      optimistic: (_input, apply) => {
        apply(settingsMod.default, (draft) => {
          settingsCoreMod.applyOptimisticSettingsPatch(draft, {
            teamReview: { enabled: true, skill: 'old-skill' },
            workflows: {
              enabled: true,
              rules: [
                { id: 'r1', name: 'Rule 1', enabled: false },
                { id: 'r2', name: 'Rule 2', enabled: true },
              ],
            },
          });
          settingsCoreMod.applyOptimisticSettingsPatch(draft, {
            teamReview: { skill: 'new-skill' },
            workflows: { rules: [{ id: 'r1', enabled: true }] },
          });
        });
      },
      request: () => new Promise((resolve) => { refuseSettingsReply = resolve as never; }),
    });
    const settingsProbe = runSettingsProbe({});
    await flushMicrotasks();
    const patched = settingsMod.settingsPayloadSnapshot() as { teamReview?: unknown; workflows?: unknown };
    if (JSON.stringify(patched.teamReview) !== '{"enabled":true,"skill":"new-skill"}') failures.push(`settings: a nested patch lost a sibling key: ${JSON.stringify(patched.teamReview)}`);
    const expectedWorkflows = '{"enabled":true,"rules":[{"id":"r1","name":"Rule 1","enabled":true},{"id":"r2","name":"Rule 2","enabled":true}]}';
    if (JSON.stringify(patched.workflows) !== expectedWorkflows) failures.push(`settings: a workflow rule toggle did not merge by id: ${JSON.stringify(patched.workflows)}`);
    refuseSettingsReply({ type: 'error', error: 'state edges probe' } as never);
    await settingsProbe;
    await flushMicrotasks();
    actionStatusMod.clearHeaderError(noticeSource);
    if (JSON.stringify(settingsMod.settingsPayloadSnapshot()) !== settingsBefore) failures.push('settings: the refused probe did not roll back');

    const stoppedSession = { id: 'state-edges-no-session' };
    const firstStop = chatStopMod.runChatStop(stoppedSession);
    if (chatStopMod.runChatStop(stoppedSession) !== firstStop) failures.push('chat-stop: a second Stop while the first is in flight sent another request');
    await firstStop;
    const laterStop = chatStopMod.runChatStop(stoppedSession);
    if (laterStop === firstStop) failures.push('chat-stop: a Stop after the first settled sent nothing');
    await laterStop;
    actionStatusMod.clearHeaderError('Chat');

    if (failures.length > 0) return { ok: false, detail: failures.join('; ') };
    return { ok: true, detail: 'seq reset, persist fallback and cleanup, hooks stale report, settings nested merge, one Stop in flight verified' };
  }, {
    seq: SEQ_MODULE_URL,
    persist: PERSIST_MODULE_URL,
    hooks: '/state/collections/hooks.ts',
    settings: '/state/collections/settings.ts',
    settingsCore: '/state/settings-core.ts',
    action: ACTION_MODULE_URL,
    actionStatus: ACTION_STATUS_MODULE_URL,
    chatStop: '/state/actions/chat-stop.ts',
  });
}
