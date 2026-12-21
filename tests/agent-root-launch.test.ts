import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';

import { Session } from '../session/sessions.ts';
import { spawnCapture } from './helpers/fake-pty.ts';
import type { SpawnCall } from './helpers/fake-pty.ts';

const SKIP_FLAG_BY_AGENT = { 'claude-code': '--dangerously-skip-permissions', codex: 'never', antigravity: '--dangerously-skip-permissions' };

for (const [agent, skipFlag] of Object.entries(SKIP_FLAG_BY_AGENT)) {
  test(`${agent} keeps its permission prompts when the server runs as root, unless IS_SANDBOX=1`, async (context) => {
    const savedSandboxMark = process.env.IS_SANDBOX;
    delete process.env.IS_SANDBOX;
    context.after(() => {
      delete process.env.IS_SANDBOX;
      if (savedSandboxMark !== undefined) process.env.IS_SANDBOX = savedSandboxMark;
    });
    const userId = context.mock.method(process as { getuid: () => number }, 'getuid', () => 0);
    const doesLaunchSkipPermissions = async (): Promise<boolean> => {
      const launches: SpawnCall[] = [];
      const session = new Session({ id: `${agent}-root`, name: agent, path: process.cwd(), agent, dangerouslySkipPermissions: true, ptySpawn: spawnCapture(launches) });
      await session.start();
      await context.waitFor(() => assert.equal(launches.length, 1));
      session.destroy();
      return launches[0].args.some((argument) => argument.includes(skipFlag));
    };
    assert.equal(await doesLaunchSkipPermissions(), false);
    process.env.IS_SANDBOX = '1';
    assert.equal(await doesLaunchSkipPermissions(), true);
    delete process.env.IS_SANDBOX;
    userId.mock.mockImplementation(() => 1000);
    assert.equal(await doesLaunchSkipPermissions(), true);
  });
}

test('a saved session on an agent no pack provides spawns nothing and says the agent is not installed', async (context) => {
  const launches: SpawnCall[] = [];
  const session = new Session({ id: 'gone-agent', name: 'gone', path: process.cwd(), agent: 'gone-agent', ptySpawn: spawnCapture(launches) });
  context.after(() => session.destroy());
  const errors: string[] = [];
  session.on('error', (error: Error) => errors.push(error.message));
  await session.start();
  assert.equal(launches.length, 0);
  assert.equal(session.agentId, 'gone-agent');
  assert.match(errors.join('\n'), /gone-agent is not installed/);
});
