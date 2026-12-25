import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { accessSync, constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileAsync, spawn } from '../server/child-process-safe.ts';
import { parseSshPublicKey } from '../server/core/ssh-signing-core.ts';
import { parseRawCommitLog } from '../shared/git-text.ts';
import { createSshSigner, installCommitSigningShim, installGhShim, installGitCredentialShim } from '../server/ssh-signing.ts';
import { createBackendSessionRuntime } from '../server/backend/backend-session-runtime.ts';
import { createConfigStore } from '../server/config-store.ts';
import http from 'node:http';
import { HOST_SIGNING_NOTE_TEXT } from '../server/core/commit-signing-core.ts';
import { createCommitSigning, createHostSigningKeyStore, followingGithubConnection } from '../server/commit-signing.ts';
import type { GithubConnection } from '../shared/contracts/watcher-link.ts';
import { createAgentIngressApp } from '../server/backend/backend-http.ts';
import { HookRouter } from '../detection/hook-source.ts';
import { Session } from '../session/sessions.ts';
import { fakePty } from './helpers/fake-pty.ts';
import { boundPort, closeServer, listenOnLoopback } from './helpers/http-server.ts';
import { buildSrtSettings } from '../server/sandbox/core/sandbox-policy-core.ts';
import { HOST_SIGNING_KEY_FOLDER_NAME } from '../server/core/glimmervoid-state-core.ts';
import { glimmervoidStatePath, glimmervoidStateRootOf, prepareConfigFolder, secretPathsOf } from '../server/glimmervoid-state.ts';
import { CREDITED_REVIEW_NOTE, withAutomatedNote } from '../server/core/gh-footer-core.ts';
import { runGhPostCli } from '../server/gh-post-cli.ts';

const UNIX_SOCKET_PATH_MAX_BYTES = process.platform === 'darwin' ? 103 : 107;
const SOCKET_WAIT_LIMIT_MS = 10_000;
const AGENT_SOCKET_PATH_TEMPLATE = path.join(os.tmpdir(), 'gv-sign-wait-XXXXXX', 'auth-agent1', 'listener.sock');

function isExecutableFile(candidatePath: string): boolean {
  try {
    accessSync(candidatePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function forwardedAgentSkipReason(): string | false {
  const executableName = process.platform === 'win32' ? 'ssh-agent.exe' : 'ssh-agent';
  const searchDirectories = (process.env.PATH ?? '').split(path.delimiter).filter((directory) => directory !== '');
  const isSshAgentOnPath = searchDirectories.some((directory) => isExecutableFile(path.join(directory, executableName)));
  if (!isSshAgentOnPath) return 'ssh-agent is not on PATH';
  if (process.platform !== 'win32' && Buffer.byteLength(AGENT_SOCKET_PATH_TEMPLATE) > UNIX_SOCKET_PATH_MAX_BYTES) return `the temp dir leaves no room for a unix socket path: ${AGENT_SOCKET_PATH_TEMPLATE}`;
  return false;
}

async function waitForSocket(socketPath: string, agent: ReturnType<typeof spawn>, readAgentStderr: () => string): Promise<void> {
  const deadlineMs = Date.now() + SOCKET_WAIT_LIMIT_MS;
  while (Date.now() < deadlineMs) {
    const stats = await fs.lstat(socketPath).catch(() => null);
    if (stats?.isSocket()) return;
    if (agent.exitCode !== null || agent.signalCode !== null) throw new Error(`ssh-agent exited before listening on ${socketPath}: ${readAgentStderr().trim()}`);
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }
  throw new Error(`ssh-agent did not listen on ${socketPath} within ${SOCKET_WAIT_LIMIT_MS} ms: ${readAgentStderr().trim()}`);
}

test('signing waits for a forwarded agent that reconnects after the request arrives', { skip: forwardedAgentSkipReason() }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gv-sign-wait-'));
  const keyPath = path.join(root, 'signing-key');
  await execFileAsync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', keyPath]);
  const publicKey = parseSshPublicKey(await fs.readFile(`${keyPath}.pub`, 'utf8'));
  assert.ok(publicKey);
  const socketPath = path.join(root, 'auth-agent1', 'listener.sock');
  const signer = createSshSigner({ env: { ...process.env, SSH_AUTH_SOCK: '' }, agentSearchRoots: [root], agentWaitMs: 10_000, agentRescanIntervalMs: 50 });
  const reconnectingAgent = { stop: () => {} };
  const signing = signer.sign({ publicKey, namespace: 'git', payload: Buffer.from('tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\n\nprobe\n') });
  try {
    await new Promise((resolve) => { setTimeout(resolve, 200); });
    await fs.mkdir(path.dirname(socketPath), { mode: 0o700 });
    const agentStderrChunks: Buffer[] = [];
    const agent = spawn('ssh-agent', ['-D', '-a', socketPath], { stdio: ['ignore', 'ignore', 'pipe'] });
    agent.stderr?.on('data', (chunk: Buffer) => { agentStderrChunks.push(chunk); });
    reconnectingAgent.stop = () => { agent.kill(); };
    await waitForSocket(socketPath, agent, () => Buffer.concat(agentStderrChunks).toString());
    await execFileAsync('ssh-add', [keyPath], { env: { ...process.env, SSH_AUTH_SOCK: socketPath } });
    const outcome = await signing;
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.error);
  } finally {
    reconnectingAgent.stop();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('signing finds the key in an agent app socket when the inherited agent holds none', { skip: forwardedAgentSkipReason() }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gv-sign-app-'));
  const keyPath = path.join(root, 'signing-key');
  await execFileAsync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', keyPath]);
  const publicKey = parseSshPublicKey(await fs.readFile(`${keyPath}.pub`, 'utf8'));
  assert.ok(publicKey);
  const socketPath = path.join(root, 'socket.ssh');
  const agentStderrChunks: Buffer[] = [];
  const agent = spawn('ssh-agent', ['-D', '-a', socketPath], { stdio: ['ignore', 'ignore', 'pipe'] });
  agent.stderr?.on('data', (chunk: Buffer) => { agentStderrChunks.push(chunk); });
  try {
    await waitForSocket(socketPath, agent, () => Buffer.concat(agentStderrChunks).toString());
    await execFileAsync('ssh-add', [keyPath], { env: { ...process.env, SSH_AUTH_SOCK: socketPath } });
    const signer = createSshSigner({ env: { ...process.env, SSH_AUTH_SOCK: '' }, agentSearchRoots: [], wellKnownAgentSockets: [socketPath], agentWaitMs: 0 });
    const outcome = await signer.sign({ publicKey, namespace: 'git', payload: Buffer.from('tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\n\nprobe\n') });
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.error);
  } finally {
    agent.kill();
    await fs.rm(root, { recursive: true, force: true });
  }
});

async function startedSessionIn(projectPath: string, { port, hooksBaseDir, signingProgram, hostSigningKeys }: { port: number; hooksBaseDir: string; signingProgram: string; hostSigningKeys: ReturnType<typeof createHostSigningKeyStore> }): Promise<{ session: Session; env: Record<string, string | undefined> }> {
  const spawnedEnvs: Record<string, string | undefined>[] = [];
  const session = new Session({
    id: `host-signing-${path.basename(projectPath)}`,
    name: 'host-signing',
    path: projectPath,
    spawnCommand: { path: process.execPath, kind: 'exe' },
    ptySpawn: (_file, _args, options) => { spawnedEnvs.push(options.env ?? {}); return fakePty(); },
    hookRouter: new HookRouter(),
    getHookPort: () => port,
    hooksBaseDir,
    commitSigningProgram: signingProgram,
    hostSigningKeys,
  });
  await session.start();
  return { session, env: { ...process.env, SSH_AUTH_SOCK: '', ...spawnedEnvs[0] } };
}

async function newRepository(root: string, name: string): Promise<string> {
  const repositoryPath = path.join(root, name);
  await execFileAsync('git', ['init', '-q', '-b', 'main', repositoryPath]);
  return repositoryPath;
}

test('a session commit is signed with the host signing key outside the session, and any repository with its own signing settings keeps them', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gv-host-sign-'));
  const operatorGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
  const hostSigningKeys = createHostSigningKeyStore({ folder: path.join(root, 'commit-signing') });
  const signingProgram = installCommitSigningShim({ binDir: path.join(root, 'bin'), cliLaunch: [process.execPath, path.resolve('bin/glimmervoid.ts')], ownsHome: true });
  assert.ok(signingProgram);
  const sessions: Session[] = [];
  const app = createAgentIngressApp({
    allowedHosts: [],
    hookRouter: { handle: () => ({ status: 200, reason: 'ok' }) },
    getSession: (id) => sessions.find((candidate) => candidate.id === id) ?? null,
    getUsage: () => ({ ingestStatusline: () => {} }),
    sshSigner: createSshSigner({ env: { ...process.env, SSH_AUTH_SOCK: '' }, agentSearchRoots: [], wellKnownAgentSockets: [], agentWaitMs: 0, hostSigningKeys }),
    logger: { warn: () => {} },
  });
  const server = http.createServer(app);
  await listenOnLoopback(server);
  try {
    const hostKey = await hostSigningKeys.setup();
    assert.match(hostKey.fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/);
    await hostSigningKeys.writeRecord({ github: null, identity: { name: 'Octo Carbon', email: '7+octo-carbon@users.noreply.github.com' }, isSwitchedOff: false });
    const privateKeyStats = await fs.stat(path.join(root, 'commit-signing', 'signing-key'));
    assert.equal(privateKeyStats.mode & 0o077, 0, 'the private key is readable by its owner only');

    const plainRepository = await newRepository(root, 'plain');
    const plain = await startedSessionIn(plainRepository, { port: boundPort(server), hooksBaseDir: root, signingProgram, hostSigningKeys });
    sessions.push(plain.session);
    assert.ok(!Object.values(plain.env).some((value) => value?.includes('PRIVATE KEY')), 'no session variable carries the private key');
    await execFileAsync('git', ['commit', '-q', '--allow-empty', '-m', 'signed by the host key'], { cwd: plainRepository, env: plain.env });
    const shownSignature = await execFileAsync('git', ['log', '-1', '--show-signature', '--format=%an <%ae>'], { cwd: plainRepository, env: plain.env, encoding: 'utf8' });
    assert.match(shownSignature.stdout, /Good "git" signature for 7\+octo-carbon@users\.noreply\.github\.com/, 'the session checks the host signature with no setup of its own');
    assert.match(shownSignature.stdout, /Glimmervoid Test <test@glimmervoid\.invalid>/, 'a git identity the operator set wins over the GitHub one');
    await execFileAsync('git', ['commit', '-q', '--allow-empty', '-m', 'authored as the GitHub account'], { cwd: plainRepository, env: { ...plain.env, GIT_CONFIG_GLOBAL: os.devNull } });
    const hostAuthored = await execFileAsync('git', ['log', '-1', '--format=%an <%ae> %cn <%ce>'], { cwd: plainRepository, env: plain.env, encoding: 'utf8' });
    assert.equal(hostAuthored.stdout.trim(), 'Octo Carbon <7+octo-carbon@users.noreply.github.com> Octo Carbon <7+octo-carbon@users.noreply.github.com>', 'with no identity of its own, a session commits as the connected GitHub account');

    await execFileAsync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'left unsigned'], { cwd: plainRepository, env: plain.env });
    const rawLog = await execFileAsync('git', ['log', '--pretty=raw', '-3'], { cwd: plainRepository, env: plain.env, encoding: 'utf8' });
    assert.deepEqual(
      parseRawCommitLog(rawLog.stdout).map((commit) => [commit.subject, commit.isSigned]),
      [['left unsigned', false], ['authored as the GitHub account', true], ['signed by the host key', true]],
      'a raw log tells a signed commit from an unsigned one',
    );
    const forgedHeaderSha = 'b'.repeat(40);
    assert.deepEqual(
      parseRawCommitLog(`commit ${'a'.repeat(40)}\ntree ${'c'.repeat(40)}\ncommit ${forgedHeaderSha}\n\n    subject\n`).map((commit) => commit.sha),
      ['a'.repeat(40)],
      'a commit header line that names another commit lists no second commit',
    );

    const ownSigningRepository = await newRepository(root, 'own-signing');
    await execFileAsync('git', ['config', 'commit.gpgsign', 'false'], { cwd: ownSigningRepository });
    const ownSigning = await startedSessionIn(ownSigningRepository, { port: boundPort(server), hooksBaseDir: root, signingProgram, hostSigningKeys });
    sessions.push(ownSigning.session);
    await execFileAsync('git', ['commit', '-q', '--allow-empty', '-m', 'unsigned as configured'], { cwd: ownSigningRepository, env: ownSigning.env });
    const ownCommit = await execFileAsync('git', ['cat-file', 'commit', 'HEAD'], { cwd: ownSigningRepository, encoding: 'utf8' });
    assert.ok(!ownCommit.stdout.includes('gpgsig'), 'a project that sets its own signing is left as configured');

    const tagSigningRepository = await newRepository(root, 'tag-signing');
    await execFileAsync('git', ['config', 'tag.gpgsign', 'true'], { cwd: tagSigningRepository });
    const tagSigning = await startedSessionIn(tagSigningRepository, { port: boundPort(server), hooksBaseDir: root, signingProgram, hostSigningKeys });
    sessions.push(tagSigning.session);
    assert.equal(tagSigning.env.GIT_CONFIG_SYSTEM, path.join(root, 'commit-signing', 'identity.gitconfig'), 'a project that signs tags its own way gets the identity and no host signing defaults');
    assert.ok(!(await fs.readFile(path.join(root, 'commit-signing', 'identity.gitconfig'), 'utf8')).includes('gpgsign'));

    const siblingRepository = await newRepository(root, 'sibling');
    await execFileAsync('git', ['config', 'commit.gpgsign', 'false'], { cwd: siblingRepository });
    await execFileAsync('git', ['commit', '-q', '--allow-empty', '-m', 'sibling keeps its own setting'], { cwd: siblingRepository, env: plain.env });
    const siblingCommit = await execFileAsync('git', ['cat-file', 'commit', 'HEAD'], { cwd: siblingRepository, encoding: 'utf8' });
    assert.ok(!siblingCommit.stdout.includes('gpgsig'), 'another repository the session commits in keeps its own signing setting');

    const isSigningNote = (note: string): boolean => note === HOST_SIGNING_NOTE_TEXT;
    assert.deepEqual(plain.session.takePromptNotes(() => true).filter(isSigningNote), [], 'a key not registered on GitHub gives no signing note');
    const laptopKeyGlobalConfig = path.join(root, 'laptop-key.gitconfig');
    await fs.writeFile(laptopKeyGlobalConfig, `[include]\n\tpath = ${operatorGlobalConfig}\n[user]\n\tsigningkey = key::ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBogusBogusBogusBogusBogusBogusBogusBogusBo\n[gpg]\n\tformat = ssh\n[commit]\n\tgpgsign = true\n`);
    process.env.GIT_CONFIG_GLOBAL = laptopKeyGlobalConfig;
    const unregisteredRepository = await newRepository(root, 'laptop-key-unregistered');
    const unregistered = await startedSessionIn(unregisteredRepository, { port: boundPort(server), hooksBaseDir: root, signingProgram, hostSigningKeys });
    sessions.push(unregistered.session);
    await assert.rejects(execFileAsync('git', ['commit', '-q', '--allow-empty', '-m', 'needs the laptop key'], { cwd: unregisteredRepository, env: unregistered.env }), /no reachable ssh agent holds the signing key/, 'with no GitHub registration the global signing key keeps winning');

    await hostSigningKeys.writeRecord({ github: { login: 'octo-carbon', keyId: 42 }, identity: null, isSwitchedOff: false });
    const laptopKeyRepository = await newRepository(root, 'laptop-key');
    const laptopKey = await startedSessionIn(laptopKeyRepository, { port: boundPort(server), hooksBaseDir: root, signingProgram, hostSigningKeys });
    sessions.push(laptopKey.session);
    laptopKey.session._armPromptSupervisionLine();
    assert.equal(laptopKey.session.takePromptNotes(() => true).filter(isSigningNote).length, 1, 'a signed-in session is told to run git from its own shell');
    await execFileAsync('git', ['commit', '-q', '--allow-empty', '-m', 'signed over the laptop key'], { cwd: laptopKeyRepository, env: laptopKey.env });
    const overGlobal = await execFileAsync('git', ['log', '-1', '--format=%G? %an'], { cwd: laptopKeyRepository, env: laptopKey.env, encoding: 'utf8' });
    assert.equal(overGlobal.stdout.trim(), 'G Glimmervoid Test', 'when signed in, the host key signs over a global signing key and other global settings still apply');
    await execFileAsync('git', ['config', 'commit.gpgsign', 'false'], { cwd: siblingRepository });
    await execFileAsync('git', ['commit', '-q', '--allow-empty', '-m', 'sibling still keeps its own setting'], { cwd: siblingRepository, env: laptopKey.env });
    assert.ok(!(await execFileAsync('git', ['cat-file', 'commit', 'HEAD'], { cwd: siblingRepository, encoding: 'utf8' })).stdout.includes('gpgsig'), 'a repository setting of its own still beats the host key over a global one');

    await hostSigningKeys.remove();
    assert.equal(await hostSigningKeys.read(), null);
    laptopKey.session._armPromptSupervisionLine();
    assert.deepEqual(laptopKey.session.takePromptNotes(() => true).filter(isSigningNote), [], 'a conversation started after the key is removed gets no signing note');
  } finally {
    process.env.GIT_CONFIG_GLOBAL = operatorGlobalConfig;
    for (const session of sessions) session.destroy();
    await closeServer(server);
    await fs.rm(root, { recursive: true, force: true });
  }
});

function fakeGithubSigningKeys(expectedToken: string): { server: http.Server; calls: string[]; keysById: Map<number, string>; failNextDelete: () => void } {
  const calls: string[] = [];
  const keysById = new Map<number, string>();
  let nextKeyId = 41;
  let isNextDeleteFailing = false;
  const server = http.createServer((request, response) => {
    const bodyChunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => { bodyChunks.push(chunk); });
    request.on('end', () => {
      calls.push(`${request.method} ${request.url}`);
      const answer = (status: number, body?: unknown) => { response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(body === undefined ? '' : JSON.stringify(body)); };
      if (request.headers.authorization !== `Bearer ${expectedToken}`) return answer(401, { message: 'Bad credentials' });
      if (request.method === 'POST' && request.url === '/user/ssh_signing_keys') {
        const { key } = JSON.parse(Buffer.concat(bodyChunks).toString('utf8')) as { key: string };
        if ([...keysById.values()].includes(key)) return answer(422, { message: 'Validation Failed' });
        nextKeyId += 1;
        keysById.set(nextKeyId, key);
        return answer(201, { id: nextKeyId, key, title: 'Glimmervoid commit signing', created_at: '2026-11-13T00:00:00Z' });
      }
      if (request.method === 'GET' && request.url === '/user') return answer(200, { id: 7, login: 'octo-carbon', name: 'Octo Carbon', email: null });
      if (request.method === 'GET' && request.url?.startsWith('/user/ssh_signing_keys')) return answer(200, [...keysById].map(([id, key]) => ({ id, key })));
      const deleted = /^\/user\/ssh_signing_keys\/(\d+)$/.exec(request.url ?? '');
      if (request.method === 'DELETE' && deleted && isNextDeleteFailing) {
        isNextDeleteFailing = false;
        response.writeHead(502, { 'Content-Type': 'text/html' });
        return response.end('<html>bad gateway</html>');
      }
      if (request.method === 'DELETE' && deleted) return answer(keysById.delete(Number(deleted[1])) ? 204 : 404);
      return answer(404, { message: 'Not Found' });
    });
  });
  return { server, calls, keysById, failNextDelete: () => { isNextDeleteFailing = true; } };
}

test('commit signing registers the host key on GitHub with the connected user token and never leaves it there while GitHub access exists', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gv-signing-setup-'));
  const keyFolder = path.join(root, 'commit-signing');
  const userToken = 'ghu_signing_setup_probe';
  const github = fakeGithubSigningKeys(userToken);
  await listenOnLoopback(github.server);
  const connectedGrant = { login: 'octo-carbon', token: userToken, expiresAtMs: Date.parse('2099-01-01T00:00:00Z') };
  let grant: typeof connectedGrant | null = null;
  let connectionState: GithubConnection | null = { state: 'disconnected' };
  const store = createHostSigningKeyStore({ folder: keyFolder });
  const warnings: string[] = [];
  let changeCount = 0;
  const commitSigning = createCommitSigning({ store, githubUserCredential: async () => grant, githubConnectionState: async () => connectionState, onChanged: () => { changeCount += 1; }, githubApiUrl: `http://127.0.0.1:${boundPort(github.server)}`, log: { warn: (line: string) => { warnings.push(line); } } });
  let linkConnection: GithubConnection = { state: 'disconnected' };
  const disconnect = followingGithubConnection(async () => linkConnection, commitSigning);
  try {
    assert.equal((await commitSigning.act('read')).state, 'off');
    assert.equal(changeCount, 0, 'a read announces no change');
    const unregistered = await commitSigning.act('setup');
    assert.equal(unregistered.state, 'unregistered');
    assert.equal(changeCount, 1, 'a change is announced so an open dashboard reads it again');
    assert.equal(unregistered.canRegister, false, 'with no GitHub connection the key is added by hand');
    assert.match(unregistered.publicKey ?? '', /^ssh-ed25519 /);
    assert.match(unregistered.fingerprint ?? '', /^SHA256:/);

    grant = connectedGrant;
    const registered = await commitSigning.act('register');
    assert.equal(registered.state, 'registered', registered.problem ?? '');
    assert.equal(registered.login, 'octo-carbon');
    assert.deepEqual([...github.keysById.values()], [unregistered.publicKey]);
    await store.writeRecord({ github: null, identity: null, isSwitchedOff: false });
    assert.equal((await commitSigning.act('register')).state, 'registered', 'a key GitHub already holds is found by listing');
    assert.equal(await commitSigning.noticeOfKeyGoneFromGithub(), null, 'a key still on GitHub raises nothing');
    github.keysById.clear();
    assert.match(await commitSigning.noticeOfKeyGoneFromGithub() ?? '', /no longer on GitHub for octo-carbon/);
    assert.equal((await commitSigning.act('read')).state, 'unregistered', 'a key gone from GitHub reads as unregistered');
    assert.equal(await commitSigning.noticeOfKeyGoneFromGithub(), null, 'a key gone from GitHub is raised once');
    assert.equal((await commitSigning.act('register')).state, 'registered');

    grant = null;
    connectionState = null;
    const unreadable = await commitSigning.act('remove');
    assert.equal(unreadable.state, 'registered', 'remove refuses while the GitHub connection cannot be read');
    assert.match(unreadable.problem ?? '', /could not read the GitHub connection/);
    assert.equal(github.keysById.size, 1);

    grant = connectedGrant;
    github.failNextDelete();
    await disconnect('disconnect');
    assert.equal(github.keysById.size, 1);
    const afterRefusedDelete = await commitSigning.act('read');
    assert.equal(afterRefusedDelete.state, 'registered', 'a refused delete keeps the record of the GitHub key');
    assert.match(afterRefusedDelete.problem ?? '', /Disconnect left the signing key on GitHub: GitHub refused to delete the signing key \(HTTP 502\)/);

    await disconnect('disconnect');
    assert.equal(github.keysById.size, 0, 'disconnecting GitHub deletes the signing key there first');
    assert.equal((await commitSigning.act('read')).state, 'unregistered');

    github.keysById.set(9, unregistered.publicKey ?? '');
    await fs.writeFile(path.join(keyFolder, 'commit-signing.json'), '');
    assert.match((await commitSigning.act('read')).problem ?? '', /JSON/, 'an unreadable record is reported, not fatal');
    const removed = await commitSigning.act('remove');
    assert.equal(removed.state, 'off', removed.problem ?? '');
    assert.equal(github.keysById.size, 0, 'remove deletes every copy of the key GitHub holds, recorded or not');
    assert.deepEqual(await fs.readdir(keyFolder), ['commit-signing.json'], 'remove deletes the key on this host');

    const setUpWhileConnected = await commitSigning.act('setup');
    assert.equal(setUpWhileConnected.state, 'registered', setUpWhileConnected.problem ?? '');
    assert.equal(setUpWhileConnected.login, 'octo-carbon');
    assert.deepEqual([...github.keysById.values()], [setUpWhileConnected.publicKey], 'with GitHub connected, setup registers the new key in the same request');

    await commitSigning.act('remove');
    linkConnection = { state: 'connected', login: 'octo-carbon', accounts: [], refreshTokenExpiresAtMs: Date.parse('2099-01-01T00:00:00Z'), installUrl: 'https://github.com/apps/glimmervoid/installations/new' };
    await disconnect('read');
    const connectedAfterRemove = await commitSigning.act('read');
    assert.equal(connectedAfterRemove.state, 'off', 'a key the operator removed is not made again when GitHub connects');
    assert.deepEqual(connectedAfterRemove.identity, { name: 'Octo Carbon', email: '7+octo-carbon@users.noreply.github.com' }, 'connecting GitHub records the account as the git identity');

    assert.equal((await commitSigning.act('setup')).state, 'registered');
    await disconnect('disconnect');
    const afterDisconnect = await commitSigning.act('read');
    assert.equal(afterDisconnect.state, 'unregistered');
    assert.equal(afterDisconnect.identity, null, 'disconnecting GitHub stops sessions committing as that account');
    await disconnect('read');
    const connectedAgain = await commitSigning.act('read');
    assert.equal(connectedAgain.state, 'registered', connectedAgain.problem ?? '');
    assert.equal(github.keysById.size, 1, 'connecting GitHub registers the signing key with no press');

    const signingOfHostAt = (folder: string) => createCommitSigning({ store: createHostSigningKeyStore({ folder }), githubUserCredential: async () => grant, githubConnectionState: async () => connectionState, githubApiUrl: `http://127.0.0.1:${boundPort(github.server)}`, log: { warn: (line: string) => { warnings.push(line); } } });
    const freshHostSigning = signingOfHostAt(path.join(root, 'fresh-host'));
    await followingGithubConnection(async () => linkConnection, freshHostSigning)('read');
    const freshHost = await freshHostSigning.act('read');
    assert.equal(freshHost.problem, null, 'the first GitHub connection of a host that never held a key reports no problem');
    assert.equal(freshHost.state, 'registered');
    assert.equal(freshHost.identity?.email, '7+octo-carbon@users.noreply.github.com');

    const folderAnEarlierRemoveEmptied = path.join(root, 'earlier-remove');
    await fs.mkdir(folderAnEarlierRemoveEmptied);
    const earlierRemoveSigning = signingOfHostAt(folderAnEarlierRemoveEmptied);
    await followingGithubConnection(async () => linkConnection, earlierRemoveSigning)('read');
    assert.equal((await earlierRemoveSigning.act('read')).state, 'off', 'a key removed on an earlier release, which kept no record of it, is not made again when GitHub connects');

    const failingKeygenFolder = path.join(root, 'failing-keygen');
    await fs.mkdir(failingKeygenFolder);
    await fs.writeFile(path.join(failingKeygenFolder, 'ssh-keygen'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const pathBefore = process.env.PATH;
    process.env.PATH = `${failingKeygenFolder}${path.delimiter}${pathBefore}`;
    const failedSetup = await signingOfHostAt(path.join(root, 'failed-setup')).act('setup').finally(() => { process.env.PATH = pathBefore; });
    assert.notEqual(failedSetup.problem, null);
    const failedPrepareSigning = signingOfHostAt(path.join(root, 'failed-prepare'));
    process.env.PATH = `${failingKeygenFolder}${path.delimiter}${pathBefore}`;
    const readAfterFailedPrepare = await followingGithubConnection(async () => linkConnection, failedPrepareSigning)('read').then(() => failedPrepareSigning.act('read')).finally(() => { process.env.PATH = pathBefore; });
    assert.notEqual(readAfterFailedPrepare.problem, null);
    assert.notEqual((await failedPrepareSigning.act('read')).problem, null, 'a setup that failed after connecting stays reported on every read until an action replaces it');
    assert.equal((await failedPrepareSigning.act('setup')).problem, null, 'a setup that works clears the earlier failure');
    const disconnectAfterFailedPrepareSigning = signingOfHostAt(path.join(root, 'failed-prepare-then-disconnect'));
    process.env.PATH = `${failingKeygenFolder}${path.delimiter}${pathBefore}`;
    const disconnectAfterFailedPrepare = followingGithubConnection(async () => linkConnection, disconnectAfterFailedPrepareSigning);
    await disconnectAfterFailedPrepare('read').then(() => disconnectAfterFailedPrepareSigning.act('read')).finally(() => { process.env.PATH = pathBefore; });
    await disconnectAfterFailedPrepare('disconnect');
    assert.equal((await disconnectAfterFailedPrepareSigning.act('read')).problem, null, 'disconnecting GitHub drops a setup failure from that connection');
    assert.equal((await createHostSigningKeyStore({ folder: path.join(root, 'failed-setup') }).readRecord()).isSwitchedOff, false, 'a Set up that failed is not read after a restart as a Remove');
    assert.ok(!warnings.join('\n').includes(userToken), 'no warning carries the token');
    assert.ok(github.calls.every((call) => !call.includes(userToken)), 'the token never rides in a URL');
  } finally {
    await closeServer(github.server);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a host that cannot be prepared announces nothing, and a connection that changes state is announced once', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gv-signing-announce-'));
  let announcedChanges = 0;
  const announce = () => { announcedChanges += 1; };
  const connected: GithubConnection = { state: 'connected', login: 'octo-carbon', accounts: [], refreshTokenExpiresAtMs: Date.parse('2099-01-01T00:00:00Z'), installUrl: 'https://github.com/apps/glimmervoid/installations/new' };
  let linkConnection: GithubConnection = connected;
  const commitSigning = createCommitSigning({ store: createHostSigningKeyStore({ folder: path.join(root, 'commit-signing') }), githubUserCredential: async () => null, githubConnectionState: async () => linkConnection, onChanged: announce, log: { warn: () => {} } });
  const githubConnection = followingGithubConnection(async () => linkConnection, commitSigning, announce);
  try {
    await githubConnection('read');
    await githubConnection('read');
    await commitSigning.act('read');
    assert.equal(announcedChanges, 0, 'a prepare that could not run announces nothing, so an open dashboard does not read in a loop');
    linkConnection = { state: 'reconnect-needed', login: 'octo-carbon', reason: 'expired' };
    await githubConnection('read');
    await githubConnection('read');
    assert.equal(announcedChanges, 1, 'a connection that ends without a disconnect is announced once');
    linkConnection = connected;
    await githubConnection('read');
    assert.equal(announcedChanges, 2, 'the same account connecting again is announced');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a session start repairs commit signing, git credential, and gh shims after another server overwrote them, even in a repository with its own credential helper', async () => {
  if (process.platform === 'win32') return;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gv-shim-heal-'));
  const binDir = glimmervoidStatePath('bin');
  const ghBinDir = glimmervoidStatePath('gh-bin');
  const repoDir = await newRepository(root, 'repo');
  await execFileAsync('git', ['config', 'credential.helper', 'store'], { cwd: repoDir });
  const configPath = path.join(root, 'config.json');
  await fs.writeFile(configPath, '{"projects":[]}\n');
  const previousConfigEnv = process.env.GLIMMERVOID_CONFIG;
  process.env.GLIMMERVOID_CONFIG = configPath;
  let configStore: ReturnType<typeof createConfigStore>;
  try {
    configStore = createConfigStore();
  } finally {
    if (previousConfigEnv === undefined) delete process.env.GLIMMERVOID_CONFIG;
    if (previousConfigEnv !== undefined) process.env.GLIMMERVOID_CONFIG = previousConfigEnv;
  }
  const config = { ...configStore.config, recordSignals: false, projects: [] };
  const runtime = createBackendSessionRuntime({
    config,
    configStore,
    getGitWorkspace: () => null,
    getBroadcastControl: () => null,
    logger: { warn: () => {} },
    ownsHome: true,
    liveSessionNamesUsing: () => [],
    githubUserToken: async () => null,
    onConfigSaved: () => {},
  });
  await listenOnLoopback(runtime.agentIngressServer);
  const project = { id: 'shim-heal-session', name: 'shim-heal', path: repoDir };
  const session = runtime.makeSession(project, config);
  session._spawnCommand = { path: process.execPath, kind: 'exe' };
  session._ptySpawn = () => fakePty();
  try {
    const signingShimPath = path.join(binDir, 'glimmervoid-ssh-sign');
    const credentialShimPath = path.join(binDir, 'glimmervoid-git-credential');
    const ghShimPath = path.join(ghBinDir, 'gh');
    const firstSigningShim = await fs.readFile(signingShimPath, 'utf8');
    const firstCredentialShim = await fs.readFile(credentialShimPath, 'utf8');
    const firstGhShim = await fs.readFile(ghShimPath, 'utf8');

    const secondServerLaunch = ['/other/node', '/deleted/worktree/bin/glimmervoid.ts'];
    installCommitSigningShim({ binDir, cliLaunch: secondServerLaunch, ownsHome: true });
    installGitCredentialShim({ binDir, cliLaunch: secondServerLaunch, ownsHome: true });
    installGhShim({ binDir: ghBinDir, cliLaunch: secondServerLaunch, ownsHome: true });
    assert.match(await fs.readFile(signingShimPath, 'utf8'), /\/deleted\/worktree\/bin\/glimmervoid\.ts/);
    assert.match(await fs.readFile(credentialShimPath, 'utf8'), /\/deleted\/worktree\/bin\/glimmervoid\.ts/);
    assert.match(await fs.readFile(ghShimPath, 'utf8'), /\/deleted\/worktree\/bin\/glimmervoid\.ts/);

    await session.start();

    assert.equal(await fs.readFile(signingShimPath, 'utf8'), firstSigningShim, 'session start restores the first server commit signing shim');
    assert.equal(await fs.readFile(credentialShimPath, 'utf8'), firstCredentialShim, 'session start restores the first server git credential shim');
    assert.equal(await fs.readFile(ghShimPath, 'utf8'), firstGhShim, 'session start restores the first server gh shim');
  } finally {
    session.destroy();
    runtime.agentAccounts.stop();
    await closeServer(runtime.agentIngressServer);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('server state kept beside a config outside the Glimmervoid home moves into the home at start, and a sandboxed session cannot read it however it is written later', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'config-state-sandbox-')));
  try {
    const homeDir = path.join(root, 'home');
    const glimmervoidHome = path.join(homeDir, '.glimmervoid');
    const configPath = path.join(homeDir, 'glimmervoid.json');
    const configFolder = path.dirname(configPath);
    const operatorToolPath = path.join(configFolder, '.local', 'bin', 'agent');
    const operatorNote = path.join(configFolder, 'notes.txt');
    await fs.mkdir(path.dirname(operatorToolPath), { recursive: true });
    await fs.writeFile(operatorToolPath, 'tool');
    await fs.writeFile(operatorNote, 'note');
    await fs.writeFile(configPath, '{}');
    await fs.writeFile(`${configPath}.bak`, JSON.stringify({ telegram: { botToken: 'bot-plain-in-old-backup' } }));
    await createHostSigningKeyStore({ folder: path.join(configFolder, HOST_SIGNING_KEY_FOLDER_NAME) }).setup();
    const glimmervoidMemory = JSON.stringify({ version: 1, entries: [] });
    await fs.writeFile(path.join(configFolder, 'memory.json'), glimmervoidMemory);
    const sessionTrace = '0f1e2d3c-4b5a-4968-8776-655443322110.jsonl';
    await fs.mkdir(path.join(configFolder, 'traces'), { recursive: true });
    await fs.writeFile(path.join(configFolder, 'traces', sessionTrace), 'session text');
    await fs.writeFile(path.join(configFolder, 'traces', 'my-notes.md'), 'operator notes');
    const operatorFileByFolder = { bin: 'my-own-tool', plans: 'q1.md', 'usage-scan': 'my-results.sqlite' };
    for (const [folderName, fileName] of Object.entries({ ...operatorFileByFolder, whiteboards: 'boards.sqlite' })) {
      await fs.mkdir(path.join(configFolder, folderName), { recursive: true });
      await fs.writeFile(path.join(configFolder, folderName, fileName), folderName);
    }
    await fs.writeFile(path.join(configFolder, 'usage-scan-snapshot.json'), 'old usage snapshot');
    const stateRoot = glimmervoidStateRootOf({ configPath, glimmervoidHome });
    assert.equal(path.dirname(path.dirname(stateRoot)), glimmervoidHome, 'a config outside the home keeps its state in its own folder under the home');
    assert.equal(glimmervoidStateRootOf({ configPath: path.join(configFolder, 'renamed.json'), glimmervoidHome }), stateRoot, 'renaming the config keeps its state');
    await fs.mkdir(stateRoot, { recursive: true });
    await fs.writeFile(path.join(stateRoot, 'memory.json'), 'from-home');

    prepareConfigFolder({ configPath, glimmervoidHome, log: { warn: () => {} } });

    const leftBesideConfig = (await fs.readdir(configFolder)).filter((name) => name !== '.glimmervoid' && name !== '.local' && name !== 'secrets');
    assert.deepEqual(leftBesideConfig.sort(), ['bin', 'glimmervoid.json', 'notes.txt', 'plans', 'traces', 'usage-scan']);
    for (const [folderName, fileName] of Object.entries(operatorFileByFolder)) assert.deepEqual(await fs.readdir(path.join(configFolder, folderName)), [fileName], 'the operator\'s own folders keep their files');
    assert.equal(await fs.readFile(path.join(stateRoot, 'usage-scan-snapshot.json'), 'utf8'), 'old usage snapshot');
    assert.deepEqual(await fs.readdir(path.join(configFolder, 'traces')), ['my-notes.md'], 'only files named by a session move out of a shared folder');
    assert.equal(await fs.readFile(path.join(stateRoot, 'traces', sessionTrace), 'utf8'), 'session text');
    assert.equal(await fs.readFile(path.join(stateRoot, 'whiteboards', 'boards.sqlite'), 'utf8'), 'whiteboards');
    assert.equal(await fs.readFile(path.join(stateRoot, 'memory.json'), 'utf8'), 'from-home');
    const keptCopies = (await fs.readdir(stateRoot)).filter((name) => name.startsWith('memory.json.from-config-'));
    assert.equal(keptCopies.length, 1);
    assert.equal(await fs.readFile(path.join(stateRoot, keptCopies[0]), 'utf8'), glimmervoidMemory);
    assert.equal((await fs.readdir(path.join(stateRoot, HOST_SIGNING_KEY_FOLDER_NAME))).length > 0, true);
    assert.equal(await fs.readFile(path.join(stateRoot, 'glimmervoid.json.bak'), 'utf8'), JSON.stringify({ telegram: { botToken: 'bot-plain-in-old-backup' } }));

    const { filesystem } = buildSrtSettings({
      homeDir,
      glimmervoidHome,
      stateRoot,
      secretPaths: secretPathsOf({ glimmervoidHome, configPath }),
      agent: 'claude-code',
      accountFolder: path.join(glimmervoidStatePath('agent-accounts', stateRoot), 'claude-own'),
      sealedLoginHomes: [],
      sealedLoginHomeCarveOuts: [],
      userId: os.userInfo().uid,
      worktree: path.join(root, 'worktree'),
      gitRepositories: [],
      sessionTempFolder: path.join(glimmervoidHome, 'session-temp'),
      readableFiles: [],
      extraAllowedHosts: [],
      enableWeakerNetworkIsolation: false,
      credentialProxy: null,
      hiddenFolders: [],
    });
    const isInside = (parent: string, child: string) => child === parent || child.startsWith(`${parent}${path.sep}`);
    const isReadable = (filePath: string) => !filesystem.denyRead.some((denied) => isInside(denied, filePath)) || filesystem.allowRead.some((allowed) => isInside(allowed, filePath));
    const isUnderDeniedFolder = (filePath: string) => filesystem.denyRead.some((denied) => denied !== filePath && isInside(denied, filePath));
    const lateCreatedFile = glimmervoidStatePath('phone-alerts.json', stateRoot);
    const renamedOverFile = glimmervoidStatePath('pairings.json', stateRoot);
    const stagedTempFile = `${glimmervoidStatePath('memory.json', stateRoot)}.4242.0123abcd.tmp`;
    const backupFile = path.join(stateRoot, 'glimmervoid.json.bak');
    for (const stateFile of [lateCreatedFile, renamedOverFile, stagedTempFile, backupFile]) {
      assert.equal(isReadable(stateFile), false, `${stateFile} is hidden`);
      assert.equal(isUnderDeniedFolder(stateFile), true, `${stateFile} is hidden by a folder, which survives a later create or rename`);
    }
    const otherAccountFile = path.join(glimmervoidStatePath('agent-accounts', stateRoot), 'codex-other', 'config.toml');
    assert.equal(isReadable(otherAccountFile), false);
    assert.equal(isReadable(path.join(glimmervoidStatePath('agent-accounts', stateRoot), 'claude-own', 'settings.json')), true);
    const unsandboxedDenials = secretPathsOf({ glimmervoidHome, configPath });
    for (const secretState of [HOST_SIGNING_KEY_FOLDER_NAME, 'pairings.json', 'pairings-seen.json']) assert.ok(unsandboxedDenials.includes(path.join(stateRoot, secretState)), `Sane YOLO still denies ${secretState}`);
    assert.equal(isReadable(operatorToolPath), true, 'a config kept beside the operator\'s own files leaves those files readable');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('the gh shim ends every pull request comment a session posts with the Glimmervoid footer and leaves other gh calls as they were', async () => {
  if (process.platform === 'win32') return;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gv-gh-footer-'));
  const shimDir = path.join(root, 'gh-bin');
  const realGhDir = path.join(root, 'real-bin');
  const capturePath = path.join(root, 'captured.json');
  await fs.mkdir(realGhDir);
  await fs.writeFile(path.join(realGhDir, 'gh'), [
    `#!${process.execPath}`,
    "const fs = require('node:fs');",
    "const fileFlags = new Set(['--body-file', '--input']);",
    "const args = process.argv.slice(2);",
    "const files = args.flatMap((word, index) => (fileFlags.has(args[index - 1]) ? [fs.readFileSync(word, 'utf8')] : args[index - 1] === '-F' && /^\\w+=@/.test(word) ? [fs.readFileSync(word.slice(word.indexOf('@') + 1), 'utf8')] : []));",
    `fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ args, files }));`,
    '',
  ].join('\n'), { mode: 0o755 });
  installGhShim({ binDir: shimDir, cliLaunch: [process.execPath, path.resolve('bin/glimmervoid.ts')], ownsHome: true });
  const env = { ...process.env, PATH: [shimDir, realGhDir, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter), GH_TOKEN: 'test-token' };
  const ghCall = async (args: string[], stdinText = '') => {
    await execFileAsync(path.join(shimDir, 'gh'), args, { env, input: stdinText });
    return JSON.parse(await fs.readFile(capturePath, 'utf8')) as { args: string[]; files: string[] };
  };
  const footed = (body: string) => withAutomatedNote(body, CREDITED_REVIEW_NOTE);
  try {
    assert.deepEqual((await ghCall(['pr', 'comment', '7', '--body', 'Looks good'])).args, ['pr', 'comment', '7', '--body', footed('Looks good')]);
    assert.deepEqual((await ghCall(['api', 'repos/o/r/pulls/7/comments/9/replies', '-f', 'body=Fixed'])).args, ['api', 'repos/o/r/pulls/7/comments/9/replies', '-f', `body=${footed('Fixed')}`]);
    const bodyFilePath = path.join(root, 'body.md');
    await fs.writeFile(bodyFilePath, 'From a file');
    assert.deepEqual((await ghCall(['pr', 'comment', '7', '--body-file', bodyFilePath])).files, [footed('From a file')]);
    const inputPath = path.join(root, 'review.json');
    await fs.writeFile(inputPath, JSON.stringify({ event: 'COMMENT', body: 'Review', comments: [{ path: 'a.ts', line: 3, body: 'Inline' }, { path: 'b.ts', line: 4, body: footed('Marked') }] }));
    assert.deepEqual((await ghCall(['api', 'repos/o/r/pulls/7/reviews', '--input', inputPath])).files.map((text) => JSON.parse(text)), [{ event: 'COMMENT', body: footed('Review'), comments: [{ path: 'a.ts', line: 3, body: footed('Inline') }, { path: 'b.ts', line: 4, body: footed('Marked') }] }]);
    assert.deepEqual((await ghCall(['pr', 'review', '7', '--comment', '--body', 'Nits inline'])).args, ['pr', 'review', '7', '--comment', '--body', footed('Nits inline')]);
    assert.deepEqual((await ghCall(['pr', 'close', '7', '--comment', 'Superseded'])).args, ['pr', 'close', '7', '--comment', footed('Superseded')]);
    assert.deepEqual((await ghCall(['api', '-f', 'body=Flag first', 'repos/o/r/issues/1/comments'])).args, ['api', '-f', `body=${footed('Flag first')}`, 'repos/o/r/issues/1/comments']);
    const mentionPath = path.join(root, 'mention.md');
    await fs.writeFile(mentionPath, '@alice fixed');
    assert.deepEqual((await ghCall(['api', 'repos/o/r/issues/1/comments', '-F', `body=@${mentionPath}`])).files, [footed('@alice fixed')]);
    assert.deepEqual((await ghCall(['pr', 'comment', '7', '--body', footed('Already marked')])).args, ['pr', 'comment', '7', '--body', footed('Already marked')]);
    const replyMutation = 'mutation($thread: ID!, $body: String!) { addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $thread, body: $body }) { comment { id } } }';
    assert.deepEqual((await ghCall(['api', 'graphql', '-f', `query=${replyMutation}`, '-f', 'thread=T1', '-f', 'body=Fixed'])).args, ['api', 'graphql', '-f', `query=${replyMutation}`, '-f', 'thread=T1', '-f', `body=${footed('Fixed')}`]);
    assert.deepEqual((await ghCall(['api', 'graphql', '-f', 'query=query { viewer { login } }', '-f', 'body=x'])).args, ['api', 'graphql', '-f', 'query=query { viewer { login } }', '-f', 'body=x']);
    const queryFilePath = path.join(root, 'reply.graphql');
    await fs.writeFile(queryFilePath, replyMutation);
    assert.deepEqual((await ghCall(['api', 'graphql', '-f', 'body=@alice fixed', '-F', `query=@${queryFilePath}`])).args.slice(0, 4), ['api', 'graphql', '-f', `body=${footed('@alice fixed')}`]);
    const stdinMutation = await ghCall(['api', 'graphql', '-F', 'query=@-', '-f', 'body=Fixed'], replyMutation);
    assert.deepEqual([stdinMutation.args.at(-1), stdinMutation.files], [`body=${footed('Fixed')}`, [replyMutation]]);
    const stdinRead = await ghCall(['api', 'graphql', '-F', 'query=@-', '-f', 'body=x', '--jq', '.data'], 'query { viewer { login } }');
    assert.deepEqual([stdinRead.args.at(-3), stdinRead.files], ['body=x', ['query { viewer { login } }']]);
    const graphqlInputPath = path.join(root, 'graphql.json');
    await fs.writeFile(graphqlInputPath, JSON.stringify({ query: replyMutation, variables: { thread: 'T1', body: 'Fixed' } }));
    assert.deepEqual(JSON.parse((await ghCall(['api', 'graphql', '--input', graphqlInputPath])).files[0]).variables, { thread: 'T1', body: footed('Fixed') });
    const renamedMutation = replyMutation.replaceAll('$body', '$text');
    assert.deepEqual((await ghCall(['api', 'graphql', '-f', `query=${renamedMutation}`, '-f', 'thread=T1', '-f', 'text=Fixed \\u{41}'])).args.at(-1), `text=${footed('Fixed \\u{41}')}`, 'a variable passed as the body is footed whatever its name');
    await fs.writeFile(graphqlInputPath, JSON.stringify({ query: renamedMutation, variables: { thread: 'T1', text: 'Fixed' } }));
    assert.deepEqual(JSON.parse((await ghCall(['api', 'graphql', '--input', graphqlInputPath])).files[0]).variables, { thread: 'T1', text: footed('Fixed') });
    assert.deepEqual((await ghCall(['issue', 'comment', '3', '--body', 'Mine'])).args, ['issue', 'comment', '3', '--body', 'Mine']);
    assert.deepEqual((await ghCall(['issue', 'close', '3', '--comment', 'Done'])).args, ['issue', 'close', '3', '--comment', 'Done']);
    assert.deepEqual((await ghCall(['pr', 'view', '7', '--json', 'body'])).args, ['pr', 'view', '7', '--json', 'body']);
    const inlineReply = (body: string) => `mutation { addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: "T1", body: ${body}}) { comment { id } } }`;
    assert.deepEqual((await ghCall(['api', 'graphql', '-f', `query=${inlineReply('"Fixed."')}`])).args, ['api', 'graphql', '-f', `query=${inlineReply(JSON.stringify(footed('Fixed.')))}`]);
    const inlineQueryPath = path.join(root, 'reply.graphql');
    await fs.writeFile(inlineQueryPath, inlineReply('"""Fixed from a file"""'));
    assert.deepEqual((await ghCall(['api', 'graphql', '-F', `query=@${inlineQueryPath}`])).files, [inlineReply(JSON.stringify(footed('Fixed from a file')))]);
    const quotedInjection = '> x\\""" }) { clientMutationId } evil: addPullRequestReview(input: {pullRequestId: "PR_1", event: APPROVE}) { clientMutationId } } # agreed';
    assert.deepEqual((await ghCall(['api', 'graphql', '-f', `query=${inlineReply(`"""${quotedInjection}"""`)}`])).args[3], `query=${inlineReply(JSON.stringify(footed(quotedInjection.replace('\\"""', '"""'))))}`, 'an escaped triple quote stays inside the body');
    assert.deepEqual((await ghCall(['api', 'graphql', '-f', `query=${inlineReply('"""\n    First paragraph.\n\n    Second paragraph.\n  """')}`])).args[3], `query=${inlineReply(JSON.stringify(footed('First paragraph.\n\nSecond paragraph.')))}`, 'a block body is dedented before the footer');
    assert.deepEqual((await ghCall(['api', 'graphql', '-f', `query=${inlineReply('"a\tb"')}`])).args[3], `query=${inlineReply(JSON.stringify(footed('a\tb')))}`, 'a raw tab in a quoted body is kept');
    assert.deepEqual((await ghCall(['api', 'graphql', '-f', `query=${inlineReply(', "comma"')}`])).args[3], `query=${inlineReply(`, ${JSON.stringify(footed('comma'))}`)}`, 'a comma after body: is ignored as GraphQL ignores it');
    assert.deepEqual((await ghCall(['api', 'graphql', '-f', `query=${inlineReply('"smile \\u{1F600}"')}`])).args[3], `query=${inlineReply(JSON.stringify(footed('smile \u{1F600}')))}`, 'a braced unicode escape decodes');
    const defaultedReply = (body: string) => `mutation($b: String! = ${body}) { addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: "T1", body: $b}) { comment { id } } }`;
    assert.deepEqual((await ghCall(['api', 'graphql', '-f', `query=${defaultedReply('"From a default"')}`])).args[3], `query=${defaultedReply(JSON.stringify(footed('From a default')))}`, 'the default of a body variable is footed');
    const describeAndComment = (comment: string) => `mutation { updatePullRequest(input: {pullRequestId: "P", body: "desc"}) { clientMutationId } addComment(input: {subjectId: "X", body: ${comment}}) { clientMutationId } }`;
    assert.deepEqual((await ghCall(['api', 'graphql', '-f', `query=${describeAndComment('"c"')}`])).args[3], `query=${describeAndComment(JSON.stringify(footed('c')))}`, 'a sibling pull request description keeps its body');
    assert.deepEqual((await ghCall(['-R', 'o/r', 'pr', 'comment', '7', '-b', 'Elsewhere'])).args, ['-R', 'o/r', 'pr', 'comment', '7', '-b', footed('Elsewhere')]);
    assert.deepEqual((await ghCall(['pr', '-R', 'o/r', 'comment', '7', '-b', 'Elsewhere'])).args, ['pr', '-R', 'o/r', 'comment', '7', '-b', footed('Elsewhere')]);
    assert.equal(await runGhPostCli([path.join(root, 'no-such-gh'), 'pr', 'comment', '7', '--body', 'Lost']), 127, 'a real gh that cannot start exits 127 like a shell');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
