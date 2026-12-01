import '../helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readTracked } from '../helpers/tracked-files.ts';

const RELEASE_SCRIPT_FILE = 'scripts/release.ts';
const TEST_WORKFLOW_CONSTANT = "const TEST_WORKFLOW = 'test.yml';";
const DISPATCH_CALL = /gh workflow run \$\{TEST_WORKFLOW\}/;
const WAIT_FOR_TEST_RUN_CALL = /^requirePassingTestRun\(testedCommit\);/m;
const TAG_COMMAND = 'git tag -a';

function releaseScriptProblemsIn(releaseScriptText: string): string[] {
  const problems: string[] = [];
  if (!releaseScriptText.includes(TEST_WORKFLOW_CONSTANT) || !DISPATCH_CALL.test(releaseScriptText)) {
    problems.push(`${RELEASE_SCRIPT_FILE} must dispatch test.yml with gh workflow run before it tags`);
  }
  const waitIndex = releaseScriptText.search(WAIT_FOR_TEST_RUN_CALL);
  const tagIndex = releaseScriptText.indexOf(TAG_COMMAND);
  if (waitIndex === -1 || tagIndex === -1 || waitIndex > tagIndex) {
    problems.push(`${RELEASE_SCRIPT_FILE} must call requirePassingTestRun(testedCommit) before it runs ${TAG_COMMAND}`);
  }
  return problems;
}

test('the release tags only after a passing test run', () => {
  assert.deepEqual(releaseScriptProblemsIn(readTracked(RELEASE_SCRIPT_FILE)), []);
});

test('release-tags-after-tests gate fails on a release that tags first or never dispatches', () => {
  const releaseScript = ["const TEST_WORKFLOW = 'test.yml';", `run(\`gh workflow run \${TEST_WORKFLOW} --ref main\`);`, 'requirePassingTestRun(testedCommit);', 'run(`git tag -a v1`);', ''];
  const [workflowConstant = '', dispatchLine = '', waitLine = '', tagLine = ''] = releaseScript;
  assert.deepEqual(releaseScriptProblemsIn(releaseScript.join('\n')), []);
  assert.equal(releaseScriptProblemsIn([workflowConstant, dispatchLine, tagLine, waitLine].join('\n')).length, 1);
  assert.equal(releaseScriptProblemsIn([workflowConstant, waitLine, tagLine].join('\n')).length, 1);
});
