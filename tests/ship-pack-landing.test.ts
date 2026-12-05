import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const LANDING_DIRECTORY = path.resolve(import.meta.dirname, '..', 'examples', 'packs', 'ship', 'skills', 'landing');
const COMMIT_MESSAGE = ['feat: add a thing', '', 'A body line.', '', 'Confidence: high', 'Scope-risk: narrow', ''].join('\n');

type Repositories = { scratch: string; origin: string; seed: string; local: string };
type LandingRun = { exitCode: number; outcome: unknown; files: unknown; stderr: string };

function runGit(repo: string, args: readonly string[]): string {
  const run = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${run.stderr}`);
  return run.stdout.trim();
}

function configureCommitter(repo: string): void {
  runGit(repo, ['config', 'user.name', 'Test Committer']);
  runGit(repo, ['config', 'user.email', 'committer@example.invalid']);
  runGit(repo, ['config', 'commit.gpgsign', 'false']);
}

function writeFile(repo: string, relativePath: string, content: string): void {
  fs.writeFileSync(path.join(repo, relativePath), content, 'utf8');
}

function commitFile(repo: string, relativePath: string, content: string, message: string): void {
  writeFile(repo, relativePath, content);
  runGit(repo, ['add', '--', relativePath]);
  runGit(repo, ['commit', '-q', '-m', message]);
}

function seedOriginWithFeatureBranch(): Repositories {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ship-pack-landing-'));
  const origin = path.join(scratch, 'origin.git');
  const seed = path.join(scratch, 'seed');
  const local = path.join(scratch, 'local');
  runGit(scratch, ['init', '-q', '--bare', '-b', 'main', origin]);
  runGit(scratch, ['init', '-q', '-b', 'main', seed]);
  configureCommitter(seed);
  runGit(seed, ['remote', 'add', 'origin', origin]);
  commitFile(seed, 'base.txt', 'base\n', 'init');
  runGit(seed, ['push', '-q', '-u', 'origin', 'main']);
  runGit(seed, ['checkout', '-q', '-b', 'feature']);
  runGit(seed, ['push', '-q', '-u', 'origin', 'feature']);
  runGit(scratch, ['clone', '-q', origin, local]);
  configureCommitter(local);
  runGit(local, ['checkout', '-q', '-b', 'feature', 'origin/feature']);
  return { scratch, origin, seed, local };
}

function pushToMainline(seed: string, commits: ReadonlyArray<{ relativePath: string; content: string }>): void {
  runGit(seed, ['checkout', '-q', 'main']);
  for (const { relativePath, content } of commits) commitFile(seed, relativePath, content, `mainline tracks ${relativePath}`);
  runGit(seed, ['push', '-q', 'origin', 'main']);
}

function landingEnvironment(scratch: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    REVIEW_GATES_DIR: path.join(scratch, 'review-gates'),
    CLAUDE_COMMIT_LEDGER: path.join(scratch, 'commit-ledger.jsonl'),
    REVIEW_LEDGER: path.join(scratch, 'review-ledger.jsonl'),
  };
}

function stampPaths({ scratch, local }: Repositories, stampedPaths: readonly string[]): void {
  const findingsFile = path.join(scratch, 'findings.json');
  fs.writeFileSync(findingsFile, '{}', 'utf8');
  const stampArguments = ['write', '--gate', 'gating-reviews', '--paths', ...stampedPaths, '--findings', findingsFile];
  const run = spawnSync(process.execPath, [path.join(LANDING_DIRECTORY, 'stamp.ts'), ...stampArguments], { cwd: local, encoding: 'utf8', env: landingEnvironment(scratch) });
  if (run.status !== 0) throw new Error(`stamp failed: ${run.stderr}`);
}

function landWithPromotion(repositories: Repositories, stampedPaths: readonly string[]): LandingRun {
  stampPaths(repositories, stampedPaths);
  const messageFile = path.join(repositories.scratch, 'message.txt');
  fs.writeFileSync(messageFile, COMMIT_MESSAGE, 'utf8');
  const landArguments = ['--promote', '--push-retry-delay-ms', '0', '--message-file', messageFile];
  const run = spawnSync(process.execPath, [path.join(LANDING_DIRECTORY, 'land.ts'), ...landArguments], {
    cwd: repositories.local,
    encoding: 'utf8',
    env: landingEnvironment(repositories.scratch),
  });
  const lastStdoutLine = run.stdout.trim().split('\n').pop() ?? '';
  const landingReport = lastStdoutLine === '' ? {} : (JSON.parse(lastStdoutLine) as Record<string, unknown>);
  return { exitCode: run.status ?? 1, outcome: landingReport.outcome, files: landingReport.files, stderr: `${run.stderr}\n${run.stdout}` };
}

function writeOrDescribeRefusal(filePath: Buffer, content: string): string | null {
  try {
    fs.writeFileSync(filePath, content);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function removeScratch({ scratch }: Repositories): void {
  fs.rmSync(scratch, { recursive: true, force: true });
}

test('the Ship pack landing refuses to promote over an ignored file mainline now tracks and leaves it untouched', () => {
  const repositories = seedOriginWithFeatureBranch();
  const { origin, seed, local } = repositories;
  try {
    fs.appendFileSync(path.join(local, '.git', 'info', 'exclude'), 'cache.txt\n');
    writeFile(local, 'cache.txt', 'local ignored\n');
    pushToMainline(seed, [{ relativePath: 'cache.txt', content: 'mainline tracked\n' }]);
    const mainlineBeforeLanding = runGit(origin, ['rev-parse', 'main']);
    writeFile(local, 'base.txt', 'base\nfeature change\n');

    const refused = landWithPromotion(repositories, ['base.txt']);

    assert.equal(refused.outcome, 'IGNORED_FILES_IN_THE_WAY', refused.stderr);
    assert.equal(refused.exitCode, 37);
    assert.deepEqual(refused.files, [path.join(fs.realpathSync(local), 'cache.txt')]);
    assert.equal(fs.readFileSync(path.join(local, 'cache.txt'), 'utf8'), 'local ignored\n');
    assert.equal(runGit(origin, ['rev-parse', 'main']), mainlineBeforeLanding);
  } finally {
    removeScratch(repositories);
  }
});

const LATIN1_FILE_NAME = Buffer.from([0x63, 0x61, 0x63, 0x68, 0xe9, 0x2e, 0x74, 0x78, 0x74]);

test('the Ship pack landing refuses to promote over an ignored file whose name is not valid UTF-8 and keeps its bytes', (context) => {
  const repositories = seedOriginWithFeatureBranch();
  const { origin, seed, local } = repositories;
  try {
    const localCopy = Buffer.concat([Buffer.from(`${local}/`), LATIN1_FILE_NAME]);
    const filesystemRefusal = writeOrDescribeRefusal(localCopy, 'local ignored\n');
    if (filesystemRefusal !== null) {
      context.diagnostic(`not run: this filesystem refuses a file name that is not valid UTF-8, so no such file can exist to lose: ${filesystemRefusal}`);
      return;
    }
    fs.appendFileSync(path.join(local, '.git', 'info', 'exclude'), Buffer.concat([LATIN1_FILE_NAME, Buffer.from('\n')]));
    runGit(seed, ['checkout', '-q', 'main']);
    fs.writeFileSync(Buffer.concat([Buffer.from(`${seed}/`), LATIN1_FILE_NAME]), 'mainline tracked\n');
    runGit(seed, ['add', '-A']);
    runGit(seed, ['commit', '-q', '-m', 'mainline tracks a latin1 name']);
    runGit(seed, ['push', '-q', 'origin', 'main']);
    const mainlineBeforeLanding = runGit(origin, ['rev-parse', 'main']);
    writeFile(local, 'base.txt', 'base\nfeature change\n');

    const refused = landWithPromotion(repositories, ['base.txt']);

    assert.equal(refused.outcome, 'IGNORED_FILES_IN_THE_WAY', refused.stderr);
    assert.equal(refused.exitCode, 37);
    assert.deepEqual(refused.files, [`"${fs.realpathSync(local)}/cach\\351.txt"`]);
    assert.equal(fs.readFileSync(localCopy, 'utf8'), 'local ignored\n');
    assert.equal(runGit(origin, ['rev-parse', 'main']), mainlineBeforeLanding);
  } finally {
    removeScratch(repositories);
  }
});

test('the Ship pack landing refuses to promote over a file in a submodule folder that mainline replaces with tracked files, and keeps it', () => {
  const repositories = seedOriginWithFeatureBranch();
  const { scratch, origin, seed, local } = repositories;
  try {
    const inner = path.join(scratch, 'inner');
    runGit(scratch, ['init', '-q', '-b', 'main', inner]);
    configureCommitter(inner);
    commitFile(inner, 'inner.txt', 'inner\n', 'inner');
    runGit(seed, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', inner, 'sub']);
    runGit(seed, ['commit', '-q', '-m', 'add submodule']);
    runGit(seed, ['push', '-q', 'origin', 'feature']);
    runGit(seed, ['checkout', '-q', 'main']);
    runGit(seed, ['merge', '-q', '--ff-only', 'feature']);
    runGit(seed, ['rm', '-q', 'sub']);
    runGit(seed, ['rm', '-q', '-f', '.gitmodules']);
    fs.mkdirSync(path.join(seed, 'sub'));
    commitFile(seed, 'sub/data.txt', 'tracked by mainline\n', 'replace the submodule with a tracked folder');
    runGit(seed, ['push', '-q', 'origin', 'main']);
    runGit(local, ['pull', '-q', '--ff-only']);
    runGit(local, ['-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init']);
    fs.appendFileSync(path.join(local, '.git', 'info', 'exclude'), 'sub/data.txt\n');
    writeFile(local, 'sub/data.txt', 'local ignored\n');
    const mainlineBeforeLanding = runGit(origin, ['rev-parse', 'main']);
    writeFile(local, 'base.txt', 'base\nfeature change\n');

    const refused = landWithPromotion(repositories, ['base.txt']);

    assert.equal(refused.outcome, 'IGNORED_FILES_IN_THE_WAY', refused.stderr);
    assert.equal(refused.exitCode, 37);
    assert.deepEqual(refused.files, [path.join(fs.realpathSync(local), 'sub', 'data.txt')]);
    assert.equal(fs.readFileSync(path.join(local, 'sub', 'data.txt'), 'utf8'), 'local ignored\n');
    assert.equal(runGit(origin, ['rev-parse', 'main']), mainlineBeforeLanding);
  } finally {
    removeScratch(repositories);
  }
});

test('the Ship pack landing refuses to promote beside an untracked file or a tracked edit outside the stamp', () => {
  const repositories = seedOriginWithFeatureBranch();
  const { origin, seed, local } = repositories;
  try {
    pushToMainline(seed, [{ relativePath: 'other-ticket.txt', content: 'committed\n' }]);
    runGit(local, ['pull', '-q', '--ff-only', 'origin', 'main']);
    writeFile(local, 'other-ticket.txt', 'committed\nin progress\n');
    writeFile(local, 'other-ticket-new.txt', 'untracked\n');
    writeFile(local, 'base.txt', 'base\nfeature change\n');
    const mainlineBeforeLanding = runGit(origin, ['rev-parse', 'main']);

    const refusedUntracked = landWithPromotion(repositories, ['base.txt']);

    assert.equal(refusedUntracked.outcome, 'UNTRACKED_OUTSIDE_STAMP', refusedUntracked.stderr);
    assert.equal(refusedUntracked.exitCode, 35);
    assert.deepEqual(refusedUntracked.files, ['other-ticket-new.txt']);
    assert.equal(runGit(origin, ['rev-parse', 'main']), mainlineBeforeLanding);

    fs.appendFileSync(path.join(local, '.git', 'info', 'exclude'), 'other-ticket-new.txt\n');
    const refusedEdit = landWithPromotion(repositories, ['base.txt']);

    assert.equal(refusedEdit.outcome, 'EDITED_OUTSIDE_STAMP', refusedEdit.stderr);
    assert.equal(refusedEdit.exitCode, 36);
    assert.deepEqual(refusedEdit.files, ['other-ticket.txt']);
    assert.equal(fs.readFileSync(path.join(local, 'other-ticket.txt'), 'utf8'), 'committed\nin progress\n');
    assert.equal(runGit(origin, ['rev-parse', 'main']), mainlineBeforeLanding);
  } finally {
    removeScratch(repositories);
  }
});
