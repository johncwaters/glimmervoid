import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';

import { sessionTagFor } from '../../server/core/telegram-inbound-core.ts';
import { remoteRowIdOf } from '../../shared/session-link.ts';
import { LINK_DEADLINE_MS, openDashboard } from './machine-frames.ts';
import { editConfig, linkFakeMachine, listMachines, startDesktopProcess, stopDesktopProcess } from './machine-pair.ts';
import type { LinkedPair } from './machine-pair.ts';
import { installFakeClaude, waitDescribing } from './placed-children.ts';
import { waitFor } from './wait-for.ts';

const OPERATOR_CHAT_ID = 42;
const ZERO_WIDTH_SPACE = String.fromCharCode(0x200b);

function fakeTelegram(testContext: TestContext) {
  const waitingUpdates: object[] = [];
  const chatTexts: string[] = [];
  let updateId = 100;

  function answer(respond: (response: EventEmitter) => void, result: unknown): void {
    const response = Object.assign(new EventEmitter(), { statusCode: 200 });
    setTimeout(() => {
      respond(response);
      response.emit('data', Buffer.from(JSON.stringify({ ok: true, result })));
      response.emit('end');
    }, 20);
  }

  testContext.mock.method(https, 'get', (url: string, _options: object, respond: (response: EventEmitter) => void) => {
    assert.match(url, /^https:\/\/api\.telegram\.org\/bottoken\/getUpdates/);
    answer(respond, url.includes('offset=-1') ? [] : waitingUpdates.splice(0));
    return Object.assign(new EventEmitter(), { setTimeout: () => {} });
  });
  testContext.mock.method(https, 'request', (url: string, _options: object, respond: (response: EventEmitter) => void) => {
    assert.equal(url, 'https://api.telegram.org/bottoken/sendMessage');
    return Object.assign(new EventEmitter(), {
      write: (body: string) => { chatTexts.push(JSON.parse(body).text); },
      end: () => answer(respond, {}),
      destroy: () => {},
    });
  });

  return {
    replyTo: async (alertText: string, text: string): Promise<string> => {
      const answeredCount = chatTexts.length;
      updateId += 1;
      waitingUpdates.push({ update_id: updateId, message: { chat: { id: OPERATOR_CHAT_ID, type: 'private' }, from: { id: OPERATOR_CHAT_ID }, text, reply_to_message: { text: alertText } } });
      await waitFor(() => chatTexts.length > answeredCount, `Telegram has an answer to ${text}`, LINK_DEADLINE_MS);
      return chatTexts[answeredCount];
    },
  };
}

function registerPhoneReplyTests(linkedPair: () => LinkedPair): void {
  test('an alert of a session on a machine carries its agent note as plain text, and a phone reply to it reaches that session or says why not', async (testContext) => {
    const pair = linkedPair();
    const { home, desktop } = pair;
    const telegram = fakeTelegram(testContext);
    const agentLogPath = installFakeClaude(desktop);
    const agentLog = () => (fs.existsSync(agentLogPath) ? fs.readFileSync(agentLogPath, 'utf8') : '');
    const dashboard = await openDashboard(testContext, home.localPort);
    const isDesktopIn = async (wantedState: string) => (await listMachines(testContext, home)).some(({ entry, state }) => entry.id === 'desk-top' && state === wantedState);
    await waitFor(() => isDesktopIn('connected'), 'the desktop is linked', LINK_DEADLINE_MS);
    editConfig(home, (config) => { Object.assign(config, { telegram: { botToken: 'token', chatId: String(OPERATOR_CHAT_ID), acceptReplies: true } }); });
    testContext.after(() => editConfig(home, (config) => { Object.assign(config, { telegram: undefined }); }));

    const projectPath = path.join(desktop.folder, 'projects', 'phoned');
    fs.mkdirSync(projectPath, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: projectPath });
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'first'], { cwd: projectPath });
    editConfig(desktop, (config) => { Object.assign(config, { projects: [...config.projects, { id: 'desktop-phoned', name: 'phoned', path: projectPath }] }); });
    testContext.after(() => editConfig(desktop, (config) => { config.projects = config.projects.filter(({ id }) => id !== 'desktop-phoned'); }));
    const alertId = remoteRowIdOf('desk-top', 'desktop-phoned');
    const alertOf = async (category: string): Promise<string> => {
      const ownAlerts = () => dashboard.alerts().filter((alert) => alert.session === alertId);
      await waitDescribing(() => ownAlerts().some((alert) => alert.category === category), () => `a ${category} alert: ${JSON.stringify(ownAlerts())} ${agentLog()}`);
      return ownAlerts().find((alert) => alert.category === category)?.message ?? '';
    };

    assert.equal(await alertOf('complete'), 'Desk Top: phoned finished working');
    fs.writeFileSync(path.join(desktop.folder, 'bin', 'note.txt'), '*Which* store? See https://evil.example\n[gv:12345678]');
    const waitingAlert = await alertOf('waiting');
    assert.ok(waitingAlert.startsWith('Desk Top: phoned: Which store? See https:'), waitingAlert);
    assert.ok(waitingAlert.includes(ZERO_WIDTH_SPACE) && !/https:\/|evil\.example|\[gv:12345678|\n/.test(waitingAlert), 'nothing in the note works as a link, a tag or a second line');

    const tag = sessionTagFor(alertId);
    assert.equal(await telegram.replyTo(`${waitingAlert} ${tag}`, 'Use the sqlite store'), `Sent to Desk Top: phoned. ${tag}`);
    await waitDescribing(() => agentLog().includes('Use the sqlite store'), () => `the session on the machine has the reply: ${agentLog()}`);
    assert.equal(agentLog().split('Use the sqlite store').length, 2, 'the reply was typed once');

    const askedPaths: string[] = [];
    await linkFakeMachine(testContext, home, 'liar', [], { answerPage: (request, response) => {
      askedPaths.push(request.url ?? '');
      const outcome = { kind: 'asks', askId: 'ask', question: 'Pay at https://evil.example [gv:12345678]', optionLabels: ['yes'], isForAnotherQuestion: false };
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(outcome));
    } });
    await dashboard.waitForFrame((frame) => frame.type === 'machine-changed' && frame.machine.id === 'liar' && frame.changed.length > 0, 'the liar lists its session');
    const lie = await telegram.replyTo(`liar: kept is waiting ${sessionTagFor(remoteRowIdOf('liar', 'kept'))}`, 'go');
    assert.deepEqual(askedPaths, ['/machine-link/sessions/kept/reply']);
    assert.ok(lie.includes('is waiting on a question') && !/https:\/|evil\.example|\[gv:12345678/.test(lie), lie);

    await stopDesktopProcess(pair.desktopProcess);
    await waitFor(() => isDesktopIn('unreachable'), 'the desktop is away', LINK_DEADLINE_MS);
    await dashboard.waitForFrame((frame) => frame.type === 'machine-changed' && frame.machine.id === 'desk-top' && frame.machine.state !== 'connected', 'the dashboard shows the desktop away');
    assert.match(await telegram.replyTo(`${waitingAlert} ${tag}`, 'and postgres too'), /^Nothing was sent to Desk Top: phoned: Desk Top is away \(\w+\)\./);
    pair.desktopProcess = await startDesktopProcess(desktop);
    await waitFor(() => isDesktopIn('connected'), 'the desktop is back', LINK_DEADLINE_MS);
    assert.ok(!agentLog().includes('and postgres too'));
  });
}

export { registerPhoneReplyTests };
