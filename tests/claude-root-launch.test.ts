import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAdapter } from '../session/adapters/index.ts';

test('a server running as root starts Claude Code without the flag Claude refuses as root', (context) => {
  const savedSandboxMark = process.env.IS_SANDBOX;
  delete process.env.IS_SANDBOX;
  context.after(() => {
    if (savedSandboxMark !== undefined) process.env.IS_SANDBOX = savedSandboxMark;
  });
  const userId = context.mock.method(process as { getuid: () => number }, 'getuid', () => 0);
  const launchArguments = () => getAdapter('claude-code')?.buildArgs({ dangerouslySkipPermissions: true });
  assert.deepEqual(launchArguments(), []);
  userId.mock.mockImplementation(() => 1000);
  assert.deepEqual(launchArguments(), ['--dangerously-skip-permissions']);
});
