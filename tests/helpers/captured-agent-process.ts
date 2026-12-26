import { exec } from 'node:child_process';
import { on } from 'node:events';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

import { z } from 'zod';

const FixtureLine = z.object({ type: z.string(), event: z.string().default(''), payload: z.record(z.string(), z.unknown()).default({}) });
const AppServerRequest = z.object({ id: z.number().optional(), method: z.string() });
const CODEX_HOOK_TABLE = /\[\[hooks\.(\w+)\]\]\n(?:matcher = '([^']*)'\n)?\[\[hooks\.\w+\.hooks\]\]\ntype = "command"\ncommand = '([^']*)'/g;
const REWAKE_EXIT_CODE = 2;

const [agent, version, fixturePath, launchLogPath, ...words] = process.argv.slice(2);
const homeFile = (homeVariable: string, relativePath: string): string => path.join(process.env[homeVariable] ?? '', relativePath);
const settingsWord = (): string => words[words.indexOf('--settings') + 1];

function hookTargetsInJson(json: string): string[] {
  const targets: string[] = [];
  JSON.parse(json, (key, value: unknown) => {
    if ((key === 'command' || key === 'url') && typeof value === 'string') targets.push(value);
    return value;
  });
  return targets;
}

function listCodexHooks() {
  const configPath = homeFile('CODEX_HOME', 'config.toml');
  const config = fs.readFileSync(configPath, 'utf8');
  return [...config.matchAll(CODEX_HOOK_TABLE)].map(([, event, matcher, command]) => {
    const currentHash = `sha256:${createHash('sha256').update(JSON.stringify([event, matcher, command])).digest('hex')}`;
    return { eventName: `${event.charAt(0).toLowerCase()}${event.slice(1)}`, matcher: matcher ?? null, command, sourcePath: configPath, currentHash, isTrusted: config.includes(`trusted_hash = "${currentHash}"`) };
  });
}

const INSTALLED_HOOK_TARGETS_BY_AGENT: Record<string, () => string[]> = {
  'claude-code': () => hookTargetsInJson(fs.readFileSync(settingsWord(), 'utf8')),
  codex: () => listCodexHooks().flatMap(({ command, isTrusted }) => (isTrusted ? [command] : [])),
  antigravity: () => [...hookTargetsInJson(fs.readFileSync(homeFile('HOME', '.gemini/config/plugins/glimmervoid/hooks.json'), 'utf8')), ...hookTargetsInJson(settingsWord())],
};

async function runHook(target: string, payload: object): Promise<string> {
  const body = JSON.stringify(payload);
  if (target.startsWith('http:')) {
    await fetch(target, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    return '';
  }
  return new Promise((resolve) => {
    const hookCommand = exec(target, (error, stdout, stderr) => resolve(error?.code === REWAKE_EXIT_CODE ? stderr : stdout));
    hookCommand.stdin?.end(body);
  });
}

async function waitUntilTyped(text: string): Promise<void> {
  for await (const [typed] of on(process.stdin, 'data')) {
    if (String(typed).includes(text)) return;
  }
}

async function replayCapturedConversation(): Promise<void> {
  const capturedHooks = fs.readFileSync(fixturePath, 'utf8').trim().split('\n').map((line) => FixtureLine.parse(JSON.parse(line))).filter(({ type }) => type === 'hook');
  const conversationId = String(capturedHooks.map(({ payload }) => payload.session_id).find(Boolean));
  const isResumed = words.includes(conversationId);
  if (agent === 'claude-code') {
    const transcriptFolder = homeFile('CLAUDE_CONFIG_DIR', 'projects/captured');
    fs.mkdirSync(transcriptFolder, { recursive: true });
    fs.appendFileSync(path.join(transcriptFolder, `${conversationId}.jsonl`), '');
  }
  process.stdin.resume();
  process.stdout.write(`ready${String.fromCharCode(27)}[?25h`);
  const installedTargets = INSTALLED_HOOK_TARGETS_BY_AGENT[agent]();
  const told = [words.at(-1) ?? ''];
  const unwiredEvents: string[] = [];
  const recordLaunch = () => fs.appendFileSync(launchLogPath, `${JSON.stringify({ agent, conversationId, words, told, unwiredEvents })}\n`);
  for (const { event, payload } of capturedHooks) {
    if (event === 'stop' && !isResumed) {
      recordLaunch();
      await waitUntilTyped('finish the turn');
    }
    const firesOnEvent = new RegExp(`(?:/hook/[^/]+/|hook-relay(?:\\.ts)? )${event}(?![\\w-])`, 'i');
    const targets = installedTargets.filter((target) => firesOnEvent.test(target));
    if (targets.length === 0) unwiredEvents.push(event);
    for (const target of targets) told.push(await runHook(target, { ...payload, cwd: process.cwd() }));
  }
  if (isResumed) recordLaunch();
}

async function answerAppServer(): Promise<void> {
  const answerByMethod: Record<string, () => object> = {
    'config/read': () => ({ config: {}, origins: {} }),
    'hooks/list': () => ({ data: [{ hooks: listCodexHooks() }] }),
  };
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method } = AppServerRequest.parse(JSON.parse(line));
    if (id !== undefined) console.log(JSON.stringify({ id, result: answerByMethod[method]?.() ?? {} }));
  }
}

const isAppServer = words.includes('app-server');
const isSession = !isAppServer && words.some((word) => word === '--settings' || word.startsWith('mcp_servers.'));
if (words.includes('--version')) console.log(version);
if (isAppServer) await answerAppServer();
if (isSession) await replayCapturedConversation();
