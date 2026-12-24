import './helpers/isolate-home.ts';
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Session } from '../session/sessions.ts';
import { createGitWorkspace } from '../server/git/git-workspace.ts';
import { projectPathOfRepository, repositoryKeyOfFolder } from '../server/git/repository-projects.ts';
import { createSessionPrLinkWiring } from '../server/github/session-pr-link-wiring.ts';
import { createGithubStorePoller } from '../server/github/github-store-poller.ts';
import { createRepositoryKeys } from '../server/machines/repository-keys.ts';
import { listingOf } from '../server/machines/core/session-summary-core.ts';
import { createSerialQueue } from '../server/spawn-gate.ts';
import { GithubPrDetailNode, GithubPrLightSearchNode, comparablePrKey } from '../shared/contracts/github-prs.ts';
import { githubRepoKey } from '../shared/git-text.ts';
import { git, hasGit } from './helpers/git-fixture.ts';
import { manualTimers } from './helpers/manual-timers.ts';

const LINKED_AT_MS = 1_700_000_000_000;

function storeHarness(context: TestContext, initialNodes: GithubPrDetailNode[] = []) {
  let nodes = initialNodes;
  const timers = manualTimers();
  const queue = createSerialQueue();
  const detailCalls: string[][] = [];
  const store = createGithubStorePoller({
    github: {
      async searchPrsLight() {
        const items = nodes.filter((node) => node.author?.login === 'operator').map((node) => GithubPrLightSearchNode.parse(node));
        return { ok: true, items, isComplete: true, totalCount: items.length, error: '' };
      },
      async prsLightByKey(references) {
        const keys = new Set(references.map(comparablePrKey));
        const byKey = new Map(nodes.filter((node) => keys.has(comparablePrKey({ repo: node.repository.nameWithOwner, number: node.number })))
          .map((node) => [comparablePrKey({ repo: node.repository.nameWithOwner, number: node.number }), GithubPrLightSearchNode.parse(node)]));
        return { byKey, goneKeys: new Set([...keys].filter((key) => !byKey.has(key))) };
      },
      async prDetails(references) {
        const keys = references.map(comparablePrKey);
        detailCalls.push(keys);
        const byKey = new Map(nodes.filter((node) => keys.includes(comparablePrKey({ repo: node.repository.nameWithOwner, number: node.number })))
          .map((node) => [comparablePrKey({ repo: node.repository.nameWithOwner, number: node.number }), node]));
        return { byKey, goneKeys: new Set(keys.filter((key) => !byKey.has(key))) };
      },
      async notificationsSince() { return { kind: 'unchanged' }; },
      async behindCounts(prs) { return new Map<string, number | null>(prs.map((pr) => [`${pr.repo}#${pr.number}`, null])); },
      async reviewThreadsBatch() { return new Map(); },
      async rateLimitWaitMs() { return null; },
    },
    now: () => LINKED_AT_MS, isDashboardConnected: () => true, exclusive: (work) => queue.run(work),
    setTimeoutFn: timers.setTimeoutFn,
    log: { warn: (message: string) => assert.fail(message) },
  });
  context.after(() => { for (const timer of timers.pending) timers.clearTimeoutFn(timer.handle); });
  return {
    store: {
      ...store,
      subscribe: (event: 'snapshot-changed', listener: () => void) => {
        store.events.on(event, listener);
        return () => { store.events.off(event, listener); };
      },
    },
    detailCalls,
    setNodes: (nextNodes: GithubPrDetailNode[]) => { nodes = nextNodes; },
    async flushRefreshes() {
      for (const timer of timers.pending.filter((timer) => !timer.cleared)) {
        timers.clearTimeoutFn(timer.handle);
        timer.fn();
      }
      await queue.idle();
    },
  };
}

function makeRepoAheadOfOrigin(originUrl: string, { commitsAhead }: { commitsAhead: number }) {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-pr-sha-link-'));
  git(['init', '-q'], repoDir);
  git(['config', 'user.email', 'test@example.com'], repoDir);
  git(['config', 'user.name', 'Test'], repoDir);
  git(['config', 'commit.gpgsign', 'false'], repoDir);
  git(['remote', 'add', 'origin', originUrl], repoDir);
  git(['commit', '-q', '--allow-empty', '-m', `base of ${originUrl}`], repoDir);
  git(['update-ref', 'refs/remotes/origin/main', 'HEAD'], repoDir);
  for (let commitIndex = 0; commitIndex < commitsAhead; commitIndex++) git(['commit', '-q', '--allow-empty', '-m', `work ${commitIndex}`], repoDir);
  const commitOnTop = (...parents: string[]) => git(['commit-tree', 'HEAD^{tree}', '-m', 'remote', ...parents.flatMap((parent) => ['-p', parent])], repoDir).trim();
  return { repoDir, headSha: git(['rev-parse', 'HEAD'], repoDir).trim(), baseSha: git(['rev-parse', 'origin/main'], repoDir).trim(), commitOnTop };
}

function openPr(repo: string, number: number, headRefOid: string): GithubPrDetailNode {
  return GithubPrDetailNode.parse({
    __typename: 'PullRequest', id: `PR_${number}`, number, title: `PR ${number}`, url: `https://github.com/${repo}/pull/${number}`,
    repository: { nameWithOwner: repo, viewerDefaultMergeMethod: 'SQUASH' },
    author: { login: 'operator' }, labels: { nodes: [] }, comments: { totalCount: 0 },
    isDraft: false, state: 'OPEN', createdAt: '', mergedAt: null, updatedAt: '',
    baseRefName: 'main', baseRefOid: 'a'.repeat(40), headRefName: `feature-${number}`, isCrossRepository: false, headRefOid,
    isInMergeQueue: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: null,
    commits: { nodes: [] }, reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
    reviewRequests: { nodes: [] }, latestOpinionatedReviews: { nodes: [] }, latestReviews: { nodes: [] },
  });
}

test('a store snapshot links each session to the operator open PRs whose head its local HEAD reaches', { skip: !hasGit() }, async (context) => {
  const pushing = makeRepoAheadOfOrigin('git@github.com:acme/widgets.git', { commitsAhead: 2 });
  const mainAdvance = pushing.commitOnTop(pushing.baseSha);
  const mergeMasterHead = pushing.commitOnTop(pushing.headSha, mainAdvance);
  const settled = makeRepoAheadOfOrigin('https://github.com/acme/gadgets', { commitsAhead: 0 });
  const elsewhere = makeRepoAheadOfOrigin('https://gitlab.com/acme/widgets.git', { commitsAhead: 1 });
  const harness = storeHarness(context, [
    openPr('acme/widgets', 1, pushing.headSha),
    openPr('acme/widgets', 2, mergeMasterHead),
    openPr('acme/widgets', 3, mainAdvance),
    openPr('acme/widgets', 4, 'f'.repeat(40)),
    openPr('acme/widgets', 6, elsewhere.headSha),
    openPr('acme/gadgets', 5, settled.commitOnTop(settled.headSha)),
    { ...openPr('acme/widgets', 7, pushing.headSha), author: { login: 'teammate' } },
  ]);
  const { store } = harness;
  let joinsSettled = Promise.resolve();
  const wiring = createSessionPrLinkWiring({
    store: {
      ...store,
      subscribe: (event, listener) => store.subscribe(event, () => { joinsSettled = Promise.resolve(listener()); }),
    },
    now: () => LINKED_AT_MS, git: createGitWorkspace(),
  });
  const sessionFor = (id: string, repoDir: string) => {
    const session = new Session({ id, name: id, path: repoDir });
    wiring.attachSession(session);
    return session;
  };
  const pushingSession = sessionFor('pushing', pushing.repoDir);
  const settledSession = sessionFor('settled', settled.repoDir);
  const elsewhereSession = sessionFor('elsewhere', elsewhere.repoDir);
  store.registerWatch({ name: 'my-prs-open', qualifiers: 'is:open author:@me', needsDetail: true });
  store.setWatchedKeys('other-lane', ['acme/widgets#7']);
  try {
    await store.tick();
    await joinsSettled;
    await harness.flushRefreshes();
    await joinsSettled;
    assert.deepEqual(pushingSession.linkedPrs.map((link) => [link.number, link.source]).sort(), [[1, 'sha'], [2, 'sha']]);
    assert.deepEqual(settledSession.linkedPrs, []);
    assert.deepEqual(elsewhereSession.linkedPrs, []);
  } finally {
    for (const repoDir of [pushing.repoDir, settled.repoDir, elsewhere.repoDir]) fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('every spelling of one origin is one repository to the machine feed, the checkout match and the pull request link', async (context) => {
  const spellings = ['https://github.com/acme/widgets', 'https://github.com/Acme/Widgets.git', 'ssh://git@github.com/acme/widgets.git', 'git@github.com:ACME/widgets.git'];
  const clones = spellings.map((originUrl) => makeRepoAheadOfOrigin(originUrl, { commitsAhead: 1 }));
  context.after(() => { for (const { repoDir } of clones) fs.rmSync(repoDir, { recursive: true, force: true }); });
  const harness = storeHarness(context, clones.map(({ headSha }, index) => openPr('Acme/widgets', index + 1, headSha)));
  const gitWorkspace = createGitWorkspace();
  let joinsSettled = Promise.resolve();
  const wiring = createSessionPrLinkWiring({
    store: { ...harness.store, subscribe: (event, listener) => harness.store.subscribe(event, () => { joinsSettled = Promise.resolve(listener()); }) },
    now: () => LINKED_AT_MS, git: gitWorkspace,
  });
  const sessions = clones.map(({ repoDir }, index) => new Session({ id: `clone-${index}`, name: `clone-${index}`, path: repoDir }));
  for (const session of sessions) wiring.attachSession(session);
  harness.store.registerWatch({ name: 'my-prs-open', qualifiers: 'is:open author:@me', needsDetail: true });
  await harness.store.tick();
  await joinsSettled;
  await harness.flushRefreshes();
  await joinsSettled;
  assert.deepEqual(sessions.map((session) => session.linkedPrs.map((link) => link.number)), [[1], [2], [3], [4]]);

  const repositoryKeys = createRepositoryKeys(() => {});
  await repositoryKeys.repositoriesOf(sessions.map((session) => session.path));
  const { sessions: rows } = listingOf(sessions, { lastWorkedAtOf: () => null, repositoryKeyOf: repositoryKeys.keyOf, alertOf: () => null });
  assert.deepEqual(rows.map((row) => row.repositoryKey), spellings.map(() => 'acme/widgets'));
  for (const { repoDir } of clones) {
    const matchedPath = await projectPathOfRepository([repoDir], (folder) => repositoryKeyOfFolder(folder, (projectPath) => gitWorkspace.originUrl({ projectPath })), githubRepoKey('ACME/Widgets'));
    assert.equal(matchedPath, repoDir);
  }
});

test('a snapshot showing a hook or SHA linked PR merged or closed releases it from the session without a tombstone, keeping manual and open links', async (context) => {
  const settledPr = (number: number, state: 'MERGED' | 'CLOSED') => GithubPrDetailNode.parse({ ...openPr('acme/widgets', number, 'b'.repeat(40)), state });
  const harness = storeHarness(context, [
    settledPr(1, 'MERGED'), settledPr(2, 'CLOSED'), settledPr(3, 'MERGED'), openPr('acme/widgets', 4, 'c'.repeat(40)),
  ]);
  const { store } = harness;
  let releasesSettled = Promise.resolve();
  const wiring = createSessionPrLinkWiring({
    store: { ...store, subscribe: (event, listener) => store.subscribe(event, () => { releasesSettled = Promise.resolve(listener()); }) },
    now: () => LINKED_AT_MS,
  });
  const linkTo = (number: number, source: 'hook' | 'sha' | 'manual') => ({
    repo: 'acme/widgets', number, url: `https://github.com/acme/widgets/pull/${number}`, source, linkedAt: LINKED_AT_MS,
  });
  const session = new Session({
    id: 'releasing', name: 'releasing', path: os.tmpdir(),
    prLinks: { links: [linkTo(1, 'hook'), linkTo(2, 'sha'), linkTo(3, 'manual'), linkTo(4, 'hook')], unlinkedKeys: [] },
  });
  wiring.attachSession(session);
  await store.tick();
  await harness.flushRefreshes();
  await releasesSettled;
  assert.deepEqual(session.linkedPrs.map((link) => link.number).sort(), [3, 4]);
  assert.deepEqual(session._prLinks.unlinkedKeys, []);
});
