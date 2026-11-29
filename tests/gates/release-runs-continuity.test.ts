import '../helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readTracked } from '../helpers/tracked-files.ts';

const WORKFLOW_FILE = '.github/workflows/test.yml';
const RELEASE_SCRIPT_FILE = 'scripts/release.ts';
const CONTINUITY_COMMAND = 'node harness/browser/harness.ts --only continuity';
const CONTINUITY_STEP_LINES = [
  '      - name: continuity scenario',
  '        run: |',
  '          npx --no-install playwright-core install --with-deps --only-shell chromium',
  `          ${CONTINUITY_COMMAND}`,
];
const TEST_JOB_KEY = /^ {2}test:\s*$/;
const JOB_KEY = /^ {2}[\w-]+:\s*$/;
const STEP_START = /^ {6}- /;
const TOP_LEVEL_LINE = /^[^\s#]/;
const ALLOWED_TOP_LEVEL_KEY = /^(?:name|on|jobs):/;
const TEST_JOB_OWN_KEY_LINE = /^ {4}\S/;
const ALLOWED_TEST_JOB_KEY = /^ {4}(?:timeout-minutes|runs-on|steps):/;
const TEST_WORKFLOW_CONSTANT = "const TEST_WORKFLOW = 'test.yml';";
const DISPATCH_CALL = /gh workflow run \$\{TEST_WORKFLOW\}/;
const WAIT_FOR_TEST_RUN_CALL = /^requirePassingTestRun\(testedCommit\);/m;
const TAG_COMMAND = 'git tag -a';

function testJobLinesOf(workflowLines: readonly string[]): string[] | null {
  const testJobKeyIndex = workflowLines.findIndex((line) => TEST_JOB_KEY.test(line));
  if (testJobKeyIndex === -1) return null;
  const linesAfterKey = workflowLines.slice(testJobKeyIndex + 1);
  const nextJobOffset = linesAfterKey.findIndex((line) => JOB_KEY.test(line));
  return nextJobOffset === -1 ? linesAfterKey : linesAfterKey.slice(0, nextJobOffset);
}

function holdsContinuityStepAsWritten(testJobLines: readonly string[]): boolean {
  const stepStartIndex = testJobLines.indexOf(CONTINUITY_STEP_LINES[0] ?? '');
  if (stepStartIndex === -1) return false;
  const isStepWrittenExactly = CONTINUITY_STEP_LINES.every((stepLine, lineOffset) => testJobLines[stepStartIndex + lineOffset] === stepLine);
  const lineAfterStep = testJobLines[stepStartIndex + CONTINUITY_STEP_LINES.length] ?? '';
  return isStepWrittenExactly && (lineAfterStep.trim() === '' || STEP_START.test(lineAfterStep));
}

function workflowProblemsIn(workflowText: string): string[] {
  const workflowLines = workflowText.replaceAll('\r\n', '\n').split('\n');
  const unknownTopLevelKeys = workflowLines.filter((line) => TOP_LEVEL_LINE.test(line) && !ALLOWED_TOP_LEVEL_KEY.test(line));
  const problems = unknownTopLevelKeys.map(
    (line) => `${WORKFLOW_FILE}: top-level "${line}" could change how the continuity step runs; this gate allows only name, on and jobs`,
  );
  const testJobLines = testJobLinesOf(workflowLines);
  if (testJobLines === null) return [...problems, `${WORKFLOW_FILE} has no test job`];
  for (const jobLine of testJobLines) {
    if (!TEST_JOB_OWN_KEY_LINE.test(jobLine) || ALLOWED_TEST_JOB_KEY.test(jobLine)) continue;
    problems.push(
      `${WORKFLOW_FILE}: the test job's "${jobLine.trim()}" could skip or excuse the continuity step; this gate allows only timeout-minutes, runs-on and steps`,
    );
  }
  if (!holdsContinuityStepAsWritten(testJobLines)) {
    problems.push(
      `${WORKFLOW_FILE}: the test job must hold this step exactly, with nothing else in it, or a release can ship with continuity broken:\n${CONTINUITY_STEP_LINES.join('\n')}`,
    );
  }
  return problems;
}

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

test('the release workflow runs the continuity scenario in its test job and the release tags only after it', () => {
  assert.deepEqual([...workflowProblemsIn(readTracked(WORKFLOW_FILE)), ...releaseScriptProblemsIn(readTracked(RELEASE_SCRIPT_FILE))], []);
});

test('release-runs-continuity gate fails on a removed, altered, skippable or excused step and on a release that tags first or never dispatches', () => {
  const workflowWith = (planted: { topLevelLines?: readonly string[]; jobKeyLines?: readonly string[]; stepLines?: readonly string[] }) =>
    [
      'name: test',
      ...(planted.topLevelLines ?? []),
      'jobs:',
      '  test:',
      '    runs-on: ubuntu-24.04',
      ...(planted.jobKeyLines ?? []),
      '    steps:',
      '      - run: npm test',
      ...(planted.stepLines ?? CONTINUITY_STEP_LINES),
      '      - run: npm run test:e2e -- --all',
      '  site:',
      '    steps:',
      '      - run: npm ci',
      '',
    ].join('\n');
  const [stepName = '', runKey = '', installCommand = '', continuityCommand = ''] = CONTINUITY_STEP_LINES;

  assert.deepEqual(workflowProblemsIn(workflowWith({})), []);
  assert.deepEqual(workflowProblemsIn(workflowWith({}).replaceAll('\n', '\r\n')), []);
  const removedStep = workflowProblemsIn(workflowWith({ stepLines: [] }));
  assert.equal(removedStep.length, 1);
  assert.ok(removedStep.join('\n').includes(CONTINUITY_COMMAND));
  const plantedWorkflows = [
    workflowWith({ stepLines: [`      # ${CONTINUITY_COMMAND}`] }),
    workflowWith({ stepLines: [`      - run: ${CONTINUITY_COMMAND} || true`] }),
    workflowWith({ stepLines: [stepName, '        continue-on-error: true', runKey, installCommand, continuityCommand] }),
    workflowWith({ stepLines: [stepName, '        "if": false', runKey, installCommand, continuityCommand] }),
    workflowWith({ stepLines: [stepName, runKey, '          set +e', installCommand, continuityCommand] }),
    workflowWith({ stepLines: [...CONTINUITY_STEP_LINES, '          true'] }),
    workflowWith({ stepLines: [...CONTINUITY_STEP_LINES, '        shell: bash {0}'] }),
    workflowWith({ jobKeyLines: ['    continue-on-error: true'] }),
    workflowWith({ jobKeyLines: ["    'if': false"] }),
    workflowWith({ jobKeyLines: ['    env:'] }),
    workflowWith({ topLevelLines: ['defaults:'] }),
    ['name: test', 'jobs:', '  site:', ''].join('\n'),
  ];
  for (const plantedWorkflow of plantedWorkflows) assert.equal(workflowProblemsIn(plantedWorkflow).length, 1, plantedWorkflow);

  const releaseScript = ["const TEST_WORKFLOW = 'test.yml';", `run(\`gh workflow run \${TEST_WORKFLOW} --ref main\`);`, 'requirePassingTestRun(testedCommit);', 'run(`git tag -a v1`);', ''];
  const [workflowConstant = '', dispatchLine = '', waitLine = '', tagLine = ''] = releaseScript;
  assert.deepEqual(releaseScriptProblemsIn(releaseScript.join('\n')), []);
  assert.equal(releaseScriptProblemsIn([workflowConstant, dispatchLine, tagLine, waitLine].join('\n')).length, 1);
  assert.equal(releaseScriptProblemsIn([workflowConstant, waitLine, tagLine].join('\n')).length, 1);
});
