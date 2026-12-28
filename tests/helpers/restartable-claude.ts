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
process.stdin.on('data', (text) => fs.appendFileSync(path.join(__dirname, 'typed.log'), JSON.stringify({ conversationId, text: String(text) }) + '\\n'));
const finishSignal = path.join(__dirname, 'finish-' + conversationId);
setInterval(() => {
  if (!fs.existsSync(finishSignal)) return;
  fs.renameSync(finishSignal, finishSignal + '.seen');
  console.log('finished alone');
  hook('Stop', { last_assistant_message: 'finished alone' });
}, 100);
(async () => {
  const transcriptFolder = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'restartable');
  fs.mkdirSync(transcriptFolder, { recursive: true });
  if (!prompt.includes('no transcript')) fs.appendFileSync(path.join(transcriptFolder, conversationId + '.jsonl'), '');
  fs.appendFileSync(path.join(__dirname, 'launches.log'), JSON.stringify({ cwd: process.cwd(), conversationId, isResumed: resumedId !== null, prompt, variableNames: Object.keys(process.env) }) + '\\n');
  console.log('restartable claude');
  await hook('SessionStart', { source: resumedId ? 'resume' : 'startup' });
  if (resumedId) return;
  await hook('UserPromptSubmit', { prompt });
  if (prompt.includes('then stop') || fs.existsSync(path.join(__dirname, 'finish-turns'))) await hook('Stop', { last_assistant_message: 'stopped' });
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
  variableNames: string[];
}

interface TypedText {
  conversationId: string;
  text: string;
}

function logReader<Entry>(logPath: string): () => Entry[] {
  return () => (fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').split('\n').slice(0, -1).map((line): Entry => JSON.parse(line)) : []);
}

function installRestartableClaude(binFolder: string): { launches: () => ClaudeLaunch[]; typed: () => TypedText[] } {
  fs.mkdirSync(binFolder, { recursive: true });
  const scriptPath = path.join(binFolder, 'restartable-claude.cjs');
  fs.writeFileSync(scriptPath, RESTARTABLE_CLAUDE);
  fs.writeFileSync(path.join(binFolder, 'claude'), `#!/bin/sh\nexec '${process.execPath}' '${scriptPath}' "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(binFolder, 'claude.cmd'), '@node "%~dp0restartable-claude.cjs" %*\r\n');
  return { launches: logReader<ClaudeLaunch>(path.join(binFolder, 'launches.log')), typed: logReader<TypedText>(path.join(binFolder, 'typed.log')) };
}

export { installRestartableClaude };
