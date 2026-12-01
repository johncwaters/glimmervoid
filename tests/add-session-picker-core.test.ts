import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import {
  addSessionDisplayOf,
  applyAgentsListed,
  applyFindInput,
  applyFindKeydown,
  applyGithubReposReply,
  applyPickAgent,
  applyPickGithub,
  applyPickProjectOption,
  applyReopenSlot,
  applyRepoScanReply,
  beginAgentsLoad,
  beginRepoScan,
  buildStartSubmission,
  createInitialAddSessionState,
  decideFocusTarget,
  projectSlotComboboxOf,
} from '../public/add-session/add-session-picker-core.ts';

test('add-session-picker-core opens a Studio pick on its folder and clones a GitHub pick before starting', () => {
  let state = createInitialAddSessionState({ isStudio: true, studioRepoDir: '/repos/studio' });
  assert.equal(state.target.kind, 'folder');
  assert.equal(state.folderPath, '/repos/studio');
  assert.equal(decideFocusTarget(state, false), 'selected-row');

  const load = beginAgentsLoad(state);
  state = applyAgentsListed(load.state, load.loadNumber, {
    type: 'agents-listed',
    agents: [{ id: 'claude-code', label: 'Claude Code', resolvable: true, hidden: false }],
  } as ServerMessage, [], () => [], false).state;
  state = applyPickAgent(state, 'claude-code', []).state;
  assert.equal(decideFocusTarget(state, false), 'path');

  const repo = { fullName: 'org/three', cloneUrl: 'https://github.com/org/three.git', isPrivate: true, pushedAt: null };
  state = applyGithubReposReply(state, [repo]);
  state = applyPickGithub(state, repo).state;
  assert.equal(buildStartSubmission(state, { accounts: [], readCloneJob: () => null, suggestName: (base) => base, defaultTimeoutMs: 15_000, hasPendingLaunch: false }).kind, 'clone-then-submit');
});

test('add-session-picker-core keeps a Find suggestion out of the sentence until Enter picks it', () => {
  const load = beginAgentsLoad(createInitialAddSessionState({ isStudio: false, studioRepoDir: null }));
  let state = applyAgentsListed(load.state, load.loadNumber, {
    type: 'agents-listed',
    agents: ['claude-code', 'codex'].map((id) => ({ id, label: id, resolvable: true, hidden: false })),
  } as ServerMessage, [], () => [], false).state;
  const scan = beginRepoScan(state);
  state = applyRepoScanReply(scan.state, scan.scanNumber, {
    type: 'repo-roots-scanned',
    directories: [{ root: '/repos', projects: ['alpha', 'beta'].map((name) => ({ path: `/repos/${name}`, name, lastActivityMs: 0 })) }],
    suggestions: [],
  } as ServerMessage, []);
  state = applyPickAgent(state, 'claude-code', []).state;
  state = applyFindInput(state, 'bet');
  assert.equal(state.target.kind, 'none');

  const reopened = applyPickAgent(applyReopenSlot(state, 'agent').state, 'codex', []);
  assert.equal(reopened.state.target.kind, 'none');
  assert.equal(reopened.postAction, 'focus');

  const found = applyFindKeydown(reopened.state, 'Enter', false, false);
  assert.ok(found);
  assert.equal(found.state.target.kind === 'project' && found.state.target.row.path, '/repos/beta');
  assert.equal(found.postAction, 'focus-start');
  assert.equal(found.state.view, 'project');
});

test('add-session-picker-core guards loading agents, stale scans, and issue row order', () => {
  const initial = createInitialAddSessionState({ isStudio: false, studioRepoDir: '/repos/studio' });
  const whileLoading = buildStartSubmission(initial, { accounts: [], readCloneJob: () => null, suggestName: (base) => base, defaultTimeoutMs: 15_000, hasPendingLaunch: false });
  assert.equal(whileLoading.kind, 'error');
  assert.equal(whileLoading.state.errorText, 'The agent list is still loading.');

  const firstScan = beginRepoScan(initial);
  const secondScan = beginRepoScan(firstScan.state);
  let state = applyRepoScanReply(secondScan.state, secondScan.scanNumber, {
    type: 'repo-roots-scanned',
    directories: [{ root: '/repos', projects: ['alpha', 'beta'].map((name) => ({ path: `/repos/${name}`, name, lastActivityMs: 0 })) }],
    suggestions: [],
  } as ServerMessage, []);
  state = applyRepoScanReply(state, firstScan.scanNumber, {
    type: 'repo-roots-scanned',
    directories: [{ root: '/repos', projects: [{ path: '/repos/stale', name: 'stale', lastActivityMs: 0 }] }],
    suggestions: [],
  } as ServerMessage, []);
  assert.deepEqual(state.scannedProjects.map((project) => project.name), ['alpha', 'beta']);

  const load = beginAgentsLoad(state);
  state = applyAgentsListed(load.state, load.loadNumber, {
    type: 'agents-listed',
    agents: [{ id: 'claude-code', label: 'Claude Code', resolvable: true, hidden: false }],
  } as ServerMessage, [], () => [], false).state;
  state = applyPickAgent(state, 'claude-code', []).state;
  state = applyReopenSlot(state, 'project').state;
  state = applyFindInput(state, '#12');
  const beforeOrder = projectSlotComboboxOf(state, () => null, () => '', 0).sections.flatMap((section) => section.options.map((option) => option.key));
  const betaIssue = projectSlotComboboxOf(state, () => null, () => '', 0).sections.flatMap((section) => section.options).find((option) => option.key === 'issue:12:/repos/beta');
  assert.ok(betaIssue);
  state = applyPickProjectOption(state, betaIssue).state;
  const afterOrder = projectSlotComboboxOf(state, () => null, () => '', 0).sections.flatMap((section) => section.options.map((option) => option.key));
  assert.deepEqual(afterOrder, beforeOrder);

  const singleAccountDisplay = addSessionDisplayOf(state, [], () => '', false);
  assert.equal(singleAccountDisplay.accountWordShown, false);
  assert.equal(singleAccountDisplay.accountWordText, '');

  const signedIn = { state: 'signed-in' as const, verificationUrl: null, userCode: null, needsPastedCode: false, reason: null };
  const multiAccountDisplay = addSessionDisplayOf(
    state,
    [
      { accountId: null, agent: 'claude-code', label: 'This machine', plan: null, detail: null, login: signedIn, usedBy: [], isPending: false, isDefault: true, lanes: [] },
      { accountId: 'work', agent: 'claude-code', label: 'Work', plan: null, detail: null, login: signedIn, usedBy: [], isPending: false, isDefault: false, lanes: [] },
    ],
    () => '',
    false,
  );
  assert.equal(multiAccountDisplay.accountWordShown, true);
  assert.equal(multiAccountDisplay.accountWordText, 'This machine');
});
