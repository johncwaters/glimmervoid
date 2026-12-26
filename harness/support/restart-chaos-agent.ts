import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

import { RESUME_NOTE_HOOK_EVENT, ResumeNoteHookResponse } from '../../shared/contracts/refocus.ts';
import { AgentReadReply } from '../../shared/contracts/session.ts';
import { ORDER_PREFIX, reportOf } from './restart-chaos-core.ts';
import type { AgentStep } from './restart-chaos-core.ts';

const TranscriptEntry = z.object({ order: z.string().optional(), reported: z.string().optional() });
const SendReply = z.object({ ok: z.boolean() });

const words = process.argv.slice(2);
const PASTE_MARKERS = new RegExp(`${String.fromCharCode(27)}\\[20[01]~`, 'g');

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (value === undefined) throw new Error(`${name} is not set`);
  return value;
}

async function postTo(base: string, leaf: string, body: object): Promise<string> {
  const url = new URL(base);
  url.pathname = `${url.pathname.replace(/\/$/, '')}/${leaf}`;
  const reply = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${url.searchParams.get('t')}` }, body: JSON.stringify(body) });
  return reply.text();
}

function hookBaseOf(settingsPath: string): string {
  const sessionStartUrl = /http:[^' ]*\/hook\/[^' ]*\/sessionstart[?]t=[\w-]+/.exec(fs.readFileSync(settingsPath, 'utf8'))?.[0];
  if (sessionStartUrl === undefined) throw new Error('the settings name no SessionStart hook');
  return sessionStartUrl.replace('/sessionstart', '');
}

function openConversation(resumedId: string | null) {
  const conversationId = resumedId ?? randomUUID();
  const transcriptFolder = path.join(requiredEnvironment('CLAUDE_CONFIG_DIR'), 'projects', 'restart-chaos');
  const transcriptPath = path.join(transcriptFolder, `${conversationId}.jsonl`);
  fs.mkdirSync(transcriptFolder, { recursive: true });
  const remember = (entry: { order: string } | { reported: string } | { prompt: string }) => fs.appendFileSync(transcriptPath, `${JSON.stringify(entry)}\n`);
  const ordersLeft = (): string[] => {
    if (!fs.existsSync(transcriptPath)) return [];
    const entries = fs.readFileSync(transcriptPath, 'utf8').split('\n').filter((line) => line !== '').map((line) => TranscriptEntry.parse(JSON.parse(line)));
    const reported = new Set(entries.map((entry) => entry.reported));
    return entries.flatMap(({ order }) => (order === undefined || reported.has(order) ? [] : [order]));
  };
  return { conversationId, remember, ordersLeft };
}

function runAgent(): void {
  const agentUrl = requiredEnvironment('GLIMMERVOID_AGENT_URL');
  const logPath = requiredEnvironment('RESTART_CHAOS_LOG');
  const sessionId = new URL(agentUrl).pathname.split('/').at(-1) ?? '';
  const isResumed = words.includes('--resume');
  const { conversationId, remember, ordersLeft } = openConversation(isResumed ? words[words.indexOf('--resume') + 1] : null);
  const launchPrompt = words.includes('--') ? words.at(-1) ?? '' : '';
  const hookBase = hookBaseOf(words[words.indexOf('--settings') + 1]);
  const note = (step: AgentStep['step'], text: string) => fs.appendFileSync(logPath, `${JSON.stringify({ sessionId, conversationId, step, text, pid: process.pid } satisfies AgentStep)}\n`);
  const hook = (event: string, payload: object = {}) => postTo(hookBase, event.toLowerCase(), { session_id: conversationId, hook_event_name: event, ...payload });

  const readMessages = async (): Promise<void> => {
    const { channels } = AgentReadReply.parse(JSON.parse(await postTo(agentUrl, 'read', {})));
    for (const text of channels.flatMap(({ entries }) => entries.map((entry) => entry.text))) {
      if (text.startsWith(ORDER_PREFIX)) remember({ order: text });
      note('read', text);
    }
  };
  const reportOrders = async (): Promise<void> => {
    for (const order of ordersLeft()) {
      note('reporting', reportOf(order));
      const { ok } = SendReply.parse(JSON.parse(await postTo(agentUrl, 'send', { words: [reportOf(order)] })));
      if (!ok) continue;
      remember({ reported: order });
      note('reported', reportOf(order));
    }
  };
  const takeTurn = async (prompt: string): Promise<void> => {
    remember({ prompt });
    note('prompted', prompt);
    await hook('UserPromptSubmit', { prompt });
    await readMessages();
    await reportOrders();
    await hook('Stop', { last_assistant_message: 'done' });
    note('stopped', '');
  };

  let turns = Promise.resolve();
  const queueWork = (work: () => Promise<unknown>) => { turns = turns.then(work).then(() => {}, (error: unknown) => note('failed', String(error))); };
  process.stdin.setRawMode?.(true);
  let draft = '';
  process.stdin.on('data', (typed) => {
    const [firstLine, ...laterLines] = `${draft}${String(typed)}`.replaceAll(PASTE_MARKERS, '').split('\r');
    draft = laterLines.at(-1) ?? firstLine;
    for (const line of [firstLine, ...laterLines].slice(0, -1)) if (line.includes('Glimmervoid')) queueWork(() => takeTurn(line));
  });

  note('launched', agentUrl);
  console.log('restart chaos agent');
  queueWork(async () => {
    await hook('SessionStart', { source: isResumed ? 'resume' : 'startup' });
    const resumeNote = isResumed ? ResumeNoteHookResponse.safeParse(JSON.parse(await hook(RESUME_NOTE_HOOK_EVENT) || '{}')).data?.resumeNote ?? '' : '';
    const openingPrompt = launchPrompt === '' ? resumeNote : launchPrompt;
    if (openingPrompt !== '') await takeTurn(openingPrompt);
  });
}

if (!words.includes('--settings')) console.log('2.1.0 (Claude Code)');
if (words.includes('--settings')) runAgent();
