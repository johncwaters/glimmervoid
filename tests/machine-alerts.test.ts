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

const INFO = { protocol: MACHINE_LINK_PROTOCOL_VERSION, name: 'node', build: '1.0.0+fake', liveSessionCount: 1, memoryAvailableMb: null, nextSessionWakeAt: null };
const waiting = (id: string): SessionSummary => ({ ...FAKE_ROW, id, name: id, state: 'WAITING', needsOperator: true });
const running = (id: string): SessionSummary => ({ ...FAKE_ROW, id, name: id, state: 'RUNNING', needsOperator: false });
const rowsFrame = (...changed: SessionSummary[]): MachineLinkEvent => ({ type: 'frame-received', frame: { type: 'rows', changed, removedIds: [] } });
const summaryFrame = (...sessions: SessionSummary[]): MachineLinkEvent => ({ type: 'frame-received', frame: { type: 'summary', info: INFO, sessions, isPartial: false } });

function startHome(testContext: TestContext, filePath: string) {
  const phoneAlerts = createPhoneAlerts({ filePath, targets: () => [] });
  const manager = new NotificationManager({ phoneAlerts });
  const alerted: string[] = [];
  const broadcastTexts: string[] = [];
  manager.registerChannel('web', (session) => { alerted.push(session); });
  const events: MachineRegistry['events'] = new EventEmitter();
  const machineBroadcast = createMachineBroadcast({
    registry: { events, list: () => [] },
    readHomeRepositories: async () => [],
    broadcast: (frame) => { broadcastTexts.push(JSON.stringify(frame)); },
    alerts: createMachineAlerts({ notifications: () => manager, isHomeSession: () => false }),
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
  return { alerted, broadcastTexts, events, manager, phoneAlerts, openLink, stop };
}

const newAlertsPath = (): string => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'machine-alerts-')), 'phone-alerts.json');

test('a second prompt right after the first was answered alerts although a busy neighbour holds the relay, and a flood of prompts alerts once', async (testContext) => {
  const { alerted, manager, openLink } = startHome(testContext, newAlertsPath());
  const send = openLink('node');
  send(summaryFrame(running('lead'), running('neighbour')));
  send(rowsFrame(waiting('lead')));
  await waitFor(() => alerted.length === 1, 'the first prompt alerted');
  manager.acknowledge('remote:node:lead');
  send(rowsFrame({ ...running('neighbour'), taskTitle: 'busy' }));
  for (let turn = 0; turn < 50; turn += 1) {
    send(rowsFrame(running('lead')));
    send(rowsFrame(waiting('lead')));
  }
  assert.equal(alerted.length, 1, 'prompts inside the gap wait for it');
  await waitFor(() => alerted.length > 1, 'the second prompt alerted');
  assert.deepEqual(alerted, ['remote:node:lead', 'remote:node:lead']);
});

test('a saved phone alert outlives a new link while its session still waits, goes once the session is gone, and a row another link listed first stays quiet', async (testContext) => {
  const filePath = newAlertsPath();
  const before = startHome(testContext, filePath);
  const sendBefore = before.openLink('node');
  sendBefore(summaryFrame(running('kept'), running('closed')));
  await waitFor(() => { sendBefore(rowsFrame(waiting('kept'), waiting('closed'))); return before.alerted.length === 2; }, 'both alerted');
  before.openLink('node')({ type: 'attempt-started' });
  assert.deepEqual(before.phoneAlerts.savedSessionIds(), ['remote:node:kept', 'remote:node:closed'], 'a link that starts over clears nothing');
  await before.stop();

  const after = startHome(testContext, filePath);
  after.openLink('node')(summaryFrame(waiting('kept')));
  assert.deepEqual(after.phoneAlerts.savedSessionIds(), ['remote:node:kept']);
  const sendRenamed = after.openLink('renamed');
  sendRenamed(summaryFrame(waiting('kept')));
  after.events.emit('removed', 'node');
  sendRenamed(rowsFrame({ ...waiting('kept'), taskTitle: 'still the same prompt' }));
  await waitFor(() => after.broadcastTexts.some((text) => text.includes('still the same prompt')), 'the row reached the dashboard under its other name');
  assert.deepEqual(after.alerted, []);
});
