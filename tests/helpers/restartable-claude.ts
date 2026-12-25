import fs from 'node:fs';
import path from 'node:path';

const RESTARTABLE_CLAUDE = `
const fs = require('node:fs');
const path = require('node:path');
const words = process.argv.slice(2);
if (!words.includes('--settings')) { console.log('2.1.0 (Claude Code)'); process.exit(0); }
const settingsText = fs.readFileSync(words[words.indexOf('--settings') + 1], 'utf8');
const hookBase = /http:[^' ]*\\/hook\\/[^' ]*\\/sessionstart[?]t=[\\w-]+/.exec(settingsText)[0].replace('/sessionstart', '');
const resumedId = words.includes('--resume') ? words[words.indexOf('--resume') + 1] : null;
if (resumedId && fs.existsSync(path.join(__dirname, 'refuse-resume'))) process.exit(1);
const conversationId = resumedId ?? require('node:crypto').randomUUID();
const prompt = words.includes('--') ? words.at(-1) : '';
const call = async (base, leaf, body) => {
  const url = new URL(base);
  url.pathname = url.pathname.replace(/\\/$/, '') + '/' + leaf;
  const reply = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + url.searchParams.get('t') }, body: JSON.stringify(body) });
  return reply.text();
};
const hook = (event, payload) => call(hookBase, event.toLowerCase(), { session_id: conversationId, hook_event_name: event, ...payload });
process.stdin.setRawMode?.(true);
process.stdin.resume();
setInterval(() => {}, 1000);
(async () => {
  const transcriptFolder = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'restartable');
  fs.mkdirSync(transcriptFolder, { recursive: true });
  if (!prompt.includes('no transcript')) fs.appendFileSync(path.join(transcriptFolder, conversationId + '.jsonl'), '');
  fs.appendFileSync(path.join(__dirname, 'launches.log'), JSON.stringify({ cwd: process.cwd(), conversationId, isResumed: resumedId !== null, prompt }) + '\\n');
  console.log('restartable claude');
  await hook('SessionStart', { source: resumedId ? 'resume' : 'startup' });
  if (resumedId) return;
  await hook('UserPromptSubmit', { prompt });
  if (prompt.includes('then stop')) await hook('Stop', { last_assistant_message: 'stopped' });
  if (!prompt.includes('then quit')) return;
  await call(process.env.GLIMMERVOID_AGENT_URL, 'send', { words: ['final report'] });
  process.exit(0);
})();
`;

interface ClaudeLaunch {
  cwd: string;
  conversationId: string;
  isResumed: boolean;
  prompt: string;
}

function installRestartableClaude(binFolder: string): () => ClaudeLaunch[] {
  fs.mkdirSync(binFolder, { recursive: true });
  const scriptPath = path.join(binFolder, 'restartable-claude.cjs');
  fs.writeFileSync(scriptPath, RESTARTABLE_CLAUDE);
  fs.writeFileSync(path.join(binFolder, 'claude'), `#!/bin/sh\nexec '${process.execPath}' '${scriptPath}' "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(binFolder, 'claude.cmd'), '@node "%~dp0restartable-claude.cjs" %*\r\n');
  const launchLogPath = path.join(binFolder, 'launches.log');
  return () => (fs.existsSync(launchLogPath) ? fs.readFileSync(launchLogPath, 'utf8').trim().split('\n').map((line): ClaudeLaunch => JSON.parse(line)) : []);
}

export { installRestartableClaude };
