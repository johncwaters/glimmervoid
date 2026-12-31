import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import test from 'node:test';

import { createTelegramTargets } from '../notifications/channels/telegram.ts';
import { parseInboundUpdate, routeInbound, sessionTagFor } from '../server/core/telegram-inbound-core.ts';
import { crossingOutcomeOf } from '../server/machines/core/reply-crossing-core.ts';
import { listingOf } from '../server/machines/core/session-summary-core.ts';
import { createLinkedSessions } from '../server/machines/linked-sessions.ts';
import { replyToSession } from '../server/session-reply.ts';
import { Session } from '../session/sessions.ts';
import { MachineEntry } from '../shared/contracts/machines.ts';
import type { LinkedMachine, SessionReplyOutcome, SessionReplyRequest, SessionSummary } from '../shared/contracts/machines.ts';
import { remoteRowIdOf } from '../shared/session-link.ts';
import { fakePty } from './helpers/fake-pty.ts';
import { FAKE_ROW } from './helpers/machine-pair.ts';

const TELEGRAM_MAX_CHARS = 4096;

function linkedTo(sessions: SessionSummary[], answerReply: (sessionId: string, reply: SessionReplyRequest) => Promise<SessionReplyOutcome>) {
  const machine: LinkedMachine = { id: 'desk-top', name: 'Desk Top', state: 'connected', reason: null, isPartial: false, canWake: false };
  const askedSessionIds: string[] = [];
  const linked = createLinkedSessions({
    snapshotMessage: () => ({ type: 'machines-snapshot', homeRepositories: [], machines: [{ machine, sessions }] }),
    childMachines: {
      events: undefined as never,
      views: () => [{ entry: MachineEntry.parse({ id: machine.id, name: machine.name, url: 'http://127.0.0.1:1' }), state: machine.state === 'connected' ? 'connected' : 'unreachable', reason: null, info: null, sessions, isPartial: false, problem: null, failedSleep: null }],
      ensureUp: async () => (machine.canWake ? 'its wake command exited with code 3' : null),
      ask: () => Promise.reject(new Error('not asked here')),
      uploadBundle: () => Promise.reject(new Error('not uploaded here')),
      replyToSession: async (_machineId, sessionId, reply) => {
        askedSessionIds.push(sessionId);
        return { kind: 'answered', status: 200, reply: await answerReply(sessionId, reply) };
      },
    },
  });
  const replyTo = (sessionId: string, text: string) => linked.reply({ id: remoteRowIdOf('desk-top', sessionId), name: `Desk Top: ${sessionId}` }, { text, askToken: null });
  return { linked, machine, askedSessionIds, replyTo };
}

test('the first reply to the alert of a question held on a machine answers that question', async () => {
  const session = new Session({ id: 'asker', name: 'asker', path: process.cwd(), holdsQuestionsForParent: true, ptySpawn: () => fakePty(), spawnCommand: { path: process.execPath, kind: 'exe' } });
  const held = session.holdConversationPermission({ tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which store?', options: [{ label: 'sqlite' }, { label: 'postgres' }] }] } }, new AbortController().signal);
  assert.ok(held);
  const { sessions } = listingOf([session], { lastWorkedAtOf: () => null, repositoryKeyOf: () => null, alertOf: () => null });
  const { linked } = linkedTo(sessions, async (_sessionId, reply) => crossingOutcomeOf(replyToSession(session, reply)));
  const alerts: string[] = [];
  const [telegram] = createTelegramTargets({
    getConfig: () => ({ botToken: 'token', chatId: '42', acceptReplies: true }),
    getHeldAskId: linked.heldAskIdOf,
    send: async (text) => { alerts.push(text); return { ok: true, error: null }; },
    recordOutcome: () => {},
  })();
  const alertId = remoteRowIdOf('desk-top', 'asker');
  await telegram?.send([{ sessionId: alertId, category: 'waiting', message: 'Desk Top: asker is waiting', raisedAtMs: 0, hasReachedPhone: false, sends: null }]);
  const update = parseInboundUpdate({ update_id: 1, message: { chat: { id: 42, type: 'private' }, from: { id: 42 }, text: 'sqlite', reply_to_message: { text: alerts[0] } } }, '42');
  assert.ok(update?.message);
  const route = routeInbound(update.message, linked.list(), []);
  assert.ok(route.kind === 'session');
  assert.equal(await linked.reply(route.session, route.reply), `Answered Desk Top: asker: sqlite ${sessionTagFor(alertId)}`);
  session.destroy();
});

test('a reply a machine never answers holds up no other session, and what queues behind it ends at the deadline or at once when the machine is away', async (testContext) => {
  testContext.mock.timers.enable({ apis: ['setTimeout'] });
  const { machine, askedSessionIds, replyTo } = linkedTo([], (sessionId) => (sessionId === 'stuck' ? new Promise(() => {}) : Promise.resolve({ kind: 'sent' })));
  replyTo('stuck', 'first').catch(assert.fail);
  assert.match(await replyTo('other', 'go'), /^Sent to Desk Top: other\./);
  const queued = replyTo('stuck', 'second');
  testContext.mock.timers.tick(15_000);
  assert.match(await queued, /so this one was not sent/);
  Object.assign(machine, { state: 'unreachable' });
  assert.match(await replyTo('stuck', 'third'), /^Nothing was sent to Desk Top: stuck: Desk Top is away/);
  Object.assign(machine, { canWake: true });
  assert.match(await replyTo('stuck', 'fourth'), /^Nothing was sent to Desk Top: stuck: .*did not wake, because its wake command exited with code 3/);
  assert.deepEqual(askedSessionIds, ['stuck', 'other']);
});

test('the longest question a machine may send still fits one Telegram message with its tag', async () => {
  const outcome: SessionReplyOutcome = { kind: 'asks', askId: 'ask', question: '/'.repeat(300), optionLabels: Array.from({ length: 10 }, () => '/'.repeat(200)), isForAnotherQuestion: true };
  const { linked } = linkedTo([{ ...FAKE_ROW, name: '/'.repeat(64) }], async () => outcome);
  const [row] = linked.list();
  const text = await linked.reply(row, { text: 'go', askToken: null });
  assert.ok(text.length <= TELEGRAM_MAX_CHARS && text.endsWith(sessionTagFor(row.id, 'ask')), `${text.length} characters`);
});
