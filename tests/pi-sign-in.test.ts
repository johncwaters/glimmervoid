import './helpers/isolate-home.ts';
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

import { AgentModelCatalog } from '../shared/contracts/agent-models.ts';
import type { AgentAccountStatus } from '../shared/contracts/agent-accounts.ts';
import type { ClientMessage, ServerMessage } from '../shared/contracts/index.ts';
import { dashboardClient, openRecordingSocket, waitForMessage } from './helpers/dashboard-ws.ts';
import { AGENT_DEADLINE_MS, restartableServer } from './helpers/restartable-server.ts';
import { waitFor } from './helpers/wait-for.ts';

const MODEL_LIST_PATH = path.join(import.meta.dirname, 'fixtures', 'agent-models', 'pi-available-models.jsonl');
const SIGN_IN_PAGE = 'https://openrouter.ai/auth?callback_url=http%3A%2F%2F127.0.0.1%3A53682%2Fcallback%2Fpi&code_challenge=stub-challenge&code_challenge_method=S256';
const GOOD_ADDRESS = 'http://127.0.0.1:53682/callback/pi?code=stub-secret-code';
const STUB_KEY = 'stub-secret-openrouter-key';
const SignInRun = z.object({ words: z.array(z.string()) });

const PI_PROGRAM = `
const fs = require('node:fs');
const path = require('node:path');
const words = process.argv.slice(2);
const authFile = path.join(process.env.PI_CODING_AGENT_DIR, 'auth.json');
const isSignedIn = () => fs.existsSync(authFile);
const versionFile = path.join(__dirname, 'version');
if (words[0] === '--version') { console.log(fs.existsSync(versionFile) ? fs.readFileSync(versionFile, 'utf8') : '1.12.0'); process.exit(0); }
if (words[0] === 'auth' && words[1] === 'check') {
  if (isSignedIn() && fs.readFileSync(authFile, 'utf8') === '{') { console.log(JSON.stringify({ status: 'invalid', provider: 'openrouter', reason: 'invalid_state' })); process.exit(2); }
  console.log(JSON.stringify(isSignedIn() ? { status: 'ready' } : { status: 'not_ready', reason: 'credentials_not_configured' }));
  process.exit(isSignedIn() ? 0 : 1);
}
if (words[0] === 'auth' && words[1] === 'login') login();
if (words[words.indexOf('--mode') + 1] === 'rpc') {
  const listed = isSignedIn() ? fs.readFileSync(${JSON.stringify(MODEL_LIST_PATH)}, 'utf8') : JSON.stringify({ type: 'response', command: 'get_available_models', success: true, data: { models: [] } }) + '\\n';
  process.stdout.write(listed, () => process.exit(0));
}

function login() {
  fs.appendFileSync(path.join(__dirname, 'sign-ins.log'), JSON.stringify({ words }) + '\\n');
  if (!process.stdin.isTTY) { console.error('auth login needs a terminal'); process.exit(1); }
  process.stdout.write('Open this URL to sign in:\\r\\n${SIGN_IN_PAGE.slice(0, 60)}');
  setTimeout(() => process.stdout.write('${SIGN_IN_PAGE.slice(60)}\\r\\n\\r\\nComplete sign-in in your browser, or paste the authorization code / redirect URL here: '), 100);
  process.stdin.setRawMode(true);
  let typed = '';
  process.stdin.on('data', (keys) => {
    typed += keys;
    if (!typed.endsWith('\\r')) return;
    if (typed.trim() !== '${GOOD_ADDRESS}') { process.stdout.write('\\r\\nFailed to log in to OpenRouter: ' + (typed.includes('code=offline') ? 'fetch failed' : 'OpenRouter OAuth key exchange failed (HTTP 403)') + '\\r\\n'); setTimeout(() => process.exit(1), 100); return; }
    fs.mkdirSync(path.dirname(authFile), { recursive: true });
    fs.writeFileSync(authFile, JSON.stringify({ openrouter: { type: 'api_key', key: '${STUB_KEY}' } }));
    process.exit(0);
  });
}
`;

function installPi(binFolder: string) {
  fs.mkdirSync(binFolder, { recursive: true });
  const programPath = path.join(binFolder, 'pi-program.cjs');
  fs.writeFileSync(programPath, PI_PROGRAM);
  fs.writeFileSync(path.join(binFolder, 'pi'), `#!/bin/sh\nexec '${process.execPath}' '${programPath}' "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(binFolder, 'pi.cmd'), '@node "%~dp0pi-program.cjs" %*\r\n');
  const signInLog = path.join(binFolder, 'sign-ins.log');
  return {
    setPiVersion: (version: string) => fs.writeFileSync(path.join(binFolder, 'version'), version),
    signInRuns: () => (fs.existsSync(signInLog) ? fs.readFileSync(signInLog, 'utf8').split('\n').slice(0, -1).map((line) => SignInRun.parse(JSON.parse(line)).words) : []),
  };
}

async function dashboardWithSignedOutPi(testContext: TestContext) {
  const { boot, port, folder, setPiVersion, signInRuns } = await restartableServer(testContext, installPi, 'pi');
  await boot();
  const dashboard = await openRecordingSocket<ServerMessage>(await dashboardClient(port()));
  const ask = async <Type extends ServerMessage['type']>(request: ClientMessage, replyType: Type) => {
    const requestId = randomUUID();
    dashboard.ws.send(JSON.stringify({ ...request, requestId }));
    return waitForMessage(dashboard, (frame): frame is Extract<ServerMessage, { type: Type }> => frame.type === replyType && 'requestId' in frame && frame.requestId === requestId, replyType);
  };
  const machineRow = async (): Promise<AgentAccountStatus | undefined> => (await ask({ type: 'get-agent-accounts' }, 'agent-accounts')).accounts.find(({ agent, accountId }) => agent === 'pi' && accountId === null);
  const loginWhen = async (isReached: (login: AgentAccountStatus['login']) => boolean, what: string): Promise<AgentAccountStatus['login']> => {
    await waitFor(async () => { const row = await machineRow(); return row !== undefined && isReached(row.login); }, what, AGENT_DEADLINE_MS);
    return (await machineRow())?.login ?? assert.fail(what);
  };
  const signIn = () => ask({ type: 'agent-account-sign-in', agent: 'pi', accountId: null }, 'agent-accounts-result');
  const signInWaitsForAddress = async () => {
    const reply = await signIn();
    assert.equal(reply.ok, true, reply.error ?? 'the sign-in was refused');
    return loginWhen(({ state, needsPastedCode }) => state === 'connecting' && needsPastedCode, 'the sign-in waits for the page');
  };
  const announcedLogins = () => dashboard.received.flatMap((frame) => (frame.type === 'agent-accounts' ? frame.accounts.filter(({ agent }) => agent === 'pi').map(({ login }) => login) : []));
  const paste = (code: string) => ask({ type: 'agent-account-code', agent: 'pi', accountId: null, code }, 'agent-accounts-result');
  const listedModels = async () => z.object({ agentModels: AgentModelCatalog }).parse((await ask({ type: 'get-settings' }, 'settings')).settings).agentModels.agents.find(({ agent }) => agent === 'pi')?.models ?? [];
  await loginWhen(({ state }) => state === 'signed-out', 'pi reads as signed out');
  return { announcedLogins, ask, folder, listedModels, loginWhen, machineRow, paste, received: dashboard.received, setPiVersion, signIn, signInRuns, signInWaitsForAddress };
}

function writePiLogin(content: string): void {
  const piFolder = process.env.PI_CODING_AGENT_DIR ?? assert.fail('the pi folder is isolated');
  fs.mkdirSync(piFolder, { recursive: true });
  fs.writeFileSync(path.join(piFolder, 'auth.json'), content);
}

function filesHolding(folder: string, secret: string): string[] {
  return fs.readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8').includes(secret))
    .map((entry) => entry.name);
}

test('a pi too old to sign in is refused with the update command, and signs in once updated, a second press joining the first', async (testContext) => {
  const { setPiVersion, signIn, signInRuns, signInWaitsForAddress } = await dashboardWithSignedOutPi(testContext);
  setPiVersion('1.5.0');
  const refusal = await signIn();
  assert.equal(refusal.ok, false);
  assert.match(refusal.error ?? '', /pi 1\.5\.0 is too old.*npm install -g/);
  assert.deepEqual(signInRuns(), []);

  setPiVersion('1.5.1');
  await signInWaitsForAddress();
  assert.equal((await signIn()).ok, true);
  assert.equal(signInRuns().length, 1);
});

test('a signed-out pi signs in from the dashboard and lists its models, and Glimmervoid keeps neither the key nor the pasted address', async (testContext) => {
  const logged: string[] = [];
  for (const method of ['log', 'info', 'warn', 'error'] as const) testContext.mock.method(console, method, (...parts: unknown[]) => { logged.push(parts.map(String).join(' ')); });
  const { announcedLogins, folder, listedModels, loginWhen, paste, received, signInRuns, signInWaitsForAddress } = await dashboardWithSignedOutPi(testContext);
  assert.deepEqual(await listedModels(), []);

  const waiting = await signInWaitsForAddress();
  assert.equal(waiting.verificationUrl, SIGN_IN_PAGE);
  const announcedPages = new Set(announcedLogins().map(({ verificationUrl }) => verificationUrl));
  assert.deepEqual(announcedPages, new Set([null, SIGN_IN_PAGE]), 'a page address is announced only once pi printed all of it');
  assert.deepEqual(signInRuns(), [['auth', 'login', 'openrouter', '--no-browser']]);

  assert.equal((await paste(GOOD_ADDRESS)).ok, true);
  await loginWhen(({ state }) => state === 'signed-in', 'pi reads as signed in');
  await waitFor(async () => (await listedModels()).length > 0, 'the models show up with no further request', AGENT_DEADLINE_MS);

  for (const secret of [STUB_KEY, 'stub-secret-code']) {
    assert.equal(JSON.stringify(received).includes(secret), false, 'no dashboard message carries a secret');
    assert.equal(logged.join('\n').includes(secret), false, 'no log line carries a secret');
    const holders = new Set(filesHolding(folder, secret));
    for (const ownFile of ['auth.json', 'pi-program.cjs']) holders.delete(ownFile);
    assert.deepEqual([...holders], [], 'only pi keeps the key');
  }
});

test('a refused address, a stopped sign-in and an empty paste each leave pi signed out, say so in plain words and can be started again', async (testContext) => {
  const { announcedLogins, ask, loginWhen, paste, signInRuns, signInWaitsForAddress } = await dashboardWithSignedOutPi(testContext);

  await signInWaitsForAddress();
  const emptyPaste = await paste('   ');
  assert.deepEqual([emptyPaste.ok, emptyPaste.error], [false, 'Paste the code the sign-in page showed.']);
  assert.equal((await paste('http://127.0.0.1:53682/callback/pi?code=wrong')).ok, true);
  const refused = await loginWhen(({ state }) => state === 'failed', 'the refused address ends the sign-in');
  assert.equal(refused.reason, 'OpenRouter did not accept that address. Sign in again and paste the whole address the new page ends on.');
  assert.deepEqual(announcedLogins().filter(({ state, reason }) => state === 'connecting' && reason !== null), [], 'nobody is asked to paste again into a sign-in that is ending');

  await signInWaitsForAddress();
  assert.equal((await ask({ type: 'agent-account-cancel', agent: 'pi', accountId: null }, 'agent-accounts-result')).ok, true);
  const stopped = await loginWhen(({ state }) => state === 'signed-out', 'the stopped sign-in leaves pi signed out');
  assert.equal(stopped.reason, null);

  await signInWaitsForAddress();
  assert.equal(signInRuns().length, 3);
});

test('a sign-in that could not reach OpenRouter blames the connection, and a login made in a pi session clears it', async (testContext) => {
  const { loginWhen, machineRow, paste, signInWaitsForAddress } = await dashboardWithSignedOutPi(testContext);
  await signInWaitsForAddress();
  assert.equal((await paste('http://127.0.0.1:53682/callback/pi?code=offline')).ok, true);
  const unreachable = await loginWhen(({ state }) => state === 'failed', 'the unreachable sign-in ends');
  assert.equal(unreachable.reason, 'pi could not reach OpenRouter. Check the connection of this machine and sign in again.');

  writePiLogin(JSON.stringify({ openrouter: { type: 'api_key', key: STUB_KEY } }));
  assert.equal((await machineRow())?.login.state, 'signed-in');
});

test('a pi that cannot read its own settings says so instead of offering no model with no reason', async (testContext) => {
  const { machineRow } = await dashboardWithSignedOutPi(testContext);
  writePiLogin('{');
  const login = (await machineRow())?.login;
  assert.deepEqual([login?.state, login?.reason], ['failed', 'pi cannot read its own settings. Fix auth.json or models.json in the pi folder, then open Add session again.']);
});
