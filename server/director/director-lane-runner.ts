import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { UntrustedPayload } from '../../shared/contracts/untrusted-payload.ts';
import { readLaneResultFile } from '../lanes/lane-spawn.ts';
import type { LaneSpawn } from '../lanes/lane-spawn.ts';
import { writeUntrustedPayload } from '../lanes/untrusted-payload.ts';

const DIRECTOR_PROMPT_FILE = 'director-prompt.txt';
const DIRECTOR_RESULT_FILE = 'director-result.json';
const DIRECTOR_BOOTSTRAP_PROMPT = `Read ${DIRECTOR_PROMPT_FILE} and follow its instructions`;
const DIRECTOR_UNTRUSTED_MAX_CHARS = 8000;

export interface DirectorLaneRunOptions {
  spawnLane: LaneSpawn | null | undefined;
  activeControllers: Set<AbortController>;
  controller?: AbortController;
  isStopped: () => boolean;
  nowMs: () => number;
  makeId: () => string;
  laneIdPrefix: string;
  laneName: string;
  promptFor: (resultPath: string) => string;
  untrustedItems: UntrustedPayload['items'];
}

export async function runEphemeralDirectorLane(options: DirectorLaneRunOptions): Promise<Record<string, unknown> | null> {
  if (!options.spawnLane || options.isStopped()) return null;
  const controller = options.controller ?? new AbortController();
  options.activeControllers.add(controller);
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-director-'));
  const resultPath = path.join(workDir, DIRECTOR_RESULT_FILE);
  try {
    await writeUntrustedPayload(workDir, {
      trust: 'untrusted',
      source: 'director-traces',
      fetchedAt: new Date(options.nowMs()).toISOString(),
      items: options.untrustedItems,
    }, DIRECTOR_UNTRUSTED_MAX_CHARS);
    await fs.writeFile(path.join(workDir, DIRECTOR_PROMPT_FILE), options.promptFor(resultPath), 'utf8');
    if (controller.signal.aborted) return null;
    await options.spawnLane({
      id: `${options.laneIdPrefix}:${options.makeId()}`,
      name: options.laneName,
      cwd: workDir,
      prompt: DIRECTOR_BOOTSTRAP_PROMPT,
      agent: 'claude-code',
      signal: controller.signal,
    });
    if (controller.signal.aborted) return null;
    return await readLaneResultFile(resultPath);
  } finally {
    options.activeControllers.delete(controller);
    await fs.rm(workDir, { recursive: true, force: true });
  }
}
