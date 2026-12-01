import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createBackend } from '../server/backend/backend.ts';
import { CONVERSATION_PERMISSION_HOOK_EVENT, ELICITATION_HOOK_EVENT } from '../shared/contracts/session.ts';
import { PLAN_GATE_HOOK_EVENT } from '../shared/contracts/plan-gate.ts';
import { QUESTION_TOOL_HOLD_HOOK_EVENT } from '../shared/contracts/question-manager.ts';
import { closeServer, listenOnLoopback } from './helpers/http-server.ts';
import { agentIngressBase, settleBackendShutdown } from './helpers/lanes.ts';

const CLAUDE_SESSION_ID = 'fall-through-claude';
const CODEX_SESSION_ID = 'fall-through-codex';
const REPLY_DEADLINE_MS = 3000;

const BASH_REQUEST = { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'rm -rf build' } };
const QUESTION_REQUEST = {
  hook_event_name: 'PermissionRequest',
  tool_name: 'AskUserQuestion',
  tool_input: { questions: [{ question: 'Which store?', header: 'Store', multiSelect: false, options: [{ label: 'SQLite' }, { label: 'Postgres' }] }] },
};
const PLAN_REQUEST = { hook_event_name: 'PermissionRequest', tool_name: 'ExitPlanMode', tool_input: { plan: 'Drop the table' } };
const MCP_FORM = { hook_event_name: 'Elicitation', mcp_server_name: 'linear', message: 'Details', mode: 'form', requested_schema: { type: 'object', properties: { title: { type: 'string' } } } };
const MCP_LINK = { hook_event_name: 'Elicitation', mcp_server_name: 'linear', message: 'Sign in', mode: 'url', url: 'https://example.com/oauth' };
const CODEX_QUESTION_REQUEST = { hook_event_name: 'PreToolUse', tool_name: 'request_user_input', tool_input: QUESTION_REQUEST.tool_input };

const TERMINAL_PROMPTS = [
  { name: 'a Claude Code Bash permission request', sessionId: CLAUDE_SESSION_ID, events: ['permissionrequest', CONVERSATION_PERMISSION_HOOK_EVENT], payload: BASH_REQUEST },
  { name: 'a Claude Code question', sessionId: CLAUDE_SESSION_ID, events: ['permissionrequest', CONVERSATION_PERMISSION_HOOK_EVENT], payload: QUESTION_REQUEST },
  { name: 'a Claude Code plan', sessionId: CLAUDE_SESSION_ID, events: ['permissionrequest', CONVERSATION_PERMISSION_HOOK_EVENT, PLAN_GATE_HOOK_EVENT], payload: PLAN_REQUEST },
  { name: 'a Claude Code MCP form', sessionId: CLAUDE_SESSION_ID, events: ['elicitation', ELICITATION_HOOK_EVENT], payload: MCP_FORM },
  { name: 'a Claude Code MCP link', sessionId: CLAUDE_SESSION_ID, events: ['elicitation', ELICITATION_HOOK_EVENT], payload: MCP_LINK },
  { name: 'a Codex shell permission request', sessionId: CODEX_SESSION_ID, events: ['permissionrequest', CONVERSATION_PERMISSION_HOOK_EVENT], payload: BASH_REQUEST },
  { name: 'a Codex question', sessionId: CODEX_SESSION_ID, events: [QUESTION_TOOL_HOLD_HOOK_EVENT], payload: CODEX_QUESTION_REQUEST },
];

test('a config saved with the Chat page on loses that key, and every terminal prompt is left to the agent', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-fall-through-'));
  const projectDirectory = path.join(folder, 'project');
  fs.mkdirSync(projectDirectory);
  const configPath = path.join(folder, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    projects: [{ id: CLAUDE_SESSION_ID, name: 'claude', path: projectDirectory }, { id: CODEX_SESSION_ID, name: 'codex', path: projectDirectory, agent: 'codex' }],
    teams: [],
    repoRoots: [],
    autoResume: false,
    sessionChat: { enabled: true },
  }), 'utf8');
  const previousConfigPath = process.env.GLIMMERVOID_CONFIG;
  process.env.GLIMMERVOID_CONFIG = configPath;
  const server = http.createServer();
  const backend = createBackend(server, { staticDir: null });
  server.on('request', backend.app);
  await listenOnLoopback(server);
  t.after(async () => {
    await settleBackendShutdown(backend);
    server.closeAllConnections();
    await closeServer(server);
    if (previousConfigPath === undefined) delete process.env.GLIMMERVOID_CONFIG;
    if (previousConfigPath !== undefined) process.env.GLIMMERVOID_CONFIG = previousConfigPath;
    fs.rmSync(folder, { recursive: true, force: true });
  });
  const base = await agentIngressBase(backend);

  await t.test('the saved key is gone from disk', () => {
    assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(configPath, 'utf8')), 'sessionChat'), false);
  });

  for (const { name, sessionId, events, payload } of TERMINAL_PROMPTS) {
    for (const event of events) {
      await t.test(`${name} gets no allow, deny or accept on ${event}`, async () => {
        const session = backend.getSession(sessionId);
        assert.ok(session);
        session._hooks.inject();
        const reply = await fetch(`${base}/hook/${sessionId}/${event}?t=${session._hooks.token()}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ session_id: 'vendor-session', ...payload }),
          signal: AbortSignal.timeout(REPLY_DEADLINE_MS),
        });
        assert.equal(reply.status, 200);
        assert.equal(await reply.text(), '');
      });
    }
  }
});
