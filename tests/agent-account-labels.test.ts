import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createAgentAccounts } from '../server/agent-login/agent-accounts.ts';
import { createConfigStore } from '../server/config-store.ts';

const ADDED_ACCOUNTS = [
  { id: 'work', agent: 'claude-code', label: 'Work', folder: '/accounts/work' },
  { id: 'home', agent: 'claude-code', label: 'Home', folder: '/accounts/home' },
  { id: 'codex-work', agent: 'codex', label: 'Codex Work', folder: '/accounts/codex-work' },
];

function withAccounts(run: (accounts: ReturnType<typeof createAgentAccounts>) => void): void {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-account-labels-'));
  const configPath = path.join(folder, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ projects: [], agentAccounts: ADDED_ACCOUNTS }), 'utf8');
  const previousConfigPath = process.env.GLIMMERVOID_CONFIG;
  process.env.GLIMMERVOID_CONFIG = configPath;
  const configStore = createConfigStore();
  const accounts = createAgentAccounts({
    accountsRoot: folder,
    configStore,
    launchFor: () => null,
    liveSessionNamesUsing: () => [],
    onConfigSaved: (savedConfig) => Object.assign(configStore.config, savedConfig),
    onChange: () => {},
  });
  try {
    run(accounts);
  } finally {
    accounts.stop();
    if (previousConfigPath === undefined) delete process.env.GLIMMERVOID_CONFIG;
    if (previousConfigPath !== undefined) process.env.GLIMMERVOID_CONFIG = previousConfigPath;
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

function shownLabels(accounts: ReturnType<typeof createAgentAccounts>, agent: string): string[] {
  return accounts.list().filter((row) => row.agent === agent).map((row) => row.label);
}

test('a rename that would give two account rows of one agent the same shown label is refused, naming the row it clashes with', () => {
  withAccounts((accounts) => {
    assert.deepEqual(accounts.rename(null, '  work ', 'claude-code'), { ok: false, error: 'Work already has that name. Pick another.' });
    assert.deepEqual(accounts.rename('home', 'WORK'), { ok: false, error: 'Work already has that name. Pick another.' });
    assert.deepEqual(accounts.rename('home', 'local LOGIN'), { ok: false, error: 'Local login already has that name. Pick another.' });
    assert.deepEqual(accounts.rename('home', 'Lo\u200bcal   login'), { ok: false, error: 'Local login already has that name. Pick another.' });
    assert.deepEqual(shownLabels(accounts, 'claude-code'), ['Local login', 'Work', 'Home']);
    assert.deepEqual(accounts.rename('work', 'work'), { ok: true });
    assert.deepEqual(accounts.rename(null, 'Codex Work', 'claude-code'), { ok: true });
    assert.deepEqual(shownLabels(accounts, 'claude-code'), ['Codex Work', 'work', 'Home']);
    assert.deepEqual(accounts.rename('work', 'Caf\u00e9 Team'), { ok: true });
    assert.deepEqual(accounts.rename('home', 'Cafe\u0301 Team'), { ok: false, error: 'Caf\u00e9 Team already has that name. Pick another.' });
  });
});
