import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import {
  applyAgentsListed,
  applyFindInput,
  applyFindKeydown,
  applyGithubReposReply,
  applyPickAgent,
  applyPickGithub,
  applyReopenSlot,
  applyRepoScanReply,
  beginAgentsLoad,
  buildStartSubmission,
  createInitialAddSessionState,
  decideFocusTarget,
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
  state = applyRepoScanReply(state, {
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
