import '../helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const TESTS_DIR = path.join(import.meta.dirname, '..');

const BACKEND_BOOT = /\bcreateBackend\s*\(/;
const SETS_CONFIG_ENV = /process\.env\.GLIMMERVOID_CONFIG\s*=/;
const TEMP_ROOT = /\bmkdtempSync\s*\(|\bos\.tmpdir\s*\(/;

function collectTestFiles(dir: string, acc: string[]): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTestFiles(full, acc);
      continue;
    }
    if (entry.isFile() && /\.test\.(js|ts)$/.test(entry.name)) acc.push(full);
  }
  return acc;
}

function readTestFiles(): { file: string; src: string }[] {
  const files = collectTestFiles(TESTS_DIR, []);
  assert.ok(files.length > 100, `expected to scan the suite, only found ${files.length} files`);
  return files.map((file) => ({ file: path.relative(TESTS_DIR, file), src: fs.readFileSync(file, 'utf8') }));
}

test('every backend-booting test points GLIMMERVOID_CONFIG at a throwaway config', () => {
  const offenders: string[] = [];
  for (const { file, src } of readTestFiles()) {
    if (!BACKEND_BOOT.test(src)) continue;
    if (!SETS_CONFIG_ENV.test(src)) offenders.push(`${file}: boots a backend without setting process.env.GLIMMERVOID_CONFIG`);
    if (SETS_CONFIG_ENV.test(src) && !TEMP_ROOT.test(src)) offenders.push(`${file}: sets GLIMMERVOID_CONFIG to a path outside os.tmpdir()`);
  }
  assert.deepEqual(offenders, [], `A backend booted on the resolved config writes into the operator's own ~/.glimmervoid:\n  ${offenders.join('\n  ')}`);
});

function isolationImportFor(file: string): string {
  const helperFromFile = path.relative(path.dirname(path.join(TESTS_DIR, file)), path.join(TESTS_DIR, 'helpers', 'isolate-home.ts')).split(path.sep).join('/');
  return `import '${helperFromFile.startsWith('.') ? helperFromFile : `./${helperFromFile}`}';`;
}

test('every test file imports the isolation helper first', () => {
  const offenders: string[] = [];
  for (const { file, src } of readTestFiles()) {
    const firstImport = src.split(/\r?\n/).find((line) => /^import\b/.test(line));
    if (firstImport !== isolationImportFor(file)) offenders.push(`${file}: first import must be ${isolationImportFor(file)}`);
  }
  assert.deepEqual(offenders, [], `A test file run as bare node --test resolves the operator's own home and temp folder unless its first import isolates them:\n  ${offenders.join('\n  ')}`);
});

function ghFoldersOnPathOf(childOutput: string): string[] {
  return JSON.parse(childOutput.split('\n').find((line) => line.startsWith('{')) ?? '{}').ghFolders;
}

const BACKEND_HARNESS_PATH = path.join(TESTS_DIR, '..', 'harness', 'support', 'backend-harness.ts');

function harnessBackendScriptIn(harnessTempFolder: string): string {
  return `import fs from "node:fs"; import path from "node:path"; import { prepareIsolatedEnvironment } from ${JSON.stringify(BACKEND_HARNESS_PATH)}; const prepared = await prepareIsolatedEnvironment({ tempDirectory: ${JSON.stringify(harnessTempFolder)}, repoRoots: [], recordSessions: false }); prepared.reservedListener.close(); ${PRINT_GH_FOLDERS_ON_PATH}`;
}

function canListFolder(folder: string): boolean {
  try {
    fs.readdirSync(folder);
    return true;
  } catch {
    return false;
  }
}

const PRINT_GH_FOLDERS_ON_PATH = 'const ghFolders = (process.env.PATH ?? "").split(path.delimiter).filter((folder) => fs.existsSync(path.join(folder, "gh"))); console.log(JSON.stringify({ ghFolders }))';

test('a test file and a harness backend see no gh login, cannot run a gh of the machine running them, and refuse to start when they cannot strip one', () => {
  const madeUpLoginFolder = fs.mkdtempSync(path.join(process.env.TMPDIR ?? TESTS_DIR, 'made-up-gh-login-'));
  fs.writeFileSync(path.join(madeUpLoginFolder, 'hosts.yml'), 'github.com:\n    oauth_token: made-up-token\n');
  const madeUpTokens = Object.fromEntries(['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GLIMMERVOID_GIT_CREDENTIAL_URL'].map((name) => [name, 'made-up-token']));
  const madeUpHostGhFolder = fs.mkdtempSync(path.join(process.env.TMPDIR ?? TESTS_DIR, 'made-up-host-gh-'));
  fs.writeFileSync(path.join(madeUpHostGhFolder, 'gh'), '#!/bin/sh\necho made-up host gh\n', { mode: 0o755 });
  const hostEnvironment: NodeJS.ProcessEnv = { ...process.env, ...madeUpTokens, GH_CONFIG_DIR: madeUpLoginFolder, PATH: [madeUpHostGhFolder, process.env.PATH].join(path.delimiter) };
  delete hostEnvironment.GLIMMERVOID_TEST_PATH_WITHOUT_AGENTS;
  const printGhEnvironment = 'console.log(JSON.stringify({ home: process.env.GLIMMERVOID_HOME, ghConfig: process.env.GH_CONFIG_DIR, tokens: ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GLIMMERVOID_GIT_CREDENTIAL_URL"].filter((name) => process.env[name] !== undefined) }))';
  const childOutput = execFileSync(process.execPath, ['--import', path.join(TESTS_DIR, 'helpers', 'isolate-home.ts'), '--input-type=module', '-e', `import fs from "node:fs"; import path from "node:path"; ${printGhEnvironment}; ${PRINT_GH_FOLDERS_ON_PATH}`], { encoding: 'utf8', env: hostEnvironment });
  const seen = JSON.parse(childOutput.split('\n').find((line) => line.startsWith('{"home"')) ?? '{}');
  assert.deepEqual(seen.tokens, [], 'isolate-home clears every gh token variable');
  assert.ok(typeof seen.ghConfig === 'string' && seen.ghConfig.startsWith(`${seen.home}${path.sep}`), `isolate-home points gh at a folder inside the test home, not ${seen.ghConfig}`);
  assert.equal(fs.readdirSync(seen.ghConfig).length, 0, 'the gh config folder a test sees holds no login');
  assert.deepEqual(ghFoldersOnPathOf(childOutput.split('\n').filter((line) => line.startsWith('{"ghFolders"')).join('\n')), [], 'isolate-home leaves no gh on PATH, since gh reads a keyring login no config folder controls');

  const harnessTempFolder = fs.mkdtempSync(path.join(process.env.TMPDIR ?? TESTS_DIR, 'harness-backend-'));
  const harnessOutput = execFileSync(process.execPath, ['--input-type=module', '-e', harnessBackendScriptIn(harnessTempFolder)], { encoding: 'utf8', env: hostEnvironment });
  assert.deepEqual(ghFoldersOnPathOf(harnessOutput), [], 'prepareIsolatedEnvironment leaves no gh on the harness backend PATH');

  const unlistableHostGhFolder = fs.mkdtempSync(path.join(process.env.TMPDIR ?? TESTS_DIR, 'unlistable-host-gh-'));
  fs.writeFileSync(path.join(unlistableHostGhFolder, 'gh'), '#!/bin/sh\necho made-up host gh\n', { mode: 0o755 });
  fs.chmodSync(unlistableHostGhFolder, 0o111);
  try {
    const isListableByThisRun = canListFolder(unlistableHostGhFolder);
    const unlistableEnvironment = { ...hostEnvironment, PATH: [unlistableHostGhFolder, hostEnvironment.PATH].join(path.delimiter) };
    const isolatedChild = spawnSync(process.execPath, ['--import', path.join(TESTS_DIR, 'helpers', 'isolate-home.ts'), '--input-type=module', '-e', `import fs from "node:fs"; import path from "node:path"; ${PRINT_GH_FOLDERS_ON_PATH}`], { encoding: 'utf8', env: unlistableEnvironment });
    const harnessChild = spawnSync(process.execPath, ['--input-type=module', '-e', harnessBackendScriptIn(fs.mkdtempSync(path.join(process.env.TMPDIR ?? TESTS_DIR, 'harness-backend-')))], { encoding: 'utf8', env: unlistableEnvironment });
    for (const [isolatingStep, child] of [['isolate-home', isolatedChild], ['prepareIsolatedEnvironment', harnessChild]] as const) {
      if (isListableByThisRun) {
        assert.deepEqual([child.status, ghFoldersOnPathOf(child.stdout)], [0, []], `${isolatingStep} strips gh from a folder this run can list`);
        continue;
      }
      assert.notEqual(child.status, 0, `${isolatingStep} refuses to go on when gh sits in a PATH folder it cannot list`);
      assert.ok(child.stderr.includes(`${isolatingStep} could not strip a host command from PATH`) && child.stderr.includes(path.join(unlistableHostGhFolder, 'gh')), `${isolatingStep} names the reachable gh: ${child.stderr}`);
    }
  } finally {
    fs.chmodSync(unlistableHostGhFolder, 0o755);
  }
});
