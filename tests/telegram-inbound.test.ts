import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Session } from '../session/sessions.ts';
import { fakePty } from './helpers/fake-pty.ts';
import { createTelegramInbound } from '../server/telegram-inbound.ts';
import { sessionTagFor } from '../server/core/telegram-inbound-core.ts';
import { createTelegramTargets } from '../notifications/channels/telegram.ts';

function replyUpdate(updateId: number, chat: { id: number; type: string }, senderId: number, text: string, repliedTo: string) {
  return { update_id: updateId, message: { chat, from: { id: senderId }, text, reply_to_message: { text: repliedTo } } };
}

test('a Telegram reply reaches only the tagged session, among sessions whose ids share a prefix, and only from the operator in their private chat', async () => {
  const [bystander, session] = ['1f0c2d3e', '9a8b7c6d'].map((uuidStart) => new Session({ id: `agent-spawn-${uuidStart}-0000-4000-8000-000000000000`, name: 'fixer', path: process.cwd(), ptySpawn: () => fakePty(), spawnCommand: { path: process.execPath, kind: 'exe' } }));
  const deliveredTexts: string[] = [];
  session.deliver = (text) => { deliveredTexts.push(text); return { ok: true, kind: 'pasted' }; };
  bystander.deliver = (text) => { deliveredTexts.push(`bystander: ${text}`); return { ok: true, kind: 'pasted' }; };
  const alert = `fixer needs attention ${sessionTagFor(session.id)}`;
  const operatorChat = { id: 42, type: 'private' };
  const groupChat = { id: 42, type: 'group' };
  const pages: unknown[][] = [[], [
    replyUpdate(10, { id: 999, type: 'private' }, 999, 'rm -rf everything', alert),
    replyUpdate(11, groupChat, 777, 'approve everything', alert),
    replyUpdate(12, groupChat, 42, 'approve from the group', alert),
    replyUpdate(13, operatorChat, 42, 'ship it', alert),
  ]];
  const offsets: number[] = [];
  const chatReplies: string[] = [];
  let finishPolling = () => {};
  const polledTwice = new Promise<void>((resolve) => { finishPolling = resolve; });
  const inbound = createTelegramInbound({
    readConfig: () => ({ botToken: 'token', chatId: '42', isAcceptingReplies: true }),
    liveSessions: () => [bystander, session],
    replyInChat: (text) => { chatReplies.push(text); },
    onLastingRefusal: () => {},
    logger: console,
    fetchUpdates: async (_token, { offset }) => {
      offsets.push(offset);
      const page = pages.shift();
      if (page) return page;
      finishPolling();
      return new Promise(() => {});
    },
  });
  inbound.start();
  await polledTwice;
  inbound.stop();
  assert.deepEqual(offsets, [-1, 0, 14]);
  assert.deepEqual(deliveredTexts, ['ship it']);
  assert.deepEqual(chatReplies, [`Sent to fixer. ${sessionTagFor(session.id)}`]);
  session.destroy();
  bystander.destroy();
});

test('a Telegram reply answers only the question its alert or prompt was sent for, and is never typed while a question is held', async () => {
  const session = new Session({ id: 'abcdef12-0000-4000-8000-000000000001', name: 'fixer', path: process.cwd(), holdsQuestionsForParent: true, ptySpawn: () => fakePty(), spawnCommand: { path: process.execPath, kind: 'exe' } });
  const deliveredTexts: string[] = [];
  session.deliver = (text) => { deliveredTexts.push(text); return { ok: true, kind: 'pasted' }; };
  const questions = [{ question: 'Which store?', options: [{ label: 'sqlite' }, { label: 'postgres' }] }];
  const payload = { tool_name: 'AskUserQuestion', tool_input: { questions } };
  const replacedAsk = new AbortController();
  const replaced = session.holdConversationPermission(payload, replacedAsk.signal);
  assert.ok(replaced);
  const alerts: string[] = [];
  const [telegram] = createTelegramTargets({
    getConfig: () => ({ botToken: 'token', chatId: '42', acceptReplies: true }),
    getHeldAskId: () => session._conversationApproval?.requestId ?? null,
    send: async (text) => { alerts.push(text); return { ok: true, error: null }; },
    recordOutcome: () => {},
  })();
  await telegram?.send([{ sessionId: session.id, category: 'input', message: 'fixer is waiting on a question', raisedAtMs: 0, hasReachedPhone: false, sends: null }]);
  const [replacedAlert] = alerts;
  assert.ok(replacedAlert);
  replacedAsk.abort();
  assert.equal(await replaced, null);
  const held = session.holdConversationPermission(payload, new AbortController().signal);
  assert.ok(held);
  const heldAskId = session._conversationApproval?.requestId;
  const operatorChat = { id: 42, type: 'private' };
  const chatReplies: string[] = [];
  const steps: (() => unknown[])[] = [
    () => [],
    () => [
      replyUpdate(20, operatorChat, 42, '1', replacedAlert),
      replyUpdate(21, operatorChat, 42, 'sqlite', `fixer finished ${sessionTagFor(session.id)}`),
    ],
    () => [replyUpdate(22, operatorChat, 42, '2', chatReplies.at(-1) ?? '')],
  ];
  let finishPolling = () => {};
  const polledThrough = new Promise<void>((resolve) => { finishPolling = resolve; });
  const inbound = createTelegramInbound({
    readConfig: () => ({ botToken: 'token', chatId: '42', isAcceptingReplies: true }),
    liveSessions: () => [session],
    replyInChat: (text) => { chatReplies.push(text); },
    onLastingRefusal: () => {},
    logger: console,
    fetchUpdates: async () => {
      const step = steps.shift();
      if (step) return step();
      finishPolling();
      return new Promise(() => {});
    },
  });
  inbound.start();
  await polledThrough;
  inbound.stop();
  assert.deepEqual(deliveredTexts, []);
  assert.equal(chatReplies.length, 3);
  assert.ok(chatReplies.slice(0, 2).every((reply) => reply.includes(`${sessionTagFor(session.id, heldAskId)}`) && reply.includes('Which store?')));
  assert.equal(chatReplies[2], `Answered fixer: postgres ${sessionTagFor(session.id)}`);
  assert.deepEqual(await held, {
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest',
      decision: { behavior: 'allow', updatedInput: { questions, answers: { 'Which store?': 'postgres' } } },
    },
  });
  session.destroy();
});
