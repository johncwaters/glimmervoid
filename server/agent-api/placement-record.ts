import { PlacementRecordFile } from '../../shared/contracts/machines.ts';
import type { StoredPlacement } from '../../shared/contracts/machines.ts';
import { errorMessage } from '../../shared/text.ts';
import { createJsonStateWriter, jsonStateLoadError, loadJsonStateFileSync } from '../json-file.ts';
import { configOwnedKeys } from '../machines/core/config-owned-keys.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';

function createPlacementRecord({ placementRecord, logger }: Pick<AgentApiRuntime, 'placementRecord' | 'logger'>) {
  const filePath = placementRecord?.filePath ?? null;
  const { keyOf, isOwnKey } = configOwnedKeys(placementRecord?.configPath ?? '');
  const writer = filePath === null ? null : createJsonStateWriter({
    filePath,
    warn: (error) => logger.warn(`[placed-children] ${filePath} was not written, so a restart now would close sessions on other machines: ${errorMessage(error)}`),
  });
  let placementsOfOtherConfigs: PlacementRecordFile['placements'] = {};
  let isReadable = true;
  let queuedWrite: Promise<unknown> | null = null;

  function load(): StoredPlacement[] {
    if (filePath === null) return [];
    const outcome = loadJsonStateFileSync({ filePath, parse: (raw) => PlacementRecordFile.safeParse(raw).data ?? null });
    if (outcome.status === 'loaded') {
      const placements = Object.entries(outcome.value.placements);
      placementsOfOtherConfigs = Object.fromEntries(placements.filter(([key]) => !isOwnKey(key)));
      return placements.filter(([key]) => isOwnKey(key)).map(([, placement]) => placement);
    }
    if (outcome.status === 'missing') return [];
    isReadable = outcome.status !== 'unreadable';
    const consequence = isReadable ? 'is damaged, so every session this Glimmervoid started on another machine is closed' : 'cannot be read, so sessions started on other machines keep running there unattended until a restart that can read it';
    logger.warn(`[placed-children] ${filePath} ${consequence}: ${errorMessage(jsonStateLoadError(outcome))}`);
    return [];
  }

  function save(listPlacements: () => StoredPlacement[]): void {
    if (writer === null || queuedWrite !== null || !isReadable) return;
    queuedWrite = writer.idle().then(() => {
      queuedWrite = null;
      const ownPlacements = Object.fromEntries(listPlacements().map((placement) => [keyOf(placement.childId), placement]));
      const file: PlacementRecordFile = { version: 1, placements: { ...placementsOfOtherConfigs, ...ownPlacements } };
      return writer.write(file, () => `${JSON.stringify(file, null, 2)}\n`);
    });
  }

  async function idle(): Promise<void> {
    await queuedWrite;
    await writer?.idle();
  }

  return { load, save, idle, isComplete: () => isReadable };
}

export { createPlacementRecord };
