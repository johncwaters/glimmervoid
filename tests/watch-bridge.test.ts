import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Config, HIDDEN_CONFIG_KEYS } from '../shared/contracts/config.ts';
import { DEFAULT_CONFIG } from '../server/config/config-defaults.ts';
import { ENV_SECRET_BINDINGS, readEnvSecrets, withEnvSecrets, withoutEnvSecrets } from '../server/core/config-secrets-core.ts';
import {
  decideWatchBridgeStart,
  isWatchTokenAuthorized,
  normalizeWatchBridgeConfig,
  summarizeWatchSessions,
} from '../server/watch/core/watch-bridge-core.ts';
import { createWatchBridge } from '../server/watch/watch-bridge.ts';

const TEST_TOKEN = '0123456789abcdef0123456789abcdef';

test('watchBridge config is valid in Config, hidden from browser config, and bound to ENV_SECRET_BINDINGS', () => {
  assert.equal(HIDDEN_CONFIG_KEYS.includes('watchBridge'), true);
  assert.equal(DEFAULT_CONFIG.watchBridge.enabled, false);
  assert.equal(DEFAULT_CONFIG.watchBridge.port, 8765);
  assert.equal(DEFAULT_CONFIG.watchBridge.bindHost, '0.0.0.0');

  const parsed = Config.parse({
    watchBridge: { enabled: true, port: 8765, bindHost: '127.0.0.1', token: TEST_TOKEN },
    projects: [],
  });
  assert.equal(parsed.watchBridge?.enabled, true);

  assert.equal(
    ENV_SECRET_BINDINGS.some((binding) => binding.blockName === 'watchBridge' && binding.secretKey === 'token' && binding.environmentVariable === 'GLIMMERVOID_WATCH_BRIDGE_TOKEN'),
    true,
  );
  const envSecrets = readEnvSecrets({ GLIMMERVOID_WATCH_BRIDGE_TOKEN: TEST_TOKEN });
  const overlaid = withEnvSecrets({ watchBridge: { enabled: true } }, envSecrets);
  assert.equal((overlaid.watchBridge as { token?: string }).token, TEST_TOKEN);
  const stripped = withoutEnvSecrets(overlaid, ENV_SECRET_BINDINGS);
  assert.equal((stripped.watchBridge as { token?: string }).token, undefined);
});

test('decideWatchBridgeStart skips disabled, short token, and port clashes', () => {
  const disabled = decideWatchBridgeStart(normalizeWatchBridgeConfig({ enabled: false, token: TEST_TOKEN }), []);
  assert.equal(disabled.shouldStart, false);
  assert.equal(disabled.reason, 'disabled');

  const shortToken = decideWatchBridgeStart(normalizeWatchBridgeConfig({ enabled: true, token: 'too-short' }), []);
  assert.equal(shortToken.shouldStart, false);
  assert.equal(shortToken.reason, 'missing-token');

  const clash = decideWatchBridgeStart(normalizeWatchBridgeConfig({ enabled: true, port: 3000, token: TEST_TOKEN }), [3000, 3001]);
  assert.equal(clash.shouldStart, false);
  assert.equal(clash.reason, 'port-clash');

  const allowed = decideWatchBridgeStart(normalizeWatchBridgeConfig({ enabled: true, port: 8765, token: TEST_TOKEN }), [3000, 3001]);
  assert.equal(allowed.shouldStart, true);
  assert.equal(isWatchTokenAuthorized(TEST_TOKEN, allowed.tokenHash), true);
  assert.equal(isWatchTokenAuthorized('wrong-token-value', allowed.tokenHash), false);
});

test('summarizeWatchSessions orders ERR > WAIT > RUN > IDLE and encodes protocol=2 lines', () => {
  const body = summarizeWatchSessions([
    { id: 'idle-1', name: 'Idle Task', state: 'IDLE', agent: 'codex' },
    { id: 'run-1', name: 'Running Task', state: 'RUNNING', agent: 'claude-code' },
    { id: 'wait-1', name: 'Waiting Task', state: 'WAITING', agent: 'antigravity' },
    { id: 'err-1', name: 'Broken Task', state: 'FAILED', agent: 'gemini' },
  ], 8);

  assert.match(body, /^protocol=2\nstatus=ok\n/);
  assert.match(body, /running=1\nwaiting=1\nidle=1\nfailed=1\n/);
  assert.match(body, /s1_state=ERR\ns1_id=err-1\ns1_name=Broken Task\ns1_agent=gemini\ns1_model=gemini\n/);
  assert.match(body, /s2_state=WAIT\ns2_id=wait-1\n/);
  assert.match(body, /s3_state=RUN\ns3_id=run-1\n/);
  assert.match(body, /s4_state=IDLE\ns4_id=idle-1\n/);
  assert.match(body, /end=1\n$/);
});

test('watch bridge HTTP listener serves /watch/status behind X-Watch-Token, rejects other routes, and stops cleanly', async () => {
  const bridge = createWatchBridge({
    readConfig: () => ({ enabled: true, port: 18765, bindHost: '127.0.0.1', token: TEST_TOKEN }),
    listSessions: () => [
      { id: 'local-1', name: 'Local Work', state: 'RUNNING', agent: 'antigravity' },
      { id: 'm:pop-os:remote-1', name: 'pop-os: Build', state: 'WAITING', agent: 'claude-code' },
    ],
    logger: { log() {}, warn() {}, error() {} },
  });

  const port = await bridge.start();
  assert.equal(port, 18765);
  assert.equal(bridge.state(), 'listening');

  try {
    const unauth = await fetch(`http://127.0.0.1:${port}/watch/status`);
    assert.equal(unauth.status, 401);

    const wrongToken = await fetch(`http://127.0.0.1:${port}/watch/status`, {
      headers: { 'X-Watch-Token': 'wrong-token-123456' },
    });
    assert.equal(wrongToken.status, 401);

    const dashboardRoute = await fetch(`http://127.0.0.1:${port}/control-token`, {
      headers: { 'X-Watch-Token': TEST_TOKEN },
    });
    assert.equal(dashboardRoute.status, 404);

    const wrongMethod = await fetch(`http://127.0.0.1:${port}/watch/status`, {
      method: 'POST',
      headers: { 'X-Watch-Token': TEST_TOKEN },
    });
    assert.equal(wrongMethod.status, 405);

    const statusResponse = await fetch(`http://127.0.0.1:${port}/watch/status?limit=8`, {
      headers: { 'X-Watch-Token': TEST_TOKEN },
    });
    assert.equal(statusResponse.status, 200);
    const text = await statusResponse.text();
    assert.match(text, /running=1\nwaiting=1\n/);
    assert.match(text, /s1_state=WAIT\ns1_id=m:pop-os:remote-1\n/);
    assert.match(text, /s2_state=RUN\ns2_id=local-1\n/);
  } finally {
    await bridge.stop();
  }
  assert.equal(bridge.state(), 'stopped');
  assert.equal(bridge.boundPort(), null);
});

test('watch bridge does not bind when disabled', async () => {
  const bridge = createWatchBridge({
    readConfig: () => ({ enabled: false, port: 18766, bindHost: '127.0.0.1', token: TEST_TOKEN }),
    listSessions: () => [],
    logger: { log() {}, warn() {}, error() {} },
  });
  const port = await bridge.start();
  assert.equal(port, null);
  assert.equal(bridge.state(), 'stopped');
});

test('stop during start settles cleanly and concurrent stop calls serialize before restart', async () => {
  const bridge = createWatchBridge({
    readConfig: () => ({ enabled: true, port: 18767, bindHost: '127.0.0.1', token: TEST_TOKEN }),
    listSessions: () => [],
    logger: { log() {}, warn() {}, error() {} },
  });
  const startPromise = bridge.start();
  const stopPromise = bridge.stop();
  const [port] = await Promise.all([startPromise, stopPromise]);
  assert.equal(port === null || port === 18767, true);
  assert.equal(bridge.state(), 'stopped');

  const restarted = await bridge.start();
  assert.equal(restarted, 18767);
  await Promise.all([bridge.stop(), bridge.stop()]);
  assert.equal(bridge.state(), 'stopped');
  const afterConcurrentStop = await bridge.start();
  assert.equal(afterConcurrentStop, 18767);
  await bridge.stop();
});

test('streaming handleVoice error after headersSent closes response without ERR_HTTP_HEADERS_SENT', async () => {
  const bridge = createWatchBridge({
    readConfig: () => ({ enabled: true, port: 18768, bindHost: '127.0.0.1', token: TEST_TOKEN }),
    listSessions: () => [],
    handleVoice: async (_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/plain; charset=ascii' });
      response.write('partial=hello\n');
      throw new Error('stream failed mid-flight');
    },
    logger: { log() {}, warn() {}, error() {} },
  });
  const port = await bridge.start();
  assert.equal(port, 18768);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/watch/voice?session=abc&partials=1`, {
      method: 'POST',
      headers: { 'X-Watch-Token': TEST_TOKEN },
    });
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.equal(body, 'partial=hello\n');
  } finally {
    await bridge.stop();
  }
});
