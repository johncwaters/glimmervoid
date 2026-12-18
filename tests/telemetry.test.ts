import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { POSTHOG_PROJECT_TOKEN, telemetryBatchUrl } from '../server/core/telemetry-core.ts';
import { createTelemetry } from '../server/telemetry.ts';
import type { TelemetryOptions } from '../server/telemetry.ts';
import { TELEMETRY_BASE_PROPERTY_KEYS, TELEMETRY_EVENT_SCHEMAS } from '../shared/contracts/telemetry.ts';

interface SentBatch {
  url: string;
  body: {
    api_key: string;
    batch: Array<{ event: string; distinct_id: string; timestamp: string; properties: Record<string, unknown> }>;
  };
  signal: AbortSignal | null | undefined;
}

function makeStateDir(): string {
  return fs.mkdtempSync(path.join(process.env.GLIMMERVOID_HOME ?? os.tmpdir(), 'telemetry-'));
}

function recordingFetch(respond: () => Promise<Response> = () => Promise.resolve(new Response('{}', { status: 200 }))) {
  const sent: SentBatch[] = [];
  const fetchFn: typeof fetch = (input, init) => {
    sent.push({ url: String(input), body: JSON.parse(String(init?.body)), signal: init?.signal });
    return respond();
  };
  return { sent, fetchFn };
}

function buildTelemetry(overrides: Partial<TelemetryOptions> = {}) {
  const warnings: string[] = [];
  const telemetry = createTelemetry({
    config: {},
    env: {},
    stateFilePath: path.join(makeStateDir(), 'telemetry.json'),
    packageRoot: '/opt/glimmervoid',
    version: '9.9.9',
    installFlavor: 'npm-global',
    isBundled: true,
    isDevInstall: false,
    platform: 'linux',
    nodeVersion: '24.1.0',
    logger: { warn: (line: string) => warnings.push(line), log: () => {} },
    ...overrides,
  });
  return { telemetry, warnings };
}

test('disabled consent sends nothing and writes no state file', async () => {
  const { sent, fetchFn } = recordingFetch();
  const stateFilePath = path.join(makeStateDir(), 'telemetry.json');
  const { telemetry } = buildTelemetry({ fetchFn, stateFilePath, env: { DO_NOT_TRACK: '1' } });
  for (let index = 0; index < 30; index += 1) telemetry.capture('app_started', { is_first_start: false });
  await telemetry.flush();
  assert.equal(await telemetry.consumeFirstRunNotice(), false);
  await telemetry.stop();
  assert.equal(sent.length, 0);
  assert.equal(fs.existsSync(stateFilePath), false);
});

test('a batch posts the project token, the install id and an allowlisted event', async () => {
  const { sent, fetchFn } = recordingFetch();
  const stateFilePath = path.join(makeStateDir(), 'telemetry.json');
  const { telemetry } = buildTelemetry({ fetchFn, stateFilePath });
  telemetry.capture('session_started', { adapter: 'codex' });
  await telemetry.flush();
  await telemetry.stop();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, telemetryBatchUrl({}));
  assert.ok(sent[0].signal instanceof AbortSignal);
  assert.equal(sent[0].body.api_key, POSTHOG_PROJECT_TOKEN);
  const [event] = sent[0].body.batch;
  const storedState = JSON.parse(fs.readFileSync(stateFilePath, 'utf8'));
  assert.equal(event.event, 'session_started');
  assert.equal(event.distinct_id, storedState.installId);
  assert.match(event.distinct_id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(Object.keys(event.properties).sort(), [
    ...TELEMETRY_BASE_PROPERTY_KEYS, '$lib', 'adapter',
  ].sort());
  assert.deepEqual(
    { app_version: event.properties.app_version, os_platform: event.properties.os_platform, node_major: event.properties.node_major },
    { app_version: '9.9.9', os_platform: 'linux', node_major: 24 },
  );
});

test('telemetry never links an install to an agent account and never sends notice text', async () => {
  const { sent, fetchFn } = recordingFetch();
  const { telemetry } = buildTelemetry({ fetchFn });
  telemetry.capture('app_started', { is_first_start: true });
  await telemetry.flush();
  await telemetry.stop();
  const [appStarted] = sent[0].body.batch;
  assert.equal(appStarted.properties.$set, undefined);
  assert.deepEqual(appStarted.properties.$unset, ['claude_account_hash', 'codex_user_hash']);
  assert.deepEqual(appStarted.properties.$set_once, { first_app_version: '9.9.9', first_os_platform: 'linux', first_install_flavor: 'npm-global' });
  const accountHash = 'a'.repeat(64);
  assert.equal(TELEMETRY_EVENT_SCHEMAS.app_started.safeParse({ is_first_start: true, $set: { claude_account_hash: accountHash } }).success, false);
  assert.equal(TELEMETRY_EVENT_SCHEMAS.app_started.safeParse({ is_first_start: true, $set: { codex_user_hash: accountHash } }).success, false);
  assert.equal(TELEMETRY_EVENT_SCHEMAS.notice_shown.safeParse({ notice: 'header-error-notice', message: 'Could not open ~/work/repo' }).success, false);
});

test('a hosted server told its owner tags its own install profile with that account, never merging profiles, and sends nothing with usage data off', async () => {
  const { sent, fetchFn } = recordingFetch();
  const { telemetry } = buildTelemetry({ fetchFn });
  telemetry.capture('app_started', { is_first_start: true });
  telemetry.linkOwner('user_01OWNER');
  await telemetry.flush();
  await telemetry.stop();
  const [appStarted, accountLink] = sent[0].body.batch;
  assert.deepEqual([accountLink.event, accountLink.distinct_id, accountLink.properties.$set], ['$set', appStarted.distinct_id, { cloud_account: 'user_01OWNER' }]);
  assert.equal(TELEMETRY_EVENT_SCHEMAS.$set.safeParse({ $set: { cloud_account: 'user_01OWNER', email: 'a@b.c' } }).success, false);

  const disabled = recordingFetch();
  const { telemetry: optedOut } = buildTelemetry({ fetchFn: disabled.fetchFn, env: { GLIMMERVOID_TELEMETRY: '0' } });
  optedOut.linkOwner('user_01OWNER');
  await optedOut.flush();
  await optedOut.stop();
  assert.equal(disabled.sent.length, 0);
});

test('deleting data sends one request under the old id even with telemetry off, then rotates the id', async () => {
  const { sent, fetchFn } = recordingFetch();
  const stateFilePath = path.join(makeStateDir(), 'telemetry.json');
  const oldInstallId = 'a0000000-0000-4000-8000-000000000001';
  fs.writeFileSync(stateFilePath, JSON.stringify({ installId: oldInstallId, noticeShownAt: '2026-10-01T00:00:00.000Z' }));
  const { telemetry } = buildTelemetry({ fetchFn, stateFilePath, config: { telemetry: { enabled: false } } });
  assert.equal(await telemetry.requestDataDeletion(), true);
  assert.equal(telemetry.currentInstallId(), null);
  await telemetry.stop();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].body.batch.map(({ event, distinct_id }) => ({ event, distinct_id })), [{ event: 'data_deletion_requested', distinct_id: oldInstallId }]);
  const storedState = JSON.parse(fs.readFileSync(stateFilePath, 'utf8'));
  assert.notEqual(storedState.installId, oldInstallId);
  assert.equal(storedState.noticeShownAt, '2026-10-01T00:00:00.000Z');
});

test('ai generations add up per session and model, post one hashed, content free event an hour and the rest at stop, and drop what is held when usage data is turned off', async (t) => {
  const { sent, fetchFn } = recordingFetch();
  const config = { telemetry: { enabled: true } };
  const { telemetry } = buildTelemetry({ fetchFn, config });
  await telemetry.flush();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const usage = { model: 'gpt-5.6', vendor: 'codex', input: 40, output: 4, cacheRead: 0, cacheCreate: 0, costUSD: 0.25, hasKnownCost: true, isModelKnown: true };
  const generations = () => sent.flatMap((request) => request.body.batch ?? []).filter(({ event }) => event === '$ai_generation');
  const scan = (sessionId: string) => telemetry.captureAiGenerations([{ sessionId, ...usage }, { sessionId: 'session-idle', ...usage, input: 0, output: 0, costUSD: 0 }]);

  for (let scanCount = 0; scanCount < 3; scanCount += 1) await scan('session-secret');
  t.mock.timers.tick(59 * 60_000);
  await new Promise(setImmediate);
  assert.equal(generations().length, 0);
  t.mock.timers.tick(60_000);
  await new Promise(setImmediate);
  assert.equal(generations().length, 1);
  const [hourly] = generations();
  assert.deepEqual([hourly.properties.$ai_input_tokens, hourly.properties.$ai_output_tokens, hourly.properties.$ai_total_cost_usd], [120, 12, 0.75]);
  assert.equal(hourly.properties.$ai_provider, 'openai');
  assert.equal(hourly.properties.agent_adapter, 'codex');
  assert.equal(JSON.stringify(hourly).includes('session-secret'), false);

  await scan('session-opted-out');
  config.telemetry.enabled = false;
  telemetry.applyConfig();
  config.telemetry.enabled = true;
  telemetry.applyConfig();
  await scan('session-secret');
  await telemetry.stop();
  assert.equal(generations().length, 2);
  assert.equal(generations()[1].properties.$ai_trace_id, hourly.properties.$ai_trace_id);
  assert.equal(generations()[1].properties.$ai_input_tokens, 40);
});

test('every event carries is_dev_install, and $release_id only when a release id is set', async () => {
  const withRelease = recordingFetch();
  const linked = buildTelemetry({ fetchFn: withRelease.fetchFn, isDevInstall: true, releaseId: 'release-1' });
  linked.telemetry.capture('app_started', { is_first_start: false });
  await linked.telemetry.flush();
  await linked.telemetry.stop();
  const withoutRelease = recordingFetch();
  const unlinked = buildTelemetry({ fetchFn: withoutRelease.fetchFn, releaseId: null });
  unlinked.telemetry.capture('app_started', { is_first_start: false });
  await unlinked.telemetry.flush();
  await unlinked.telemetry.stop();
  const [linkedEvent] = withRelease.sent[0].body.batch;
  const [unlinkedEvent] = withoutRelease.sent[0].body.batch;
  assert.equal(linkedEvent.properties.is_dev_install, true);
  assert.equal(linkedEvent.properties.$release_id, 'release-1');
  assert.equal(unlinkedEvent.properties.is_dev_install, false);
  assert.equal('$release_id' in unlinkedEvent.properties, false);
});
