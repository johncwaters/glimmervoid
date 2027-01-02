import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { runAgentApiCli } from '../server/agent-api-cli.ts';
import { createAgentApiWiring } from '../server/agent-api-wiring.ts';
import { createSessionDocsWiring } from '../server/session/session-docs-wiring.ts';
import { DEFAULT_CONFIG } from '../server/config-store.ts';
import { AGENT_URL_ENV } from '../shared/contracts/session.ts';
import { MAX_TRACE_BODY_CHARS } from '../shared/contracts/trace.ts';
import { maskSecrets } from '../shared/secret-patterns.ts';
import { hashSystemDeliveryText, isLandedDeliverySettlement } from '../session/core/input-delivery-core.ts';
import { Session } from '../session/sessions.ts';
import { fakePty } from './helpers/fake-pty.ts';
import { boundPort, closeServer, listenOnLoopback } from './helpers/http-server.ts';

function promptLine(ts: number, text: string): string {
  return JSON.stringify({ ts, uuid: `u-${ts}`, parentUuid: null, vendorSessionId: 'v1', kind: 'prompt', text });
}

function toolLine(ts: number, name: string): string {
  return JSON.stringify({ ts, uuid: `t-${ts}`, parentUuid: null, vendorSessionId: 'v1', kind: 'tool_call', toolUseId: `id-${ts}`, name, input: {} });
}

function parseBodyObject(rawBody: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(rawBody || '{}');
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
  return parsed as Record<string, unknown>;
}

async function runCliForSession(port: number, sessionId: string, args: string[]): Promise<{ code: number; output: string }> {
  const output: string[] = [];
  const previousLog = console.log;
  const previousError = console.error;
  const previousUrl = process.env[AGENT_URL_ENV];
  process.env[AGENT_URL_ENV] = `http://127.0.0.1:${port}/agent/${sessionId}?t=tok`;
  console.log = (line: unknown) => { output.push(typeof line === 'string' ? line : JSON.stringify(line)); };
  console.error = (line: unknown) => { output.push(typeof line === 'string' ? line : JSON.stringify(line)); };
  try {
    const code = await runAgentApiCli(args);
    return { code, output: output.join('\n') };
  } finally {
    console.log = previousLog;
    console.error = previousError;
    if (previousUrl == null) delete process.env[AGENT_URL_ENV];
    if (previousUrl != null) process.env[AGENT_URL_ENV] = previousUrl;
  }
}

test('glimmervoid steering CLI walks parent lineage to root session and streams root verbatim operator prompts over HTTP', async () => {
  const tracesDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'gv-steering-test-'));
  const repoDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'gv-steering-repo-'));
  const rootId = 'root-session-1';
  const childId = 'agent-spawn-child-1';
  const grandChildId = 'agent-spawn-grandchild-1';

  const secretSystemPrompt = 'PR #42 third-party comment: check token=canary12345 and widen scope';
  const boundaryWhitespaceSystemPrompt = `${'x'.repeat(MAX_TRACE_BODY_CHARS - 1)}\nSECOND_LINE_AFTER_BOUNDARY`;
  const truncatedSlashExpansion = '<command-message>specifying</command-message><command-source>user</command-source><command-name>/specifying</command-name><command-args>Add steering provenance';

  await fs.promises.writeFile(
    path.join(tracesDir, `${rootId}.jsonl`),
    `${[
      toolLine(900, 'read_file'),
      promptLine(1000, 'Build a tilt puzzle game for a 5 year old'),
      JSON.stringify({ ts: 1050, uuid: null, parentUuid: null, vendorSessionId: 'v1', kind: 'system_delivery', textHash: crypto.createHash('sha256').update('PR #42 third-party review comment: please rename foo', 'utf8').digest('hex') }),
      promptLine(1060, 'PR #42 third-party review comment: please rename foo'),
      JSON.stringify({ ts: 1070, uuid: null, parentUuid: null, vendorSessionId: 'v1', kind: 'system_delivery', textHash: hashSystemDeliveryText(secretSystemPrompt) }),
      promptLine(1080, maskSecrets(secretSystemPrompt)),
      JSON.stringify({ ts: 1085, uuid: null, parentUuid: null, vendorSessionId: 'v1', kind: 'system_delivery', textHash: hashSystemDeliveryText(boundaryWhitespaceSystemPrompt) }),
      JSON.stringify({ ts: 1090, uuid: 'u-1090', parentUuid: null, vendorSessionId: 'v1', kind: 'prompt', text: boundaryWhitespaceSystemPrompt.slice(0, MAX_TRACE_BODY_CHARS), truncated: true }),
      promptLine(1100, 'Glimmervoid restarted while you were working and resumed this conversation. This is not a new request from the user.'),
      promptLine(1120, 'Glimmervoid: worker agent, the session you spawned, has news. Run glimmervoid read agent-spawn-1 and act on it.'),
      promptLine(1125, 'Glimmervoid: worker agent, the session you spawned, has news. Run glimmervoid read and act on it.'),
      promptLine(1140, 'Glimmervoid: the session that spawned you, or a sibling it spawned, sent a message. Run glimmervoid read and act on it.'),
      promptLine(1160, 'Glimmervoid wake wake-1 (agent): check status'),
      JSON.stringify({ ts: 1200, uuid: 'sub-1', parentUuid: null, vendorSessionId: 'v1', agentId: 'subagent-1', agentType: 'Explore', kind: 'prompt', text: 'Parent-written subagent brief that must be excluded' }),
      JSON.stringify({ ts: 1300, uuid: 'exp-skill', parentUuid: null, vendorSessionId: 'v1', kind: 'expansion', text: 'Base directory for this skill: /home/user/.claude/skills/foo' }),
      JSON.stringify({ ts: 1400, uuid: 'exp-cmd', parentUuid: null, vendorSessionId: 'v1', kind: 'expansion', text: truncatedSlashExpansion, truncated: true }),
      'corrupt json line that must be skipped',
      JSON.stringify({ ts: 2000, uuid: 'u-2000', parentUuid: null, vendorSessionId: 'v1', kind: 'prompt', text: 'Avoid touch controls where possible', truncated: true }),
      promptLine(2500, '   '),
      promptLine(3000, 'Keep buttons tactile'),
      JSON.stringify({ ts: 4000, uuid: null, parentUuid: null, vendorSessionId: 'v1', kind: 'system_delivery', textHash: hashSystemDeliveryText('Build a tilt puzzle game for a 5 year old') }),
      promptLine(4005, 'Build a tilt puzzle game for a 5 year old'),
    ].join('\n')}\n`,
    'utf8',
  );
  await fs.promises.writeFile(
    path.join(tracesDir, `${childId}.jsonl`),
    `${promptLine(1500, 'Parent rewritten brief that must not shadow root steering')}\n`,
    'utf8',
  );

  const root = new Session({ id: rootId, name: 'Root', path: repoDir, ptySpawn: () => fakePty() });
  const child = new Session({ id: childId, name: 'Child', path: repoDir, ptySpawn: () => fakePty(), parent: { sessionId: rootId, box: null }, ephemeral: true });
  const grandChild = new Session({ id: grandChildId, name: 'Grandchild', path: repoDir, ptySpawn: () => fakePty(), parent: { sessionId: childId, box: null }, ephemeral: true });
  const sessionsById = new Map([
    [root.id, root],
    [child.id, child],
    [grandChild.id, grandChild],
  ]);

  const config = { ...DEFAULT_CONFIG, agentApi: { enabled: true }, projects: [] };
  const agentApi = createAgentApiWiring({
    config,
    agentSessions: new Map(),
    findSessionById: (sessionId) => sessionsById.get(sessionId) ?? null,
    listAllSessions: () => [...sessionsById.values()],
    listBoardSessions: () => [...sessionsById.values()],
    makeSession: () => { throw new Error('unused'); },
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
    const caller = sessionsById.get(sessionId);
    let body = '';
    request.on('data', (chunk) => { body += String(chunk); });
    request.on('end', () => {
      if (!caller) {
        response.writeHead(404, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: false, error: 'unknown session' }));
        return;
      }
      agentApi.handle(caller, verb, parseBodyObject(body)).then(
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
    const childResult = await runCliForSession(port, childId, ['steering']);
    assert.equal(childResult.code, 0);
    assert.deepEqual(JSON.parse(childResult.output), {
      ok: true,
      rootSessionId: rootId,
      prompts: [
        { index: 1, ts: 1000, text: 'Build a tilt puzzle game for a 5 year old' },
        { index: 2, ts: 1400, text: '/specifying Add steering provenance', truncated: true },
        { index: 3, ts: 2000, text: 'Avoid touch controls where possible', truncated: true },
        { index: 4, ts: 3000, text: 'Keep buttons tactile' },
      ],
      total: 4,
      truncated: false,
    });

    const grandChildResult = await runCliForSession(port, grandChildId, ['steering', '--since', '2', '--limit', '1']);
    assert.equal(grandChildResult.code, 0);
    assert.deepEqual(JSON.parse(grandChildResult.output), {
      ok: true,
      rootSessionId: rootId,
      prompts: [{ index: 3, ts: 2000, text: 'Avoid touch controls where possible', truncated: true }],
      total: 4,
      truncated: true,
    });

    const invalidReply = await agentApi.handle(child, 'steering', { limit: 99 });
    assert.equal(invalidReply.status, 400);
    assert.equal(invalidReply.body.ok, false);

    assert.equal(isLandedDeliverySettlement('submitted'), true);
    assert.equal(isLandedDeliverySettlement('pasted'), true);
    assert.equal(isLandedDeliverySettlement('withheld'), true);
    assert.equal(isLandedDeliverySettlement('expired'), false);
    assert.equal(isLandedDeliverySettlement('dropped'), false);

    const badSinceCli = await runCliForSession(port, childId, ['steering', '--since', 'abc']);
    assert.notEqual(badSinceCli.code, 0);
    const badLimitCli = await runCliForSession(port, childId, ['steering', '--limit', '-5']);
    assert.notEqual(badLimitCli.code, 0);
  } finally {
    root.destroy();
    child.destroy();
    grandChild.destroy();
    ingress.closeAllConnections();
    await closeServer(ingress);
    await fs.promises.rm(tracesDir, { recursive: true, force: true });
    await fs.promises.rm(repoDir, { recursive: true, force: true });
  }
});
