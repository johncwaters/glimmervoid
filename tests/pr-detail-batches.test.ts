import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createPrGh } from '../server/github/pr-gh.ts';
import { createGithubStorePoller } from '../server/github/github-store-poller.ts';
import { createWorkflowsPoller } from '../server/workflows-poller.ts';
import { WorkflowRule } from '../shared/contracts/workflows.ts';

const LARGEST_QUERY_GITHUB_ANSWERS = 10;
const RATE_LIMIT_RESET_SECONDS = Math.floor(Date.now() / 1000) + 600;
const GH_API_SCRIPT = `
const query = process.argv.find((word) => word.startsWith('query=')) ?? '';
const asked = [...query.matchAll(/pullRequest\\(number: \\d+\\)/g)];
if (process.argv.includes('rate_limit')) {
  const remaining = require('node:fs').existsSync('rate-limited') ? 0 : 5000;
  const resource = { limit: 5000, used: 5000 - remaining, remaining, reset: ${RATE_LIMIT_RESET_SECONDS} };
  console.log(JSON.stringify({ core: resource, graphql: resource, search: resource }));
} else if (asked.length === 0 || asked.length > ${LARGEST_QUERY_GITHUB_ANSWERS}) {
  console.error('gh: HTTP 502');
  process.exit(1);
} else {
  console.log(JSON.stringify({ data: Object.fromEntries(asked.map((_pr, position) => ['pr' + position, null])) }));
}
`;

function installFakeGh(folder: string): void {
  if (process.platform === 'win32') fs.copyFileSync(process.execPath, path.join(folder, 'gh.exe'));
  if (process.platform !== 'win32') fs.symlinkSync(process.execPath, path.join(folder, 'gh'));
  fs.writeFileSync(path.join(folder, 'api'), GH_API_SCRIPT);
  process.env.PATH = [folder, process.env.PATH].join(path.delimiter);
  assert.match(execFileSync('gh', ['api', 'rate_limit'], { cwd: folder, encoding: 'utf8' }), /remaining/);
}

test('a GitHub that answers large queries with 502 still gives every pull request its details, and a workflow poll it fails logs the cause', async (context) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-detail-batches-'));
  const previousPath = process.env.PATH;
  context.after(() => {
    process.env.PATH = previousPath;
    fs.rmSync(folder, { recursive: true, force: true });
  });
  installFakeGh(folder);
  const github = createPrGh(folder);

  const details = await github.prDetails(Array.from({ length: 25 }, (_value, index) => ({ repo: 'Acme/app', number: index + 1 })));
  assert.equal(details.goneKeys.size, 25);

  const failureOfOneWorkflowPoll = async () => {
    const warnings: string[] = [];
    const store = createGithubStorePoller({ github, now: Date.now, isDashboardConnected: () => true, exclusive: (work) => work(), setTimeoutFn: setTimeout, log: { warn: () => {} } });
    const poller = createWorkflowsPoller({
      rules: [WorkflowRule.parse({ id: 'mine', name: 'Mine', enabled: true, repos: ['Acme/app'], filters: { mine: true }, trigger: 'checks-failed', actions: [{ type: 'deliver' }] })],
      teamName: null,
      github,
      store,
      readState: async () => null,
      writeState: async () => {},
      notify: () => {},
      startSession: () => {},
      linkedSession: () => null,
      onTickComplete: () => {},
      log: { warn: (message: string) => { warnings.push(message); } },
    });
    await poller.tick();
    await poller.stop();
    return warnings.join('\n');
  };

  assert.match(await failureOfOneWorkflowPoll(), /Could not look up your GitHub account/);
  fs.writeFileSync(path.join(folder, 'rate-limited'), '');
  assert.match(await failureOfOneWorkflowPoll(), /GitHub rate limit reached before/);
});
