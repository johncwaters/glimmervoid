import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';

import { NotificationManager } from '../notifications/notification-manager.ts';
import { createPhoneAlerts } from '../notifications/phone-alerts.ts';
import { INITIAL_MACHINE_LINK_STATUS, nextMachineLinkStatus } from '../server/machines/core/machine-link-core.ts';
import type { MachineLinkEvent } from '../server/machines/core/machine-link-core.ts';
import { createMachineAlerts } from '../server/machines/machine-alerts.ts';
import { createMachineBroadcast } from '../server/machines/machine-broadcast.ts';
import type { MachineRegistry } from '../server/machines/machine-registry.ts';
import { MACHINE_LINK_PROTOCOL_VERSION } from '../shared/contracts/machines.ts';
import type { MachineFeedFrame, SessionSummary } from '../shared/contracts/machines.ts';
import { FAKE_ROW } from './helpers/machine-pair.ts';
import { waitFor } from './helpers/wait-for.ts';

const RELAY_DEADLINE_MS = 5_000;
const INFO = { protocol: MACHINE_LINK_PROTOCOL_VERSION, name: 'node', build: '1.0.0+fake', liveSessionCount: 1, memoryAvailableMb: null, nextSessionWakeAt: null };
const waiting = (id: string, sequence: number): SessionSummary => ({ ...FAKE_ROW, id, name: id, state: 'WAITING', needsOperator: true, alert: { category: 'waiting', sequence, agentNote: null } });
const running = (id: string): SessionSummary => ({ ...FAKE_ROW, id, name: id, state: 'RUNNING', needsOperator: false });
const rowsFrame = (...changed: SessionSummary[]): MachineLinkEvent => ({ type: 'frame-received', frame: { type: 'rows', changed, removedIds: [] } });
const FIRST_RUN_ID = '11111111-1111-4111-8111-111111111111';
const SECOND_RUN_ID = '22222222-2222-4222-8222-222222222222';
const summaryOfRun = (alertRunId: string, ...sessions: SessionSummary[]): MachineLinkEvent => ({ type: 'frame-received', frame: { type: 'summary', info: INFO, sessions, isPartial: false, latestAlertSequence: Math.max(0, ...sessions.map(({ alert }) => alert?.sequence ?? 0)), alertRunId } });
const summaryFrame = (...sessions: SessionSummary[]): MachineLinkEvent => summaryOfRun(FIRST_RUN_ID, ...sessions);

function startHome(testContext: TestContext, filePath: string, nowMs?: () => number) {
  const phoneAlerts = createPhoneAlerts({ filePath, targets: () => [] });
  const manager = new NotificationManager({ phoneAlerts });
  const alerted: string[] = [];
  const broadcastTexts: string[] = [];
  manager.registerChannel('web', (session) => { alerted.push(session); });
  const events: MachineRegistry['events'] = new EventEmitter();
  const alerts = createMachineAlerts({ notifications: () => manager, isHomeSession: () => false, nowMs });
  const machineBroadcast = createMachineBroadcast({
    registry: { events, list: () => [] },
    readHomeRepositories: async () => [],
    broadcast: (frame) => { broadcastTexts.push(JSON.stringify(frame)); },
    alerts,
  });
  const openLink = (machineId: string) => {
    let status = INITIAL_MACHINE_LINK_STATUS;
    return (event: MachineLinkEvent): void => {
      status = nextMachineLinkStatus(status, event);
      const frame: MachineFeedFrame | null = event.type === 'frame-received' ? event.frame : null;
      events.emit('change', { entry: { id: machineId, name: machineId, url: `http://${machineId}.test`, wakeCommand: null, sleepCommand: null, wakeDeadlineSeconds: null, idleSleepMinutes: null }, ...status }, frame);
    };
  };
  const stop = async () => {
    phoneAlerts.stop();
    machineBroadcast.stop();
    manager.destroy();
    await phoneAlerts.idle();
  };
  testContext.after(stop);
  return { alerted, alerts, broadcastTexts, events, manager, phoneAlerts, openLink, stop };
}

const newAlertsPath = (): string => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'machine-alerts-')), 'phone-alerts.json');

test('a second prompt right after the first was answered alerts although a busy neighbour holds the relay, and a flood of prompts alerts once', async (testContext) => {
  const { alerted, manager, openLink } = startHome(testContext, newAlertsPath());
  const send = openLink('node');
  send(summaryFrame(running('lead'), running('neighbour')));
  send(rowsFrame(waiting('lead', 1)));
  await waitFor(() => alerted.length === 1, 'the first prompt alerted', RELAY_DEADLINE_MS);
  manager.acknowledge('remote:node:lead');
  send(rowsFrame({ ...running('neighbour'), taskTitle: 'busy' }));
  for (let turn = 0; turn < 50; turn += 1) {
    send(rowsFrame(running('lead')));
    send(rowsFrame(waiting('lead', turn + 2)));
  }
  assert.equal(alerted.length, 1, 'prompts inside the gap wait for it');
  await waitFor(() => alerted.length > 1, 'the second prompt alerted', RELAY_DEADLINE_MS);
  assert.deepEqual(alerted, ['remote:node:lead', 'remote:node:lead']);
});

test('a saved phone alert outlives a new link while its session still waits, goes once the session is gone, and a row another link listed first stays quiet', async (testContext) => {
  const filePath = newAlertsPath();
  const before = startHome(testContext, filePath);
  const sendBefore = before.openLink('node');
  sendBefore(summaryFrame(running('kept'), running('closed')));
  await waitFor(() => { sendBefore(rowsFrame(waiting('kept', 1), waiting('closed', 2))); return before.alerted.length === 2; }, 'both alerted', RELAY_DEADLINE_MS);
  before.openLink('node')({ type: 'attempt-started' });
  assert.deepEqual(before.phoneAlerts.savedSessionIds(), ['remote:node:kept', 'remote:node:closed'], 'a link that starts over clears nothing');
  await before.stop();

  const after = startHome(testContext, filePath);
  after.openLink('node')(summaryFrame(waiting('kept', 1)));
  assert.deepEqual(after.phoneAlerts.savedSessionIds(), ['remote:node:kept']);
  const sendRenamed = after.openLink('renamed');
  sendRenamed(summaryFrame(waiting('kept', 1)));
  after.events.emit('removed', 'node');
  sendRenamed(rowsFrame({ ...waiting('kept', 1), taskTitle: 'still the same prompt' }));
  await waitFor(() => after.broadcastTexts.some((text) => text.includes('still the same prompt')), 'the row reached the dashboard under its other name', RELAY_DEADLINE_MS);
  assert.deepEqual(after.alerted, []);
});

test('background agents hold the phone through a short link drop and not a lasting one, and a decision from before the link stays quiet when its row is listed late', async (testContext) => {
  let nowMs = 0;
  const { alerted, alerts, openLink } = startHome(testContext, newAlertsPath(), () => nowMs);
  const send = openLink('node');
  const busyRow: SessionSummary = { ...running('lead'), hasActiveAgents: true };
  send({ type: 'frame-received', frame: { type: 'summary', info: INFO, sessions: [busyRow], isPartial: true, latestAlertSequence: 7, alertRunId: FIRST_RUN_ID } });
  send({ type: 'feed-closed', problem: 'dropped', reasonCode: null });
  assert.ok(alerts.hasActiveAgents('remote:node:lead'), 'a short drop keeps the hold');
  nowMs = 60_000;
  assert.ok(!alerts.hasActiveAgents('remote:node:lead'), 'a lasting drop releases it');
  send({ type: 'frame-received', frame: { type: 'summary', info: INFO, sessions: [busyRow], isPartial: true, latestAlertSequence: 7, alertRunId: FIRST_RUN_ID } });
  assert.ok(alerts.hasActiveAgents('remote:node:lead'));
  send({ type: 'feed-closed', problem: 'refused', reasonCode: 'pairing-lost' });
  assert.ok(!alerts.hasActiveAgents('remote:node:lead'), 'a refused link holds nothing');
  send({ type: 'frame-received', frame: { type: 'summary', info: INFO, sessions: [busyRow], isPartial: true, latestAlertSequence: 7, alertRunId: FIRST_RUN_ID } });
  send(rowsFrame(waiting('hidden', 7), waiting('lead', 8)));
  await waitFor(() => alerted.length > 0, 'the new decision alerted', RELAY_DEADLINE_MS);
  assert.deepEqual(alerted, ['remote:node:lead']);
});

test('a session that starts waiting while the link is down alerts once when the same server run returns, and a first link or a restarted machine stays quiet', async (testContext) => {
  const { alerted, openLink } = startHome(testContext, newAlertsPath());
  const send = openLink('node');
  const dropLink = (): void => send({ type: 'feed-closed', problem: 'dropped', reasonCode: null });
  send(summaryOfRun(FIRST_RUN_ID, waiting('from-before-the-link', 1), running('early'), running('late')));
  send(rowsFrame(waiting('early', 2)));
  await waitFor(() => alerted.length === 1, 'the decision before the drop alerted', RELAY_DEADLINE_MS);

  const rowsAfterDrop = [waiting('from-before-the-link', 1), waiting('early', 2), waiting('late', 3)];
  dropLink();
  send(summaryOfRun(FIRST_RUN_ID, ...rowsAfterDrop));
  await waitFor(() => alerted.length === 2, 'the decision made during the drop alerted', RELAY_DEADLINE_MS);
  dropLink();
  send(summaryOfRun(FIRST_RUN_ID, ...rowsAfterDrop));

  dropLink();
  send(summaryOfRun(SECOND_RUN_ID, waiting('early', 1), waiting('late', 9)));
  send(rowsFrame(waiting('early', 10)));
  await waitFor(() => alerted.length > 2, 'the restarted machine alerts for a new decision', RELAY_DEADLINE_MS);
  assert.deepEqual(alerted, ['remote:node:early', 'remote:node:late', 'remote:node:early']);
});
