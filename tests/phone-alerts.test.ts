import './helpers/isolate-home.ts';
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createTelegramTargets } from '../notifications/channels/telegram.ts';
import { NotificationManager } from '../notifications/notification-manager.ts';
import { createPhoneAlerts } from '../notifications/phone-alerts.ts';
import type { PhoneSendOutcome, PhoneTarget } from '../notifications/phone-alerts.ts';
import { sendTelegramMessage } from '../server/telegram-transport.ts';

const MINUTE_MS = 60_000;
const START_MS = 1_800_000_000_000;

function openState(context: TestContext) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-alerts-'));
  context.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  return path.join(stateDir, 'phone-alerts.json');
}

function fakePhone(id: string, role?: PhoneTarget['role']) {
  const phone = { sent: [] as string[], outcome: { kind: 'delivered' } as PhoneSendOutcome };
  const target: PhoneTarget = {
    id,
    role,
    rateLimitKey: id,
    groupWindowMs: 0,
    nextBatchOf: (alerts) => alerts.slice(0, 1),
    send: async ([alert]) => {
      phone.sent.push(alert?.message ?? '');
      return phone.outcome;
    },
  };
  return { phone, target };
}

function startServer(filePath: string, targets: PhoneTarget[]) {
  const phoneAlerts = createPhoneAlerts({ filePath, targets: () => targets, warn: () => {} });
  const manager = new NotificationManager({ phoneAlerts });
  const shutDown = async () => {
    manager.destroy();
    phoneAlerts.stop();
    manager.acknowledge('s1');
    await phoneAlerts.idle();
  };
  return { phoneAlerts, manager, shutDown };
}

async function passMinutes(context: TestContext, minutes: number) {
  for (let step = 0; step < minutes * 6; step += 1) {
    context.mock.timers.tick(MINUTE_MS / 6);
    await new Promise((resolve) => { setImmediate(resolve); });
  }
}

test('an alert raised before a restart still reaches every phone once, and waits for a phone that appears later', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START_MS });
  const filePath = openState(context);
  const [first, second] = [fakePhone('telegram'), fakePhone('push:1')];
  const targets: PhoneTarget[] = [];
  const beforeRestart = startServer(filePath, targets);
  beforeRestart.manager.trigger('s1', 'waiting', 'fixer needs you');
  await passMinutes(context, 3);
  await beforeRestart.shutDown();

  await passMinutes(context, 10);
  const afterRestart = startServer(filePath, targets);
  afterRestart.phoneAlerts.noteOperatorActivity();
  await passMinutes(context, 20);
  targets.push(first.target, second.target);
  afterRestart.phoneAlerts.retryRefused();
  await passMinutes(context, 60);
  await afterRestart.shutDown();

  assert.deepEqual(first.phone.sent, ['fixer needs you']);
  assert.deepEqual(second.phone.sent, ['fixer needs you']);
});

test('answering a session drops its pings still queued for every phone, also after a restart', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START_MS });
  const filePath = openState(context);
  const phones = [fakePhone('telegram'), fakePhone('push:1')];
  for (const { phone } of phones) phone.outcome = { kind: 'retry' };
  const beforeRestart = startServer(filePath, phones.map(({ target }) => target));
  beforeRestart.manager.trigger('s1', 'waiting', 'old question');
  beforeRestart.manager.trigger('s2', 'waiting', 'still open');
  await passMinutes(context, 8);
  await beforeRestart.shutDown();

  const afterRestart = startServer(filePath, phones.map(({ target }) => target));
  afterRestart.manager.acknowledge('s1');
  for (const { phone } of phones) Object.assign(phone, { sent: [], outcome: { kind: 'delivered' } });
  await passMinutes(context, 10);
  await afterRestart.shutDown();

  for (const { phone } of phones) assert.deepEqual(phone.sent, ['still open']);
});

test('a refused ping waits for a settings change and a rate limit waits the time Telegram names', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START_MS });
  const { phone, target } = fakePhone('telegram');
  const { phoneAlerts, manager, shutDown } = startServer(openState(context), [target]);
  phone.outcome = { kind: 'refused' };
  manager.trigger('s1', 'complete', 'fixer finished');
  await passMinutes(context, 60);
  assert.equal(phone.sent.length, 1);

  phone.outcome = { kind: 'retry', retryAfterMs: 5 * MINUTE_MS };
  phoneAlerts.retryRefused();
  await passMinutes(context, 4);
  assert.equal(phone.sent.length, 2);

  phone.outcome = { kind: 'delivered' };
  await passMinutes(context, 60);
  assert.equal(phone.sent.length, 3);

  const sendsWithOldToken = [(): void => {}];
  const deliver = target.send;
  target.send = () => new Promise((resolve) => { sendsWithOldToken.push(() => resolve({ kind: 'refused' })); });
  manager.trigger('s2', 'waiting', 'fixer needs you');
  await passMinutes(context, 6);
  target.send = deliver;
  phoneAlerts.retryRefused();
  for (const answer of sendsWithOldToken) answer();
  await passMinutes(context, 1);
  await shutDown();
  assert.equal(phone.sent.length, 4, 'a refusal of the old settings does not use up the retry the save asked for');
});

test('Telegram sends only what no phone push can deliver, so one alert pings once', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START_MS });
  const telegram = fakePhone('telegram', 'phone-push-fallback');
  const phonePush = fakePhone('push:phone', 'phone-push');
  const laptopPush = fakePhone('push:laptop');
  const targets = [telegram.target, phonePush.target, laptopPush.target];
  const { manager, shutDown } = startServer(openState(context), targets);

  manager.trigger('s1', 'waiting', 'push works');
  await passMinutes(context, 60);
  phonePush.phone.outcome = { kind: 'retry' };
  manager.trigger('s2', 'waiting', 'push is down');
  await passMinutes(context, 60);
  telegram.phone.outcome = { kind: 'delivered', isUnconfirmed: true };
  manager.trigger('s5', 'waiting', 'both are down');
  await passMinutes(context, 5.5);
  phonePush.phone.outcome = { kind: 'delivered' };
  await passMinutes(context, 60);
  telegram.phone.outcome = { kind: 'delivered' };
  phonePush.phone.outcome = { kind: 'refused' };
  manager.trigger('s3', 'waiting', 'push is refused');
  await passMinutes(context, 60);
  targets.splice(1, 1);
  manager.trigger('s4', 'waiting', 'only the laptop has push');
  await passMinutes(context, 60);
  await shutDown();

  assert.deepEqual(phonePush.phone.sent, ['push works', 'push is down', 'both are down', 'both are down', 'push is refused']);
  assert.deepEqual(telegram.phone.sent, ['push is down', 'both are down', 'push is refused', 'only the laptop has push']);
  assert.deepEqual(laptopPush.phone.sent, ['push works', 'push is down', 'both are down', 'push is refused', 'only the laptop has push']);
});

const SEND_TIMEOUT_MS = 100;
const RETRY_INTERVAL_MS = 50;

function telegramAlertsTo(filePath: string, apiBaseUrl: string) {
  const targets = createTelegramTargets({
    getConfig: () => ({ botToken: 'token', chatId: 'chat', acceptReplies: true }),
    getHeldAskId: () => null,
    send: (text) => sendTelegramMessage({ botToken: 'token', chatId: 'chat', text, apiBaseUrl, timeoutMs: SEND_TIMEOUT_MS }),
    recordOutcome: () => {},
  });
  return createPhoneAlerts({
    filePath,
    targets: () => targets().map((target) => ({ ...target, groupWindowMs: 0 })),
    phoneEscalationMs: RETRY_INTERVAL_MS,
    retryIntervalMs: RETRY_INTERVAL_MS,
    warn: () => {},
  });
}

function waitMs(delayMs: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, delayMs); });
}

async function listen(context: TestContext, server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  context.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test('a ping Telegram received but answered late is sent once, and one that never reached Telegram stays saved', async (context) => {
  let receivedRequestCount = 0;
  const slowTelegram = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      receivedRequestCount += 1;
      setTimeout(() => { response.end('{"ok":true}'); }, SEND_TIMEOUT_MS * 4);
    });
  });
  const answeredLatePath = openState(context);
  const answeredLate = telegramAlertsTo(answeredLatePath, await listen(context, slowTelegram));
  const unreachablePath = openState(context);
  const unreachable = telegramAlertsTo(unreachablePath, 'http://127.0.0.1:9');
  context.after(() => { answeredLate.stop(); unreachable.stop(); });

  answeredLate.raise('s1', 'waiting', 'fixer needs you');
  unreachable.raise('s1', 'waiting', 'fixer needs you');
  await waitMs(SEND_TIMEOUT_MS + RETRY_INTERVAL_MS * 8);
  await Promise.all([answeredLate.idle(), unreachable.idle()]);

  assert.equal(receivedRequestCount, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(answeredLatePath, 'utf8')).alerts, []);
  assert.equal(JSON.parse(fs.readFileSync(unreachablePath, 'utf8')).alerts.length, 1);
});
