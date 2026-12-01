import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import {
  applyAgentsListed,
  applyGithubReposReply,
  applyPickAgent,
  applyPickPlace,
  applyPickProjectOption,
  applyProjectFindInput,
  applyProjectFindKeydown,
  applyRepoScanReply,
  applyToggleWorkspaceRepo,
  beginAgentsLoad,
  beginRepoScan,
  buildStartSubmission,
  createInitialAddSessionState,
  projectSlotComboboxOf,
  workspaceComboboxOf,
} from '../public/add-session/add-session-picker-core.ts';

const START_DEPS = { accounts: [], readCloneJob: () => null, suggestName: (base: string) => base, defaultTimeoutMs: 15_000, hasPendingLaunch: false };

function listedState(studioRepoDir: string | null) {
  const load = beginAgentsLoad(createInitialAddSessionState({ isStudio: studioRepoDir !== null, studioRepoDir }));
  const withAgents = applyAgentsListed(load.state, load.loadNumber, {
    type: 'agents-listed',
    agents: ['claude-code', 'codex'].map((id) => ({ id, label: id, resolvable: true, hidden: false })),
  } as ServerMessage, [], () => []);
  const scan = beginRepoScan(withAgents);
  return applyRepoScanReply(scan.state, scan.scanNumber, {
    type: 'repo-roots-scanned',
    directories: [{ root: '/repos', projects: ['alpha', 'beta', 'gamma'].map((name) => ({ path: `/repos/${name}`, name, lastActivityMs: 0 })) }],
    suggestions: [],
  } as ServerMessage, []);
}

function startMessageOf(state: ReturnType<typeof listedState>): Record<string, unknown> {
  const start = buildStartSubmission(state, START_DEPS);
  assert.ok(start.kind === 'request');
  return { ...start.request.message };
}

test('add-session-picker-core starts Studio in its folder, and a GitHub pick clones before starting', () => {
  let state = applyPickAgent(listedState('/repos/studio'), 'claude-code', []);
  assert.equal(startMessageOf(state).path, '/repos/studio');

  const repo = { fullName: 'org/three', cloneUrl: 'https://github.com/org/three.git', isPrivate: true, pushedAt: null };
  state = applyPickPlace(applyGithubReposReply(state, [repo]), 'project');
  const githubOption = projectSlotComboboxOf(state, () => null, () => '', 0).sections.flatMap((section) => section.options).find((option) => option.kind === 'github');
  assert.ok(githubOption);
  assert.equal(buildStartSubmission(applyPickProjectOption(state, githubOption), START_DEPS).kind, 'clone-then-submit');
});

test('add-session-picker-core changes only what was picked, and Find picks a project only on Enter with a query', () => {
  let state = applyPickAgent(listedState(null), 'claude-code', []);
  assert.equal(applyProjectFindKeydown(state, 'Enter', false, false), state);
  state = applyProjectFindInput(state, 'bet');
  const beforeEnter = buildStartSubmission(state, START_DEPS);
  assert.equal(beforeEnter.kind === 'error' && beforeEnter.state.errorText, 'Pick a project.');

  state = applyPickAgent(applyProjectFindKeydown(state, 'Enter', false, false), 'codex', []);
  const projectStart = startMessageOf(state);
  assert.deepEqual([projectStart.agent, projectStart.path], ['codex', '/repos/beta']);

  const rowsBefore = workspaceComboboxOf(state).sections;
  for (const repoPath of ['/repos/gamma', '/repos/alpha']) state = applyToggleWorkspaceRepo(state, repoPath);
  assert.deepEqual(workspaceComboboxOf(state).sections, rowsBefore);
  const shellSeveral = buildStartSubmission(applyPickPlace(applyPickAgent(state, 'shell', []), 'workspace'), START_DEPS);
  assert.equal(shellSeveral.kind, 'error');
  assert.deepEqual(startMessageOf(applyPickPlace(state, 'workspace')).repos, ['/repos/gamma', '/repos/alpha']);
});
