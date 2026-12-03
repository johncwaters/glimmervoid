import type { Page } from 'playwright-core';
import type { mountIsland } from '../../public/ui/island.ts';
import type {
  TraceSnapshot,
  UiPrefKey,
  localJsonSignal,
  traceStateSignal,
  uiPrefSignal,
} from '../../public/ui/store-signal.ts';

const ISLAND_MODULE_URL = '/ui/island.ts';
const STORE_SIGNAL_MODULE_URL = '/ui/store-signal.ts';
const LOCAL_STORE_MODULE_URL = '/local-store.ts';
const TRACE_STORE_MODULE_URL = '/trace-store.ts';
const UI_PREFS_MODULE_URL = '/ui-prefs.ts';

export interface SolidStoreSignalCheckResult {
  ok: boolean;
  detail: string;
}

interface IslandModule {
  mountIsland: typeof mountIsland;
}

interface StoreSignalModule {
  localJsonSignal: typeof localJsonSignal;
  uiPrefSignal: typeof uiPrefSignal;
  traceStateSignal: typeof traceStateSignal;
}

interface LocalStoreModule {
  setJSON: (key: string, value: unknown) => void;
  setString: (key: string, value: string) => void;
}

interface TraceStoreModule {
  setTraceSessions: (sessions: readonly { id: string; name: string; state?: string; project?: string }[]) => void;
}

interface UiPrefsModule {
  getThemeId: () => string;
  setThemeId: (themeId: string) => void;
}

export async function verifySolidStoreSignal(page: Page): Promise<SolidStoreSignalCheckResult> {
  return page.evaluate(
    async ({
      islandUrl,
      storeSignalUrl,
      localStoreUrl,
      traceStoreUrl,
      uiPrefsUrl,
    }: {
      islandUrl: string;
      storeSignalUrl: string;
      localStoreUrl: string;
      traceStoreUrl: string;
      uiPrefsUrl: string;
    }) => {
      const islandModule = (await import(islandUrl)) as Partial<IslandModule>;
      const storeSignalModule = (await import(storeSignalUrl)) as Partial<StoreSignalModule>;
      const localStoreModule = (await import(localStoreUrl)) as Partial<LocalStoreModule>;
      const traceStoreModule = (await import(traceStoreUrl)) as Partial<TraceStoreModule>;
      const uiPrefsModule = (await import(uiPrefsUrl)) as Partial<UiPrefsModule>;

      const mountIslandFn = islandModule.mountIsland;
      const localJsonSignalFn = storeSignalModule.localJsonSignal;
      const uiPrefSignalFn = storeSignalModule.uiPrefSignal;
      const traceStateSignalFn = storeSignalModule.traceStateSignal;

      if (typeof mountIslandFn !== 'function') {
        return { ok: false, detail: 'mountIsland export is missing from /ui/island.ts' };
      }
      if (
        typeof localJsonSignalFn !== 'function'
        || typeof uiPrefSignalFn !== 'function'
        || typeof traceStateSignalFn !== 'function'
      ) {
        return { ok: false, detail: 'one or more store-signal exports are missing from /ui/store-signal.ts' };
      }
      if (typeof localStoreModule.setJSON !== 'function' || typeof localStoreModule.setString !== 'function') {
        return { ok: false, detail: 'local-store setters are missing' };
      }
      if (typeof traceStoreModule.setTraceSessions !== 'function') {
        return { ok: false, detail: 'setTraceSessions is missing from /trace-store.ts' };
      }
      if (typeof uiPrefsModule.getThemeId !== 'function' || typeof uiPrefsModule.setThemeId !== 'function') {
        return { ok: false, detail: 'ui-prefs theme accessors are missing' };
      }

      const jsonKey = 'glimmervoid-store-signal-json-test';
      const prefKey: UiPrefKey = 'themeId';
      const previousTheme = uiPrefsModule.getThemeId();

      let readJson: () => { count: number } = () => ({ count: -1 });
      let readTheme: () => string = () => '';
      let readTrace: () => TraceSnapshot = () => ({
        sessionOptions: [],
        selectedSessionId: null,
        selectedTrace: null,
        pendingSessionId: null,
        traceFailureText: null,
      });

      localStoreModule.setJSON(jsonKey, { count: 1 });
      const host = document.createElement('div');
      document.body.append(host);

      let dispose: () => void = () => {};
      try {
        dispose = mountIslandFn(host, () => {
          readJson = localJsonSignalFn(jsonKey, { count: 0 });
          readTheme = uiPrefSignalFn(prefKey);
          readTrace = traceStateSignalFn();
          const marker = document.createElement('span');
          marker.dataset.storeSignalProbe = 'mounted';
          return marker;
        });

        if (readJson().count !== 1) {
          return { ok: false, detail: `unexpected initial local-store value: json=${JSON.stringify(readJson())}` };
        }
        if (readTheme() !== previousTheme) {
          return { ok: false, detail: `expected initial theme ${JSON.stringify(previousTheme)}, got ${JSON.stringify(readTheme())}` };
        }

        localStoreModule.setJSON(jsonKey, { count: 2 });
        window.dispatchEvent(new StorageEvent('storage', { key: jsonKey }));
        uiPrefsModule.setThemeId('solarized');
        window.dispatchEvent(new StorageEvent('storage', { key: 'glimmervoid-ui-prefs' }));
        traceStoreModule.setTraceSessions([{ id: 'trace-probe-1', name: 'Trace Probe 1', state: 'running', project: 'probe' }]);

        await Promise.resolve();
        await Promise.resolve();

        if (readJson().count !== 2) {
          return { ok: false, detail: `localJsonSignal did not update on storage event: ${JSON.stringify(readJson())}` };
        }
        if (readTheme() !== 'solarized') {
          return { ok: false, detail: `uiPrefSignal did not update on storage event: ${JSON.stringify(readTheme())}` };
        }
        if (!readTrace().sessionOptions.some((option) => option.id === 'trace-probe-1')) {
          return { ok: false, detail: `traceStateSignal did not receive trace-store update: ${JSON.stringify(readTrace().sessionOptions)}` };
        }

        dispose();

        localStoreModule.setJSON(jsonKey, { count: 99 });
        window.dispatchEvent(new StorageEvent('storage', { key: jsonKey }));
        uiPrefsModule.setThemeId('after-dispose-theme');
        window.dispatchEvent(new StorageEvent('storage', { key: 'glimmervoid-ui-prefs' }));
        traceStoreModule.setTraceSessions([{ id: 'trace-probe-2', name: 'Trace Probe 2', state: 'idle', project: 'probe' }]);

        await Promise.resolve();
        await Promise.resolve();

        if (readJson().count !== 2 || readTheme() !== 'solarized') {
          return {
            ok: false,
            detail: `disposed storage signals kept listening: json=${JSON.stringify(readJson())}, theme=${JSON.stringify(readTheme())}`,
          };
        }
        if (readTrace().sessionOptions.some((option) => option.id === 'trace-probe-2')) {
          return { ok: false, detail: 'disposed traceStateSignal kept listening after dispose()' };
        }

        return { ok: true, detail: 'all store signals received live updates and stopped listening after island dispose()' };
      } finally {
        dispose();
        localStoreModule.setString(jsonKey, '');
        uiPrefsModule.setThemeId(previousTheme);
        traceStoreModule.setTraceSessions([]);
        host.remove();
      }
    },
    {
      islandUrl: ISLAND_MODULE_URL,
      storeSignalUrl: STORE_SIGNAL_MODULE_URL,
      localStoreUrl: LOCAL_STORE_MODULE_URL,
      traceStoreUrl: TRACE_STORE_MODULE_URL,
      uiPrefsUrl: UI_PREFS_MODULE_URL,
    },
  );
}
