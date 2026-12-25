import '../../harness/support/disable-telemetry.ts';
import '../../harness/support/git-local-env.ts';
import { describeOpenHandles } from './timer-trace.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';
import { isMainThread } from 'node:worker_threads';
import { HOST_LOGIN_COMMAND_NAMES, isolateGithubLogin, pathWithoutAgentCommands, refuseReachableHostCommands } from '../../harness/support/host-isolation.ts';
import { ENV_SECRET_BINDINGS } from '../../server/core/config-secrets-core.ts';
import { GIT_CREDENTIAL_URL_ENV } from '../../shared/contracts/session.ts';
import { TRANSCRIPT_LOCATION_VARIABLES } from './transcript-homes.ts';

const REMOVAL_ATTEMPTS_WHILE_A_LATE_WRITER_FINISHES = 40;
const GRACE_AFTER_LAST_TEST_MS = 30_000;
const DELAY_BETWEEN_REMOVAL_ATTEMPTS_MS = 25;

function isDirectoryNotEmptyError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOTEMPTY';
}

function sleepSync(delayMs: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
}

function removeFolderOutlastingLateWriters(folder: string): void {
  for (let attempt = 1; attempt <= REMOVAL_ATTEMPTS_WHILE_A_LATE_WRITER_FINISHES; attempt++) {
    try {
      fs.rmSync(folder, { recursive: true, force: true });
      return;
    } catch (error) {
      if (!isDirectoryNotEmptyError(error)) throw error;
    }
    sleepSync(DELAY_BETWEEN_REMOVAL_ATTEMPTS_MS);
  }
}

function mintFolderRemovedOnExit(prefix: string): string {
  const mintedFolder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  process.on('exit', () => removeFolderOutlastingLateWriters(mintedFolder));
  return mintedFolder;
}

function resolveIsolatedTestHome(): string {
  const sharedByParent = process.env.GLIMMERVOID_TEST_HOME;
  if (sharedByParent) return sharedByParent;

  const mintedHome = mintFolderRemovedOnExit('glimmervoid-test-home-');
  process.env.GLIMMERVOID_TEST_HOME = mintedHome;
  return mintedHome;
}

const INHERITED_GIT_REACH_VARIABLES = [
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'GIT_EDITOR',
  'GIT_SEQUENCE_EDITOR',
  GIT_CREDENTIAL_URL_ENV,
];
const isInheritedGitConfigEntry = (name: string): boolean => name.startsWith('GIT_CONFIG_KEY_') || name.startsWith('GIT_CONFIG_VALUE_');

function failFileLeftOpen(): void {
  process.stderr.write(`a test file left a handle open after its last test: ${process.argv[1]}\n${describeOpenHandles().join('\n')}\n`);
  process.exit(1);
}

async function isolateThisProcess(): Promise<void> {
  for (const binding of ENV_SECRET_BINDINGS) delete process.env[binding.environmentVariable];
  delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;

  process.env.GLIMMERVOID_HOME = resolveIsolatedTestHome();
  process.env.CLAUDE_CONFIG_DIR = path.join(process.env.GLIMMERVOID_HOME, 'claude-config');
  for (const transcriptLocationVariable of TRANSCRIPT_LOCATION_VARIABLES.filter((name) => name !== 'CLAUDE_CONFIG_DIR')) process.env[transcriptLocationVariable] = path.join(process.env.GLIMMERVOID_HOME, transcriptLocationVariable.toLowerCase());

  const isolatedTestTemp = mintFolderRemovedOnExit('glimmervoid-test-tmp-');
  for (const temporaryFolderVariable of ['TMPDIR', 'TEMP', 'TMP']) process.env[temporaryFolderVariable] = isolatedTestTemp;

  for (const name of Object.keys(process.env).filter(isInheritedGitConfigEntry)) delete process.env[name];
  for (const name of INHERITED_GIT_REACH_VARIABLES) delete process.env[name];

  const isolatedGitConfig = path.join(process.env.GLIMMERVOID_HOME, 'gitconfig');
  if (!fs.existsSync(isolatedGitConfig)) fs.writeFileSync(isolatedGitConfig, '[user]\n\tname = Glimmervoid Test\n\temail = test@glimmervoid.invalid\n');
  process.env.GIT_CONFIG_GLOBAL = isolatedGitConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_TERMINAL_PROMPT = '0';
  isolateGithubLogin(process.env, path.join(process.env.GLIMMERVOID_HOME, 'gh-config'));

  if (process.env.GLIMMERVOID_TEST_PATH_WITHOUT_AGENTS !== '1') {
    const { BUILT_IN_AGENTS } = await import('../../session/adapters/index.ts');
    const agentCommandNames = new Set([...BUILT_IN_AGENTS.filter(({ tier }) => tier !== 'shell').map(({ adapter }) => adapter.commandName), ...HOST_LOGIN_COMMAND_NAMES]);
    process.env.PATH = pathWithoutAgentCommands(process.env.PATH ?? '', agentCommandNames, mintFolderRemovedOnExit);
    refuseReachableHostCommands(process.env.PATH, agentCommandNames, 'isolate-home');
    process.env.GLIMMERVOID_TEST_PATH_WITHOUT_AGENTS = '1';
  }

  after(() => {
    setTimeout(failFileLeftOpen, GRACE_AFTER_LAST_TEST_MS).unref();
  });
}

const hasIsolatedEnvironmentOfItsParent = !isMainThread && process.env.GLIMMERVOID_TEST_HOME !== undefined;
if (!hasIsolatedEnvironmentOfItsParent) await isolateThisProcess();
