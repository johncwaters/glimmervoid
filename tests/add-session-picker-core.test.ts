import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import {
  applyAgentsListed,
  applyGithubReposReply,
  applyPickAgent,
  applyPickGithub,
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
  } as ServerMessage, [], () => [], false, false).state;
  state = applyPickAgent(state, 'claude-code', []).state;
  assert.equal(decideFocusTarget(state, false), 'path');

  const repo = { fullName: 'org/three', cloneUrl: 'https://github.com/org/three.git', isPrivate: true, pushedAt: null };
  state = applyGithubReposReply(state, [repo]);
  state = applyPickGithub(state, repo).state;
  assert.equal(buildStartSubmission(state, { accounts: [], readCloneJob: () => null, suggestName: (base) => base, defaultTimeoutMs: 15_000, hasPendingLaunch: false }).kind, 'clone-then-submit');
});
