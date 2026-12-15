import { packStoreAfterSet } from '#shared/contracts/pack-bridge.ts';
import { NO_PACK_ENGINE_VIEW } from '#shared/contracts/pack-bridge.ts';
import type { PackEngineView, PackStoreData } from '#shared/contracts/pack-bridge.ts';
import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import { errorMessage } from '#shared/text.ts';
import { sendControlRequest } from '../../control-ws.ts';
import { applyCollectionServerMessage, defineCollection, watchCollection } from '../define-collection.ts';

interface PackDataCollectionState {
  storeByPack: Record<string, PackStoreData>;
  engineByPack: Record<string, PackEngineView>;
  panelActionsInFlight: string[];
}

const INITIAL_STATE: PackDataCollectionState = {
  storeByPack: {},
  engineByPack: {},
  panelActionsInFlight: [],
};

const loadedPackNames = new Set<string>();
const pushedStoreListeners = new Set<(packName: string) => void>();

const packDataCollection = defineCollection<PackDataCollectionState>({
  name: 'pack-data',
  key: null,
  initial: INITIAL_STATE,
  apply(draft, message) {
    if (message.type === 'pack-data-changed') {
      const packStore = draft.storeByPack[message.pack];
      if (packStore) draft.storeByPack[message.pack] = packStoreAfterSet(packStore, message.key, message.value);
      return;
    }
    if (message.type === 'pack-engine-changed') {
      if (draft.storeByPack[message.pack]) draft.engineByPack[message.pack] = message.engine;
      return;
    }
    if (message.type !== 'pack-data-result' || !message.data) return;
    const packName = Reflect.get(message, 'pack');
    if (typeof packName !== 'string') return;
    draft.storeByPack[packName] = message.data;
    draft.engineByPack[packName] = message.engine ?? NO_PACK_ENGINE_VIEW;
  },
  onApplied(message) {
    if (message.type === 'pack-data-result' && message.data) loadedPackNames.add(String(Reflect.get(message, 'pack')));
    if (message.type !== 'pack-data-changed' && message.type !== 'pack-engine-changed') return;
    for (const listener of [...pushedStoreListeners]) listener(message.pack);
  },
});

export function onPackStorePushed(listener: (packName: string) => void): () => void {
  pushedStoreListeners.add(listener);
  return () => { pushedStoreListeners.delete(listener); };
}

export function packStoreOf(packName: string): PackStoreData {
  return packDataCollection.state.storeByPack[packName] ?? {};
}

export function packEngineOf(packName: string): PackEngineView {
  return packDataCollection.state.engineByPack[packName] ?? NO_PACK_ENGINE_VIEW;
}

export function isPackStoreLoaded(packName: string): boolean {
  return loadedPackNames.has(packName);
}

export function isPanelActionInFlight(panelActionKey: string): boolean {
  return packDataCollection.state.panelActionsInFlight.includes(panelActionKey);
}

function keepPackStore(packName: string, packStore: PackStoreData, engine: PackEngineView): void {
  applyCollectionServerMessage('pack-data', { type: 'pack-data-result', ok: true, data: packStore, engine, pack: packName } as ServerMessage);
}

export async function requestPackStore(packName: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const reply = await sendControlRequest('pack-data-get', { pack: packName }).catch((error: unknown) => errorMessage(error));
  if (typeof reply === 'string') return { ok: false, error: reply };
  if (reply.type !== 'pack-data-result') return { ok: false, error: `unexpected ${reply.type} reply` };
  if (!reply.ok || !reply.data) return { ok: false, error: reply.error ?? 'the pack store did not answer' };
  keepPackStore(packName, reply.data, reply.engine ?? NO_PACK_ENGINE_VIEW);
  return { ok: true };
}

export function watchPackStores(listener: () => void): () => void {
  return watchCollection(packDataCollection, (state) => [state.storeByPack, state.engineByPack], () => listener(), () => false);
}

export default packDataCollection;
