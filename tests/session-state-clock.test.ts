import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createConfigStore } from '../server/config-store.ts';
import { createSessionFactory } from '../server/session/session-factory.ts';
import { createSessionEventWiring } from '../server/session/session-event-wiring.ts';
import { createReplayLog } from '../server/core/control-replay-core.ts';
import { clock } from '../shared/clock.ts';
import { ServerMessage } from '../shared/contracts/control-messages.ts';

test('the dashboard clock of a starting session runs on through its first working turn, live and on reload', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'glimmervoid-state-clock-'));
  const configPath = path.join(directory, 'config.json');
  const previousConfigPath = process.env.GLIMMERVOID_CONFIG;
  process.env.GLIMMERVOID_CONFIG = configPath;
  await writeFile(configPath, JSON.stringify({ recordSignals: false, projects: [{ id: 'clock', name: 'project', path: directory }] }));
  const store = createConfigStore();
  const makeSession = createSessionFactory({
    configStore: { configPath }, hookRouter: null, getHookPort: () => null,
    getGitWorkspace: () => null,
    resolveHookTools: () => [], getUserHooks: () => [],
  });
  const session = makeSession(store.config.projects[0], store.config);
  const liveStateSinceByState = new Map<string, unknown>();
  const liveWorkClockByState = new Map<string, { workElapsedMs: unknown; workSince: unknown }>();
  const replayLog = createReplayLog({ now: clock.nowMs });
  createSessionEventWiring({
    configStore: store, config: store.config, recordLane: () => {},
    usage: { refreshSessions: () => {}, nudgeSession: () => {} },
    broadcastControl: (message) => {
      const parsed = ServerMessage.safeParse(replayLog.stamp(message));
      if (parsed.success && parsed.data.type === 'session-status' && parsed.data.transition) {
        liveStateSinceByState.set(parsed.data.transition.to, parsed.data.stateSince);
        liveWorkClockByState.set(parsed.data.transition.to, {
          workElapsedMs: parsed.data.workElapsedMs,
          workSince: parsed.data.workSince,
        });
      }
    },
    phoneAlerts: { recheck: () => {} },
    notificationManager: { acknowledge: () => {}, trigger: () => {}, noteOperatorActivity: () => {} },
    attachSessionPrLink: () => {}, closeSessionDataClients: () => {},
    logger: { error: () => {}, log: () => {}, warn: () => {} },
  })(session);
  t.after(async () => {
    session.destroy();
    await store.idle();
    if (previousConfigPath === undefined) delete process.env.GLIMMERVOID_CONFIG;
    if (previousConfigPath !== undefined) process.env.GLIMMERVOID_CONFIG = previousConfigPath;
    await rm(directory, { recursive: true, force: true });
  });

  const flushStatus = () => new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  session.transition('user_start');
  await flushStatus();
  const startedAt = session.stateSince;
  for (const [event, detail] of [['spawn_success', { spawnCwdExists: true }], ['first_output', undefined], ['new_output', undefined]] as const) {
    t.mock.timers.tick(5_000);
    session.transition(event, detail);
    await flushStatus();
  }

  assert.equal(session.state, 'RUNNING');
  assert.equal(session.toSnapshot().stateSince, startedAt);
  assert.equal(session.toSnapshot().workElapsedMs, 0);
  assert.equal(session.toSnapshot().workSince, startedAt);
  assert.equal(liveStateSinceByState.get('STARTING'), startedAt);
  assert.equal(liveStateSinceByState.get('RUNNING'), startedAt);
  assert.deepEqual(liveWorkClockByState.get('RUNNING'), { workElapsedMs: 0, workSince: startedAt });

  t.mock.timers.tick(25_000);
  session.transition('prompt_detected');
  await flushStatus();
  const waitingAt = session.stateSince;
  assert.equal(session.state, 'WAITING');
  assert.equal(waitingAt, startedAt + 40_000);
  assert.equal(session.toSnapshot().workElapsedMs, 40_000);
  assert.equal(session.toSnapshot().workSince, null);
  assert.deepEqual(liveWorkClockByState.get('WAITING'), { workElapsedMs: 40_000, workSince: null });

  t.mock.timers.tick(3_600_000);
  session.transition('user_input');
  await flushStatus();
  const resumedAt = session.stateSince;
  assert.equal(session.state, 'RUNNING');
  assert.equal(resumedAt, waitingAt + 3_600_000);
  assert.equal(session.toSnapshot().workElapsedMs, 40_000);
  assert.equal(session.toSnapshot().workSince, resumedAt);
  assert.deepEqual(liveWorkClockByState.get('RUNNING'), { workElapsedMs: 40_000, workSince: resumedAt });

  t.mock.timers.tick(10_000);
  session.transition('prompt_detected');
  await flushStatus();
  assert.equal(session.toSnapshot().workElapsedMs, 50_000);
  assert.equal(session.toSnapshot().workSince, null);

  t.mock.timers.tick(5_000);
  session.transition('task_complete');
  await flushStatus();
  assert.equal(session.toSnapshot().workElapsedMs, 0);
  assert.equal(session.toSnapshot().workSince, null);

  t.mock.timers.tick(5_000);
  session.transition('prompt_detected');
  await flushStatus();
  assert.equal(session.toSnapshot().workElapsedMs, 0);
  assert.equal(session.toSnapshot().workSince, null);
});
