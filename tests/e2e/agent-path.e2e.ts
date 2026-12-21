import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from './support/server-process.ts';

const SCENARIO_SEEDS = ['server/index.ts', 'server/install-path.ts'];

function homeWithCodexInLocalBin(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-path-home-'));
  const localBin = path.join(home, '.local', 'bin');
  fs.mkdirSync(localBin, { recursive: true });
  fs.writeFileSync(path.join(localBin, 'codex'), '#!/bin/sh\necho codex-cli 0.177.1\n', { mode: 0o755 });
  return home;
}

test('a server started with a PATH lacking ~/.local/bin still resolves codex installed there', async (t) => {
  const home = homeWithCodexInLocalBin();
  const server = await startServer({
    scenarioName: 'agent-path',
    testContext: t,
    removedEnvironmentNames: ['GLIMMERVOID_TEST_PATH_WITHOUT_AGENTS'],
    extraEnvironment: { HOME: home, SHELL: '/bin/sh', PATH: '/usr/bin:/bin', GLIMMERVOID_DEBUG_SPAWN: '1' },
  });
  await server.waitForLogLine(new RegExp(`resolved 'codex' \\(first match wins\\): ${path.join(home, '.local', 'bin', 'codex')}`), 'codex resolved from ~/.local/bin');
  await server.stopProcessGroup('SIGTERM');
});

export { SCENARIO_SEEDS };
