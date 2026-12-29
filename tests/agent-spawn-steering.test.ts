import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { runAgentApiCli } from '../server/agent-api-cli.ts';
import { createAgentApiWiring } from '../server/agent-api-wiring.ts';
import { createSessionDocsWiring } from '../server/session/session-docs-wiring.ts';
import { DEFAULT_CONFIG } from '../server/config-store.ts';
import { AGENT_URL_ENV } from '../shared/contracts/session.ts';
import { Session } from '../session/sessions.ts';
import { fakePty } from './helpers/fake-pty.ts';
import { boundPort, closeServer, listenOnLoopback } from './helpers/http-server.ts';

function promptLine(ts: number, text: string): string {
  return JSON.stringify({ ts, uuid: `u-${ts}`, parentUuid: null, vendorSessionId: 'v1', kind: 'prompt', text });
}

function parseJsonObject(rawBody: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(rawBody || '{}');
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
  return parsed as Record<string, unknown>;
}

async function postAgentVerb(port: number, sessionId: string, verb: string, payload: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`http://127.0.0.1:${port}/agent/${sessionId}/${verb}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { status: response.status, body: parseJsonObject(await response.text()) };
}

test('HTTP spawn and send forward verbatim operatorMessages and validated refs, frame child prompt with steering authority, and reject invalid inputs', async () => {
  const tracesDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'gv-spawn-steering-'));
  const repoDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'gv-spawn-steering-repo-'));
  const rootId = 'root-orchestrator-1';
  await fs.promises.writeFile(
    path.join(tracesDir, `${rootId}.jsonl`),
    `${[
      promptLine(1000, 'Build a tactile watch puzzle game for my 5 year old'),
      JSON.stringify({ ts: 2000, uuid: 'u-2000', parentUuid: null, vendorSessionId: 'v1', kind: 'prompt', text: 'Keep buttons primary and avoid tiny touch targets', truncated: true }),
    ].join('\n')}\n`,
    'utf8',
  );

  const root = new Session({ id: rootId, name: 'Orchestrator', path: repoDir, ptySpawn: () => fakePty() });
  const agentSessions = new Map<string, Session>();
  const spawnedPrompts: string[] = [];
  const createdChildren: Session[] = [];

  const config = { ...DEFAULT_CONFIG, agentApi: { enabled: true }, projects: [] };
  const agentApi = createAgentApiWiring({
    config,
    agentSessions,
    findSessionById: (sessionId) => (sessionId === root.id ? root : agentSessions.get(sessionId) ?? null),
    listAllSessions: () => [root, ...agentSessions.values()],
    listBoardSessions: () => [root, ...agentSessions.values()],
    makeSession: (project, _sessionConfig, overrides) => {
      const child = new Session({
        id: project.id,
        name: project.name,
        path: project.path,
        parent: overrides?.parent ?? null,
        ephemeral: true,
        initialPrompt: overrides?.initialPrompt,
        ptySpawn: () => fakePty(),
      });
      spawnedPrompts.push(child._initialPrompt ?? '');
      createdChildren.push(child);
      return child;
    },
    wireSessionEvents: () => {},
    closeSessionDataClients: () => {},
    broadcastControl: () => {},
    spawnGate: { run: (runTask: () => unknown) => Promise.resolve(runTask()) },
    sessionDocs: createSessionDocsWiring({ broadcastControl: () => {} }),
    tracesDirectory: tracesDir,
    logger: { warn: () => {} },
  });

  const ingress = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const segments = url.pathname.split('/').filter(Boolean);
    const sessionId = segments[1] ?? '';
    const verb = segments[2] ?? '';
    const caller = sessionId === root.id ? root : agentSessions.get(sessionId);
    let rawBody = '';
    request.on('data', (chunk) => { rawBody += String(chunk); });
    request.on('end', () => {
      if (!caller) {
        response.writeHead(404, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: false, error: 'unknown session' }));
        return;
      }
      agentApi.handle(caller, verb, parseJsonObject(rawBody)).then(
        (reply) => {
          response.writeHead(reply.status, { 'content-type': 'application/json' });
          response.end(JSON.stringify(reply.body));
        },
        (error: unknown) => {
          response.writeHead(500, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : 'internal error' }));
        },
      );
    });
  });
  await listenOnLoopback(ingress);
  const port = boundPort(ingress);

  try {
    const emptySpawn = await postAgentVerb(port, rootId, 'spawn', {});
    assert.equal(emptySpawn.status, 400);

    const badRefSpawn = await postAgentVerb(port, rootId, 'spawn', {
      operatorMessages: ['latest'],
      refs: ['../etc/passwd'],
    });
    assert.equal(badRefSpawn.status, 400);

    const proseRefSpawn = await postAgentVerb(port, rootId, 'spawn', {
      operatorMessages: ['latest'],
      refs: ['do step 1 then step 2'],
    });
    assert.equal(proseRefSpawn.status, 400);

    for (const malformedRef of ['/etc/passwd..HEAD', '....', 'a..b..c', 'server/..env', 'a/..b/c.ts', 'a....b', 'https://github.com/../../pull/1']) {
      const malformedReply = await postAgentVerb(port, rootId, 'spawn', {
        operatorMessages: ['latest'],
        refs: [malformedRef],
      });
      assert.equal(malformedReply.status, 400, `expected 400 for malformed ref ${malformedRef}`);
    }

    const dashOnlySpawn = await postAgentVerb(port, rootId, 'spawn', { prompt: '-bad-flag' });
    assert.equal(dashOnlySpawn.status, 400);

    const whitespaceWithRefsSpawn = await postAgentVerb(port, rootId, 'spawn', {
      prompt: '   ',
      refs: ['server/core/operator-steering-core.ts'],
    });
    assert.equal(whitespaceWithRefsSpawn.status, 400);

    const outOfRangeSpawn = await postAgentVerb(port, rootId, 'spawn', {
      operatorMessages: [9],
    });
    assert.equal(outOfRangeSpawn.status, 400);

    const validSpawn = await postAgentVerb(port, rootId, 'spawn', {
      name: 'worker-1',
      prompt: '- focus on button ergonomics',
      operatorMessages: [1, 'latest'],
      refs: [
        'server/agent-api/agent-verbs.ts:298',
        'skill:specifying',
        'https://github.com/acme/app/pull/42',
        'main..HEAD',
      ],
    });
    assert.equal(validSpawn.status, 200);
    assert.equal(spawnedPrompts.length, 1);
    const opening = spawnedPrompts[0] ?? '';
    assert.match(opening, /root operator prompts \(glimmervoid steering \/ session steering\) give the overall goal; the parent note sets your assigned slice; if they conflict, ask the parent before widening scope/);
    assert.match(opening, /Operator prompt #1 \(verbatim\):\nBuild a tactile watch puzzle game for my 5 year old/);
    assert.match(opening, /Operator prompt #2 \(verbatim, truncated in trace\):\nKeep buttons primary and avoid tiny touch targets/);
    assert.match(opening, /Parent note:\n- focus on button ergonomics/);
    assert.match(opening, /Refs:\n- server\/agent-api\/agent-verbs\.ts:298\n- skill:specifying\n- https:\/\/github\.com\/acme\/app\/pull\/42\n- main\.\.HEAD/);

    const childId = typeof validSpawn.body.sessionId === 'string' ? validSpawn.body.sessionId : '';
    assert.ok(childId);
    const spawnedChild = agentSessions.get(childId);
    assert.ok(spawnedChild);
    assert.equal(spawnedChild.name.startsWith('Operator prompt #'), false, `expected clean task title, got ${spawnedChild.name}`);
    assert.match(spawnedChild.name, /^Build a tactile watch puzzle game/);

    const previousUrl = process.env[AGENT_URL_ENV];
    const previousLog = console.log;
    const cliLines: string[] = [];
    process.env[AGENT_URL_ENV] = `http://127.0.0.1:${port}/agent/${rootId}?t=tok`;
    console.log = (line: unknown) => { cliLines.push(typeof line === 'string' ? line : JSON.stringify(line)); };
    try {
      const cliSendExit = await runAgentApiCli(['send', childId, '--operator-messages', '2', '--ref', 'server/core/operator-steering-core.ts']);
      assert.equal(cliSendExit, 0);
    } finally {
      console.log = previousLog;
      if (previousUrl == null) delete process.env[AGENT_URL_ENV];
      if (previousUrl != null) process.env[AGENT_URL_ENV] = previousUrl;
    }

    const refsOnlySend = await postAgentVerb(port, rootId, 'send', {
      words: [childId],
      refs: ['server/core/operator-steering-core.ts'],
    });
    assert.equal(refsOnlySend.status, 400);

    const sendReply = await postAgentVerb(port, rootId, 'send', {
      words: [childId],
      operatorMessages: [2],
      refs: ['server/core/operator-steering-core.ts'],
    });
    assert.equal(sendReply.status, 200);

    const childRead = await postAgentVerb(port, childId, 'read', {});
    assert.equal(childRead.status, 200);
    const readText = JSON.stringify(childRead.body);
    assert.match(readText, /Keep buttons primary and avoid tiny touch targets/);
    assert.match(readText, /server\/core\/operator-steering-core\.ts/);
  } finally {
    for (const child of createdChildren) child.destroy();
    root.destroy();
    ingress.closeAllConnections();
    await closeServer(ingress);
    await fs.promises.rm(tracesDir, { recursive: true, force: true });
    await fs.promises.rm(repoDir, { recursive: true, force: true });
  }
});
