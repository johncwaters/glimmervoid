import { createJsonStateStore } from './json-file.ts';
import { StartPicksFile } from '../shared/contracts/start-picks.ts';
import type { StartPicks } from '../shared/contracts/start-picks.ts';
import type { ModelSelection } from '../shared/contracts/agent-models.ts';
import { emptyStartPicks, rememberStart, withRecentModel } from '../shared/start-picks-core.ts';
import type { RememberedStart } from '../shared/start-picks-core.ts';
import { clock } from '../shared/clock.ts';

type StartPicksStore = {
  current(): Promise<StartPicks>;
  record(start: RememberedStart): Promise<void>;
  recordModelSwitch(selection: ModelSelection): Promise<void>;
};

function createStartPicksStore({ filePath, logger }: { filePath: string | null; logger: Pick<Console, 'warn'> }): StartPicksStore {
  let picks = emptyStartPicks();
  const store = createJsonStateStore<StartPicks>({
    name: 'start picks',
    filePath,
    parse: (raw) => StartPicksFile.safeParse(raw).data ?? null,
    adopt: (loaded) => { picks = loaded ?? emptyStartPicks(); },
    warn: (message, fields) => logger.warn(`[start-picks] ${message} ${JSON.stringify(fields)}`),
  });

  async function current(): Promise<StartPicks> {
    await store.load();
    return picks;
  }

  async function change(changed: (picks: StartPicks) => StartPicks): Promise<void> {
    await store.load();
    picks = changed(picks);
    const written = picks;
    await store.write(written, () => `${JSON.stringify(written, null, 2)}\n`);
  }

  return {
    current,
    record: (start) => change((currentPicks) => rememberStart(currentPicks, start, clock.nowMs())),
    recordModelSwitch: (selection) => change((currentPicks) => withRecentModel(currentPicks, selection)),
  };
}

export { createStartPicksStore };
export type { StartPicksStore };
