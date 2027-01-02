import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Socket } from 'node:net';

import { createAgentApiWiring } from '../server/agent-api-wiring.ts';
import { createBackend } from '../server/backend/backend.ts';
import { DEFAULT_CONFIG } from '../server/config-store.ts';
import { parseJsonBody } from '../server/http-body.ts';
import { packageVersion } from '../server/runtime-paths.ts';
import { createSessionDocsWiring } from '../server/session/session-docs-wiring.ts';
import { AgentReadReply } from '../shared/contracts/session.ts';
import { MachineSpawnRequest, OUTPUT_CONTRACT_MIN_PROTOCOL } from '../shared/contracts/machines.ts';
import { SpawnedChildFile } from '../shared/contracts/spawned-children.ts';
import { STATES } from '../shared/states.ts';
import { fakePty } from './helpers/fake-pty.ts';
import { closeServer, listenOnLoopback } from './helpers/http-server.ts';
import { agentIngressBase, settleBackendShutdown } from './helpers/lanes.ts';
import type { Backend } from './helpers/lanes.ts';
import { createMachine, environmentRestorer, linkFakeMachine, listMachines, REPO_ROOT } from './helpers/machine-pair.ts';
import { Session } from '../session/sessions.ts';
import { installRestartableClaude } from './helpers/restartable-claude.ts';
import { AGENT_DEADLINE_MS, post, restartableServer, sessionOf, workingLead } from './helpers/restartable-server.ts';
import { waitFor } from './helpers/wait-for.ts';

const AUDIT_SCHEMA = {
  type: 'object',
  required: ['verdict', 'findings'],
  additionalProperties: false,
  properties: {
    verdict: { enum: ['pass', 'fail'] },
    score: { type: 'integer', minimum: 0, maximum: 100 },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        required: ['file', 'severity'],
        additionalProperties: false,
        properties: {
          file: { type: 'string', minLength: 1 },
          severity: { enum: ['low', 'high'] },
          note: { type: 'string', nullable: true },
        },
      },
    },
  },
} as const;

async function postRawJson(backend: Backend, session: Session, verb: string, rawJsonBody: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const reply = await fetch(`${await agentIngressBase(backend)}/agent/${session.id}/${verb}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${session.agentToken}` },
    body: rawJsonBody,
  });
  return { status: reply.status, body: await reply.json() as Record<string, unknown> };
}

function stringField(record: Record<string, unknown>, fieldName: string): string {
  const value = record[fieldName];
  assert.equal(typeof value, 'string', `expected string field ${fieldName} in ${JSON.stringify(record)}`);
  return value as string;
}

async function readMessages(backend: Backend, session: Session): Promise<string[]> {
  const reply = AgentReadReply.parse(await post(backend, session, 'read', {}));
  return reply.channels.flatMap(({ entries }) => entries.map(({ text }) => text));
}

function buildDeepSchema(depth: number): Record<string, unknown> {
  let inner: Record<string, unknown> = { type: 'string' };
  for (let level = 0; level < depth; level += 1) {
    inner = { type: 'array', items: inner };
  }
  return inner;
}

function buildDuplicateTypeBomb(depth: number, fanout: number): Record<string, unknown> {
  let inner: Record<string, unknown> = { type: 'string' };
  for (let level = 0; level < depth; level += 1) {
    inner = { type: Array(fanout).fill('array'), items: inner };
  }
  return inner;
}

function buildWideSchema(propertyCount: number): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  for (let index = 0; index < propertyCount; index += 1) {
    properties[`f${index}`] = { type: 'boolean' };
  }
  return { type: 'object', properties };
}

test('outputContract enforces JSON Schema on child sends, keeps clean taskTitle, preserves reportPhase, and survives restart', async (testContext) => {
  const { folder, launches, boot, stop } = await restartableServer(testContext, installRestartableClaude);
  const before = await boot();
  const { lead } = await workingLead(before);

  const spawned = await postRawJson(before, lead, 'spawn', JSON.stringify({
    name: 'auditor',
    prompt: 'Audit auth module',
    outputContract: AUDIT_SCHEMA,
  }));
  assert.equal(spawned.status, 200, JSON.stringify(spawned.body));
  const auditorId = stringField(spawned.body, 'sessionId');
  const auditor = sessionOf(before, auditorId);
  await waitFor(() => auditor.state === STATES.RUNNING && auditor.resumeSessionId !== null, 'auditor started', AGENT_DEADLINE_MS);

  assert.equal(auditor.name, 'Audit auth module', 'outputContract brief does not pollute automatic taskTitle');
  const launch = launches().find(({ prompt }) => prompt.includes('Audit auth module'));
  assert.ok(launch, 'auditor launched with brief');
  assert.ok(launch.prompt.includes('Output contract (required):'), 'opening brief names output contract');
  assert.ok(launch.prompt.includes('"verdict"'), 'opening brief embeds contract schema');

  const proseReply = await postRawJson(before, auditor, 'send', JSON.stringify({ words: ['looks good to me'] }));
  assert.equal(proseReply.status, 400);
  assert.match(stringField(proseReply.body, 'error'), /\$ must be valid JSON/);

  const fencedReply = await postRawJson(before, auditor, 'send', JSON.stringify({ words: ['```json\n{"verdict":"pass","findings":[]}\n```'] }));
  assert.equal(fencedReply.status, 400);
  assert.match(stringField(fencedReply.body, 'error'), /without markdown fences/);

  const invalidFields = await postRawJson(before, auditor, 'send', JSON.stringify({
    words: [JSON.stringify({ verdict: 'maybe', score: 150, findings: [{ file: '' }] })],
  }));
  assert.equal(invalidFields.status, 400);
  const invalidError = stringField(invalidFields.body, 'error');
  assert.match(invalidError, /\$\.verdict/);
  assert.match(invalidError, /\$\.findings\[0\]\.file/);
  assert.match(invalidError, /\$\.findings\[0\]\.severity/);

  const extraField = await postRawJson(before, auditor, 'send', JSON.stringify({
    words: [JSON.stringify({ verdict: 'pass', findings: [], unexpected: true })],
  }));
  assert.equal(extraField.status, 400);
  assert.equal((await readMessages(before, lead)).length, 0, 'invalid sends never post to parent mailbox');

  fs.writeFileSync(path.join(folder, 'bin', `finish-${auditor.resumeSessionId}`), '');
  const drainedStopNotes: string[] = [];
  await waitFor(async () => {
    drainedStopNotes.push(...await readMessages(before, lead));
    return drainedStopNotes.some((text) => text.includes('without reporting back'));
  }, 'unfinished stop note fired while reportPhase stayed open', AGENT_DEADLINE_MS);

  const helperSpawn = await postRawJson(before, lead, 'spawn', JSON.stringify({ name: 'helper', prompt: 'Assist auditor' }));
  assert.equal(helperSpawn.status, 200);
  const helperId = stringField(helperSpawn.body, 'sessionId');
  await waitFor(() => sessionOf(before, helperId).state === STATES.RUNNING, 'helper started', AGENT_DEADLINE_MS);
  const siblingReply = await postRawJson(before, auditor, 'send', JSON.stringify({ to: helperId, words: ['plain sibling note'] }));
  assert.equal(siblingReply.status, 200, 'sibling send is not restricted by parent outputContract');

  await stop();
  const after = await boot();
  const returnedLead = sessionOf(after, 'lead');
  const returnedAuditor = sessionOf(after, auditorId);
  await waitFor(() => returnedAuditor.state === STATES.RUNNING || returnedAuditor.isBetweenTurns(), 'auditor returned after restart', AGENT_DEADLINE_MS);

  const postRestartInvalid = await postRawJson(after, returnedAuditor, 'send', JSON.stringify({ words: ['{"verdict":"bad","findings":[]}'] }));
  assert.equal(postRestartInvalid.status, 400, 'outputContract persists across server restarts');

  const duplicateKeyReply = await postRawJson(after, returnedAuditor, 'send', JSON.stringify({
    words: ['{"verdict":"SMUGGLED_DUPLICATE","verdict":"pass","score":95,"findings":[{"file":"server/auth.ts","severity":"low","note":null}]}'],
  }));
  assert.equal(duplicateKeyReply.status, 200, JSON.stringify(duplicateKeyReply.body));

  const parentMessages = await readMessages(after, returnedLead);
  const expectedCanonical = JSON.stringify({ verdict: 'pass', score: 95, findings: [{ file: 'server/auth.ts', severity: 'low', note: null }] });
  assert.ok(parentMessages.includes(expectedCanonical), 'parent reads canonicalized JSON without duplicate-key smuggling');
  assert.ok(parentMessages.every((text) => !text.includes('SMUGGLED_DUPLICATE')), 'smuggled duplicate key never reaches parent');
});

test('outputContract blocks reply __proto__ smuggling, uniqueItems stack overflow, and Object.prototype optional fields', async (testContext) => {
  const { boot } = await restartableServer(testContext, installRestartableClaude);
  const backend = await boot();
  const { lead } = await workingLead(backend);

  const catchallSpawn = await postRawJson(backend, lead, 'spawn', JSON.stringify({
    name: 'catchall-worker',
    prompt: 'Return metrics map',
    outputContract: {
      type: 'object',
      required: ['verdict'],
      properties: { verdict: { enum: ['pass', 'fail'] }, toString: { type: 'string' } },
      additionalProperties: { type: 'number' },
    },
  }));
  assert.equal(catchallSpawn.status, 200, JSON.stringify(catchallSpawn.body));
  const catchallChild = sessionOf(backend, stringField(catchallSpawn.body, 'sessionId'));
  await waitFor(() => catchallChild.state === STATES.RUNNING, 'catchall child started', AGENT_DEADLINE_MS);

  const protoSmuggle = await postRawJson(backend, catchallChild, 'send', JSON.stringify({
    words: ['{"verdict":"pass","__proto__":"smuggled"}'],
  }));
  assert.equal(protoSmuggle.status, 400, 'child reply with __proto__ rejected under catchall schema');
  assert.equal((await readMessages(backend, lead)).length, 0);

  const optionalProtoField = await postRawJson(backend, catchallChild, 'send', JSON.stringify({
    words: ['{"verdict":"pass"}'],
  }));
  assert.equal(optionalProtoField.status, 200, 'omitted optional toString property does not read Object.prototype');

  const uniqueSpawn = await postRawJson(backend, lead, 'spawn', JSON.stringify({
    name: 'unique-worker',
    prompt: 'Return unique list',
    outputContract: { type: 'array', items: { type: 'number' }, uniqueItems: true },
  }));
  assert.equal(uniqueSpawn.status, 200, JSON.stringify(uniqueSpawn.body));
  const uniqueChild = sessionOf(backend, stringField(uniqueSpawn.body, 'sessionId'));
  await waitFor(() => uniqueChild.state === STATES.RUNNING, 'unique child started', AGENT_DEADLINE_MS);

  const deepNesting = '['.repeat(5000) + '1' + ']'.repeat(5000);
  const deepReply = await postRawJson(backend, uniqueChild, 'send', JSON.stringify({ words: [deepNesting] }));
  assert.equal(deepReply.status, 400, 'deep JSON under uniqueItems returns HTTP 400 instead of 500 RangeError');

  const nonFiniteReply = await postRawJson(backend, uniqueChild, 'send', JSON.stringify({ words: ['[1e309,-1e309]'] }));
  assert.equal(nonFiniteReply.status, 400, 'non-finite JSON numbers (1e309 -> Infinity) are rejected before uniqueItems and JSON.stringify');

  const wideObj = Object.fromEntries(Array.from({ length: 260 }, (_, index) => [`k${index}`, index]));
  const wideObjReply = await postRawJson(backend, catchallChild, 'send', JSON.stringify({ words: [JSON.stringify({ verdict: 'pass', ...wideObj })] }));
  assert.equal(wideObjReply.status, 400, 'child reply object with >256 keys is rejected');

  const expandedSpawn = await postRawJson(backend, lead, 'spawn', JSON.stringify({
    name: 'expand-worker',
    prompt: 'Return numbers and summary',
    outputContract: {
      type: 'object',
      required: ['summary', 'nums'],
      additionalProperties: false,
      properties: {
        summary: { type: 'string' },
        nums: { type: 'array', items: { type: 'number' } },
      },
    },
  }));
  assert.equal(expandedSpawn.status, 200, JSON.stringify(expandedSpawn.body));
  const expandedChild = sessionOf(backend, stringField(expandedSpawn.body, 'sessionId'));
  await waitFor(() => expandedChild.state === STATES.RUNNING, 'expand child started', AGENT_DEADLINE_MS);
  const rawExpandingJson = `{"summary":"${'s'.repeat(30_000)}","nums":[${Array(1800).fill('1e20').join(',')}]}`;
  assert.ok(rawExpandingJson.length < 45_000, 'raw payload stays well below 64 KiB ingress cap');
  const expandedReply = await postRawJson(backend, expandedChild, 'send', JSON.stringify({
    words: [rawExpandingJson.slice(0, 15_000), rawExpandingJson.slice(15_000, 30_000), rawExpandingJson.slice(30_000)],
  }));
  assert.equal(expandedReply.status, 400, 'canonical JSON expansion past 65536 chars is refused before posting');
  assert.match(stringField(expandedReply.body, 'error'), /canonical JSON exceeds 65536 characters/);
});

test('outputContract rejects adversarial, fail-open, and oversized schemas across spawn, MachineSpawnRequest, and persistence', async (testContext) => {
  const { boot } = await restartableServer(testContext, installRestartableClaude);
  const backend = await boot();
  const { lead } = await workingLead(backend);

  const adversarialBodies: readonly { label: string; rawBody: string }[] = [
    { label: 'empty schema', rawBody: JSON.stringify({ prompt: 'work', outputContract: {} }) },
    { label: 'metadata-only schema', rawBody: JSON.stringify({ prompt: 'work', outputContract: { title: 'only title' } }) },
    { label: '$ref keyword', rawBody: JSON.stringify({ prompt: 'work', outputContract: { $ref: '#/definitions/x' } }) },
    { label: '$defs keyword', rawBody: JSON.stringify({ prompt: 'work', outputContract: { $defs: { a: { type: 'string' } }, type: 'string' } }) },
    { label: 'ReDoS pattern', rawBody: JSON.stringify({ prompt: 'work', outputContract: { type: 'string', pattern: '(a+)+$' } }) },
    { label: 'patternProperties', rawBody: JSON.stringify({ prompt: 'work', outputContract: { type: 'object', patternProperties: { '^a': { type: 'string' } } } }) },
    { label: 'duplicate type-array DoS bomb', rawBody: JSON.stringify({ prompt: 'work', outputContract: buildDuplicateTypeBomb(10, 10) }) },
    { label: 'mixed object+array type array', rawBody: JSON.stringify({ prompt: 'work', outputContract: { type: ['object', 'array'] } }) },
    { label: 'top-level __proto__ >16 KiB', rawBody: `{"prompt":"work","outputContract":{"__proto__":"${'a'.repeat(18 * 1024)}","type":"string"}}` },
    { label: '__proto__ property', rawBody: '{"prompt":"work","outputContract":{"type":"object","properties":{"__proto__":{"type":"string"}}}}' },
    { label: 'constructor key', rawBody: '{"prompt":"work","outputContract":{"type":"object","properties":{"constructor":{"type":"string"}}}}' },
    { label: 'prototype in required', rawBody: JSON.stringify({ prompt: 'work', outputContract: { type: 'object', required: ['prototype'] } }) },
    { label: 'non-primitive object const', rawBody: JSON.stringify({ prompt: 'work', outputContract: { const: { ok: true } } }) },
    { label: 'non-primitive array const', rawBody: JSON.stringify({ prompt: 'work', outputContract: { const: [1, 2] } }) },
    { label: 'non-primitive enum', rawBody: JSON.stringify({ prompt: 'work', outputContract: { enum: [{ ok: true }] } }) },
    { label: 'type-mismatched enum', rawBody: JSON.stringify({ prompt: 'work', outputContract: { type: 'string', enum: ['a', 42] } }) },
    { label: 'untyped structural properties', rawBody: JSON.stringify({ prompt: 'work', outputContract: { properties: { verdict: { enum: ['pass', 'fail'] } }, required: ['verdict'] } }) },
    { label: 'required absent from properties', rawBody: JSON.stringify({ prompt: 'work', outputContract: { type: 'object', required: ['verdict'] } }) },
    { label: 'array minItems without items', rawBody: JSON.stringify({ prompt: 'work', outputContract: { type: 'array', minItems: 1, maxItems: 2 } }) },
    { label: 'multiple sibling combinators', rawBody: JSON.stringify({ prompt: 'work', outputContract: { anyOf: [{ type: 'string' }], oneOf: [{ type: 'number' }] } }) },
    { label: 'combinator mixed with type', rawBody: JSON.stringify({ prompt: 'work', outputContract: { type: 'object', oneOf: [{ type: 'object' }] } }) },
    { label: 'allOf strict branch', rawBody: JSON.stringify({ prompt: 'work', outputContract: { allOf: [{ type: 'object', additionalProperties: false, properties: { a: { type: 'number' } } }] } }) },
    { label: 'allOf nested anyOf strict branch', rawBody: JSON.stringify({ prompt: 'work', outputContract: { allOf: [{ type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }, { anyOf: [{ type: 'object', properties: { kind: { const: 'ok' } }, required: ['kind'], additionalProperties: false }] }] } }) },
    { label: 'allOf nested oneOf strict branch', rawBody: JSON.stringify({ prompt: 'work', outputContract: { allOf: [{ oneOf: [{ type: 'object', properties: { kind: { const: 'ok' } }, required: ['kind'], additionalProperties: false }] }] } }) },
    { label: 'nested allOf inside allOf', rawBody: JSON.stringify({ prompt: 'work', outputContract: { allOf: [{ allOf: [{ type: 'object', properties: { a: { type: 'string' } } }] }] } }) },
    { label: 'nested allOf via anyOf inside allOf', rawBody: JSON.stringify({ prompt: 'work', outputContract: { allOf: [{ anyOf: [{ allOf: [{ type: 'object', properties: { a: { type: 'string' } } }] }] }] } }) },
    { label: 'allOf > 8 branches', rawBody: JSON.stringify({ prompt: 'work', outputContract: { allOf: Array.from({ length: 9 }, () => ({ type: 'object', properties: { a: { type: 'string' } } })) } }) },
    { label: 'total allOf branches > 16 across anyOf', rawBody: JSON.stringify({ prompt: 'work', outputContract: { anyOf: Array.from({ length: 3 }, () => ({ allOf: Array.from({ length: 6 }, () => ({ type: 'object', properties: { a: { type: 'string' } } })) })) } }) },
    { label: 'enum > 64 values', rawBody: JSON.stringify({ prompt: 'work', outputContract: { enum: Array.from({ length: 65 }, (_, index) => index) } }) },
    { label: 'anyOf > 16 branches', rawBody: JSON.stringify({ prompt: 'work', outputContract: { anyOf: Array.from({ length: 17 }, (_, index) => ({ const: index })) } }) },
    { label: 'total expanded union branches > 64', rawBody: JSON.stringify({ prompt: 'work', outputContract: { anyOf: Array.from({ length: 12 }, () => ({ type: ['string', 'number', 'integer', 'boolean', 'array', 'null'] })) } }) },
    { label: 'oversized >16 KiB', rawBody: JSON.stringify({ prompt: 'work', outputContract: { type: 'string', description: 'a'.repeat(17 * 1024) } }) },
    { label: 'depth >16', rawBody: JSON.stringify({ prompt: 'work', outputContract: buildDeepSchema(18) }) },
    { label: 'nodes >256', rawBody: JSON.stringify({ prompt: 'work', outputContract: buildWideSchema(270) }) },
    { label: 'unknown type', rawBody: JSON.stringify({ prompt: 'work', outputContract: { type: 'bogus' } }) },
    { label: 'negative minLength', rawBody: JSON.stringify({ prompt: 'work', outputContract: { type: 'string', minLength: -1 } }) },
    { label: 'non-positive multipleOf', rawBody: JSON.stringify({ prompt: 'work', outputContract: { type: 'number', multipleOf: 0 } }) },
    { label: 'empty enum', rawBody: JSON.stringify({ prompt: 'work', outputContract: { enum: [] } }) },
    { label: 'empty oneOf', rawBody: JSON.stringify({ prompt: 'work', outputContract: { oneOf: [] } }) },
  ];

  for (const { label, rawBody } of adversarialBodies) {
    const reply = await postRawJson(backend, lead, 'spawn', rawBody);
    assert.equal(reply.status, 400, `expected 400 for ${label}, got ${reply.status}: ${JSON.stringify(reply.body)}`);
    assert.equal(reply.body.ok, false, `expected ok:false for ${label}`);
  }

  const validRemote = MachineSpawnRequest.safeParse({
    childId: 'agent-spawn-11111111-2222-3333-4444-555555555555',
    childName: 'remote-auditor',
    parent: { id: 'lead', name: 'lead', skipsPermissions: false, saneYolo: false },
    repositoryKey: 'octo/repo',
    integrationBranch: null,
    work: { prompt: 'audit', agent: 'claude-code' },
    outputContract: { target: 'openapi-3.0', schema: { oneOf: [{ type: 'string' }, { type: 'number' }] } },
  });
  assert.equal(validRemote.success, true, 'MachineSpawnRequest accepts valid dialect-tagged combinator outputContract');

  const invalidRemote = MachineSpawnRequest.safeParse({
    childId: 'agent-spawn-11111111-2222-3333-4444-555555555555',
    childName: 'remote-auditor',
    parent: { id: 'lead', name: 'lead', skipsPermissions: false, saneYolo: false },
    repositoryKey: 'octo/repo',
    integrationBranch: null,
    work: { prompt: 'audit', agent: 'claude-code' },
    outputContract: { target: 'openapi-3.0', schema: { type: 'string', pattern: '(a+)+$' } },
  });
  assert.equal(invalidRemote.success, false, 'MachineSpawnRequest rejects forbidden pattern keyword');

  const protoRemote = MachineSpawnRequest.safeParse(parseJsonBody(
    `{"childId":"agent-spawn-11111111-2222-3333-4444-555555555555","childName":"remote-auditor","parent":{"id":"lead","name":"lead","skipsPermissions":false,"saneYolo":false},"repositoryKey":"octo/repo","integrationBranch":null,"work":{"prompt":"audit","agent":"claude-code"},"outputContract":{"target":"openapi-3.0","schema":{"__proto__":"${'a'.repeat(18 * 1024)}","type":"string"}}}`,
  ));
  assert.equal(protoRemote.success, false, 'MachineSpawnRequest rejects top-level __proto__ > 16 KiB without z.record stripping');

  const persistedLarge = SpawnedChildFile.safeParse({
    version: 1,
    child: {
      project: { id: 'agent-spawn-11111111-2222-3333-4444-555555555555', name: 'auditor', path: '/tmp/repo' },
      agentId: 'claude-code',
      agentDepth: 1,
      parentId: 'lead',
      brief: 'audit',
      doneMeans: [],
      outputContract: { target: 'openapi-3.0', schema: buildWideSchema(300) },
      usesBrowserExtension: false,
      hadWorktree: false,
      ending: null,
      reportPhase: 'open',
      toParent: { unread: [], nextSeq: 1, droppedCount: 0 },
      toChild: { unread: [], nextSeq: 1, droppedCount: 0 },
    },
  });
  assert.equal(persistedLarge.success, true, 'persisted SpawnedChildFile stays decoupled from ingress node caps');
});

test('remote spawn with outputContract refuses a protocol-25 linked machine without sending work.outputContract', async (testContext) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-contract-proto-'));
  const restoreEnvironment = environmentRestorer('GLIMMERVOID_CONFIG', 'GLIMMERVOID_HOME');
  const home = await createMachine(folder, 'home', ['repo'], { repo: 'https://github.com/octo/repo.git' });
  process.env.GLIMMERVOID_CONFIG = home.configPath;
  process.env.GLIMMERVOID_HOME = home.folder;
  const [localServer, remoteServer] = [http.createServer(), http.createServer()];
  const homeBackend = createBackend(localServer, { staticDir: path.join(REPO_ROOT, 'public') });
  localServer.on('request', homeBackend.app);
  await listenOnLoopback(localServer, home.localPort);
  homeBackend.remote.attach(remoteServer);
  const remoteSockets = new Set<Socket>();
  remoteServer.on('connection', (socket) => { remoteSockets.add(socket); socket.once('close', () => { remoteSockets.delete(socket); }); });
  await listenOnLoopback(remoteServer, home.remotePort);
  homeBackend.remote.markBound(home.remotePort);
  testContext.after(async () => {
    await settleBackendShutdown(homeBackend);
    for (const server of [localServer, remoteServer]) { server.closeAllConnections(); await closeServer(server); }
    for (const socket of remoteSockets) socket.destroy();
    restoreEnvironment();
    fs.rmSync(folder, { recursive: true, force: true });
  });
  const spawnRequests: string[] = [];
  const peer25Info = { protocol: OUTPUT_CONTRACT_MIN_PROTOCOL - 1, minProtocol: OUTPUT_CONTRACT_MIN_PROTOCOL - 1, name: 'peer25', build: `${packageVersion()}+test`, liveSessionCount: 0, memoryAvailableMb: null, nextSessionWakeAt: null };
  await linkFakeMachine(testContext, home, 'peer25', [{ type: 'rows', info: peer25Info, changed: [], removedIds: [] }], {
    infoAnswer: peer25Info,
    answerPage: (request, response) => {
      spawnRequests.push(request.url ?? '');
      response.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, error: 'unexpected request' }));
    },
  });
  await waitFor(async () => (await listMachines(testContext, home)).some((entry) => entry.entry.name === 'peer25' && entry.state === 'connected' && entry.info?.protocol === OUTPUT_CONTRACT_MIN_PROTOCOL - 1), 'protocol-25 peer connects', 10_000);
  const lead = sessionOf(homeBackend, 'home-repo');
  const refused = await postRawJson(homeBackend, lead, 'spawn', JSON.stringify({ prompt: 'audit', machine: 'peer25', outputContract: AUDIT_SCHEMA }));
  assert.equal(refused.status, 409, `expected 409 for older protocol peer, got ${refused.status}: ${JSON.stringify(refused.body)}`);
  assert.match(typeof refused.body.error === 'string' ? refused.body.error : '', new RegExp(`protocol ${OUTPUT_CONTRACT_MIN_PROTOCOL}`));
  assert.deepEqual(spawnRequests, [], 'home must not send MachineSpawnRequest with work.outputContract to a protocol-25 peer');
});

test('send --to <parent> enforces outputContract across async resolveSendWords even on child teardown or parent replacement', async (testContext) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-contract-send-to-'));
  const repoDir = path.join(folder, 'repo');
  const tracesDir = path.join(folder, 'traces');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(tracesDir, { recursive: true });
  testContext.after(() => { fs.rmSync(folder, { recursive: true, force: true }); });

  const makeFakeSession = (id: string, name: string): Session => {
    const session = new Session({ id, name, path: repoDir, ptySpawn: () => fakePty(), spawnCommand: { path: process.execPath, kind: 'exe' } });
    session.write = () => {};
    return session;
  };
  let activeParent = makeFakeSession('lead-parent', 'lead parent');
  const agentSessions = new Map<string, Session>();
  const wiring = createAgentApiWiring({
    config: { ...DEFAULT_CONFIG, projects: [] },
    agentSessions,
    listAllSessions: () => [activeParent, ...agentSessions.values()],
    listBoardSessions: () => [activeParent],
    makeSession: (project) => makeFakeSession(project.id, project.name),
    wireSessionEvents: () => {},
    closeSessionDataClients: () => {},
    broadcastControl: () => {},
    spawnGate: { run: (task: () => unknown) => Promise.resolve(task()) },
    sessionDocs: createSessionDocsWiring({ broadcastControl: () => {} }),
    tracesDirectory: tracesDir,
    logger: { warn: () => {} },
  });
  const startSession = async (session: Session) => {
    await session.start();
    session.transition('first_output');
  };
  await startSession(activeParent);
  wiring.watchSessionWakes(activeParent);
  fs.writeFileSync(
    path.join(tracesDir, 'lead-parent.jsonl'),
    `${JSON.stringify({ kind: 'prompt', ts: 1000, uuid: null, parentUuid: null, vendorSessionId: 'v1', text: 'check auth' })}\n`,
  );

  const spawnOne = async (name: string) => {
    const reply = await wiring.handle(activeParent, 'spawn', { name, prompt: `Audit ${name}`, outputContract: AUDIT_SCHEMA });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    const childId = stringField(reply.body as Record<string, unknown>, 'sessionId');
    const child = agentSessions.get(childId);
    assert.ok(child, 'spawned child registered in agentSessions');
    child.transition('first_output');
    return child;
  };

  const childA = await spawnOne('direct-to-parent');
  testContext.after(() => {
    activeParent.destroy();
    for (const session of agentSessions.values()) session.destroy();
  });

  const invalidDirect = await wiring.handle(childA, 'send', { to: 'lead-parent', words: ['not json prose'] });
  assert.equal(invalidDirect.status, 400, 'send --to <parent> rejects non-matching prose');
  const validDirect = await wiring.handle(childA, 'send', {
    to: 'lead-parent',
    words: [JSON.stringify({ verdict: 'pass', findings: [] })],
  });
  assert.equal(validDirect.status, 200, 'send --to <parent> accepts matching JSON');
  const drainedA = AgentReadReply.parse((await wiring.handle(activeParent, 'read', {})).body);
  assert.deepEqual(drainedA.channels.flatMap(({ entries }) => entries.map(({ text }) => text)), ['{"verdict":"pass","findings":[]}']);

  const childB = await spawnOne('closing-mid-send');
  const pendingCloseSend = wiring.handle(childB, 'send', {
    to: 'lead-parent',
    words: ['unvalidated prose during close'],
    operatorMessages: [1],
  });
  const closedB = await wiring.handle(activeParent, 'close', { child: childB.id, discard: true });
  assert.equal(closedB.status, 200, JSON.stringify(closedB.body));
  const closeSendReply = await pendingCloseSend;
  assert.equal(closeSendReply.status, 409, `send --to <parent> must refuse after child teardown, got ${closeSendReply.status}: ${JSON.stringify(closeSendReply.body)}`);
  const drainedB = AgentReadReply.parse((await wiring.handle(activeParent, 'read', {})).body);
  assert.equal(drainedB.channels.flatMap(({ entries }) => entries).some(({ text }) => text.includes('unvalidated prose during close')), false);

  const childC = await spawnOne('parent-replaced-mid-send');
  const replacementParent = makeFakeSession('lead-parent', 'lead parent');
  await startSession(replacementParent);
  wiring.watchSessionWakes(replacementParent);
  testContext.after(() => { replacementParent.destroy(); });
  const pendingReplaceSend = wiring.handle(childC, 'send', {
    to: 'lead-parent',
    words: ['unvalidated prose during parent replace'],
    operatorMessages: [1],
  });
  const oldParent = activeParent;
  oldParent.destroy('replaced');
  activeParent = replacementParent;
  const replaceSendReply = await pendingReplaceSend;
  assert.equal(replaceSendReply.status, 409, `send --to <parent> must never fall through to sendToPeer on parent replacement, got ${replaceSendReply.status}: ${JSON.stringify(replaceSendReply.body)}`);
  assert.match(stringField(replaceSendReply.body as Record<string, unknown>, 'error'), /this spawned session has ended/);
  const drainedReplacement = AgentReadReply.parse((await wiring.handle(replacementParent, 'read', {})).body);
  assert.deepEqual(drainedReplacement.channels, [], 'replacement parent peer inbox must stay empty');
});
