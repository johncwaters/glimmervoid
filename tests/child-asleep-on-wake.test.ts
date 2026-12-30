import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { createAgentApiWiring } from '../server/agent-api-wiring.ts';
import { createAgentIngressApp } from '../server/backend/backend-http.ts';
import { DEFAULT_CONFIG } from '../server/config-store.ts';
import { createSessionDocsWiring } from '../server/session/session-docs-wiring.ts';
import { createSpawnGate } from '../server/spawn-gate.ts';
import type { Session } from '../session/sessions.ts';
import { AgentReadReply } from '../shared/contracts/session.ts';
import { STATES } from '../shared/states.ts';
import { capturingPty } from './helpers/fake-pty.ts';
import { recordingSessionFactory } from './helpers/fake-session.ts';
import { boundPort, closeServer, listenOnLoopback } from './helpers/http-server.ts';

async function startAgentServer(context: TestContext) {
  const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-child-asleep-'));
  const factory = recordingSessionFactory();
  const typedToParent: string[] = [];
  let clockOffsetMs = 0;
  const parent = factory.makeSession({ id: 'parent', name: 'parent', path: projectPath });
  parent.transition('user_start');
  parent.transition('spawn_success', { spawnCwdExists: true });
  parent.transition('first_output');
  parent.ptyProcess = capturingPty(typedToParent);
  parent._ptyAlive = true;
  const agentSessions = new Map<string, Session>();
  const wiring = createAgentApiWiring({
    config: DEFAULT_CONFIG,
    agentSessions,
    listAllSessions: () => factory.created,
    listBoardSessions: () => factory.created,
    makeSession: (project, _config, overrides) => factory.makeSession({ ...project, spawnCommand: { path: process.execPath, kind: 'exe' }, ...overrides }),
    wireSessionEvents: () => {},
    closeSessionDataClients: () => {},
    broadcastControl: () => {},
    spawnGate: createSpawnGate(),
    now: () => Date.now() + clockOffsetMs,
    sessionDocs: createSessionDocsWiring({ broadcastControl: () => {} }),
  });
  const server = http.createServer(createAgentIngressApp({
    allowedHosts: [],
    hookRouter: { handle: () => ({ status: 200, reason: 'ok' }) },
    getSession: (id) => factory.created.find((session) => session.id === id) ?? null,
    getUsage: () => ({ ingestStatusline: () => {} }),
    getAgentApi: () => wiring,
  }));
  await listenOnLoopback(server);
  context.after(async () => {
    for (const session of factory.created) session.destroy();
    await closeServer(server);
    fs.rmSync(projectPath, { recursive: true, force: true });
  });
  const ask = async (session: Session, verb: string, body: object): Promise<unknown> => {
    const reply = await fetch(`http://127.0.0.1:${boundPort(server)}/agent/${session.id}/${verb}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${session.agentToken}` },
      body: JSON.stringify(body),
    });
    assert.equal(reply.status, 200);
    return reply.json();
  };

  const spawnChild = async (name: string, done?: string[]): Promise<Session> => {
    await ask(parent, 'spawn', { prompt: `Watch pull request ${name}`, name, ...(done ? { done } : {}) });
    const child = [...agentSessions.values()].at(-1);
    assert.ok(child);
    child.transition('first_output');
    return child;
  };
  const sleepOnWake = async (child: Session) => {
    await ask(child, 'wake', { sub: 'in', when: '1h', text: 'look at the checks again' });
    endTurn(child);
  };
  const notesFrom = async (child: Session) => AgentReadReply.parse(await ask(parent, 'read', { child: child.id })).channels[0]?.entries ?? [];
  return { ask, notesFrom, parent, sleepOnWake, spawnChild, typedToParent, sessionWakes: wiring.sessionWakes, passTime: (ms: number) => { clockOffsetMs += ms; } };
}

function endTurn(child: Session): void {
  child.transition('new_output');
  child.transition('task_complete');
  assert.equal(child.state, STATES.COMPLETE);
}

test('a child asleep on its own wake leaves its parent asleep until it asks, or ends a turn with no wake left', async (context) => {
  const { ask, notesFrom, sleepOnWake, spawnChild, typedToParent } = await startAgentServer(context);
  const child = await spawnChild('one');

  await sleepOnWake(child);
  assert.deepEqual(typedToParent, []);
  const [sleepNote] = await notesFrom(child);
  assert.match(sleepNote?.text ?? '', /finished a turn/);
  assert.equal(sleepNote?.stopReason, undefined);

  child.transition('new_output');
  child.transition('prompt_detected');
  assert.equal(child.state, STATES.WAITING);
  assert.match(typedToParent.join(''), new RegExp(`glimmervoid read ${child.id}`));
  await notesFrom(child);

  await ask(child, 'wake', { sub: 'cancel', wake: 'w1' });
  endTurn(child);
  assert.equal((await notesFrom(child)).at(-1)?.stopReason, 'lost');
});

test('a sleeping child whose wake the operator cancels wakes its parent', async (context) => {
  const { notesFrom, sessionWakes, sleepOnWake, spawnChild, typedToParent } = await startAgentServer(context);
  const child = await spawnChild('one');
  await sleepOnWake(child);

  assert.equal(await sessionWakes.cancelForOperator(child.id, 'w1'), null);

  assert.match(typedToParent.join(''), new RegExp(`glimmervoid read ${child.id}`));
  assert.equal((await notesFrom(child)).at(-1)?.stopReason, 'lost');
});

test('a sleeping child whose wake is missed wakes its parent', async (context) => {
  const { notesFrom, passTime, sessionWakes, sleepOnWake, spawnChild, typedToParent } = await startAgentServer(context);
  const child = await spawnChild('one');
  await sleepOnWake(child);

  passTime(3 * 60 * 60 * 1000);
  const attention = once(child, 'attention-notes');
  sessionWakes.onAlarm();
  await attention;

  assert.match(typedToParent.join(''), new RegExp(`glimmervoid read ${child.id}`));
  assert.equal((await notesFrom(child)).at(-1)?.stopReason, 'lost');
});

test('a child stopped by its usage limit wakes its parent even with a wake pending', async (context) => {
  const { ask, notesFrom, spawnChild, typedToParent } = await startAgentServer(context);
  const child = await spawnChild('one');
  await ask(child, 'wake', { sub: 'in', when: '1h', text: 'look at the checks again' });
  child.transition('new_output');
  child.noteUsageLimit({ resetsAtMs: Date.now() + 2 * 60 * 60 * 1000, window: 'five_hour' });
  endTurn(child);

  assert.match(typedToParent.join(''), new RegExp(`glimmervoid read ${child.id}`));
  assert.match((await notesFrom(child)).at(-1)?.text ?? '', /at its usage limit/);
});

test('two children asleep on wakes with unmet done lines are not reported as stuck', async (context) => {
  const { notesFrom, parent, sleepOnWake, spawnChild, typedToParent } = await startAgentServer(context);
  parent.transition('new_output');
  const children = [await spawnChild('one', ['checks pass']), await spawnChild('two', ['checks pass'])];
  for (const child of children) child.transition('new_output');
  parent.transition('task_complete');
  for (const child of children) await sleepOnWake(child);

  assert.deepEqual(typedToParent, []);
  for (const child of children) assert.equal((await notesFrom(child)).length, 1);
});
