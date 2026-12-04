import fs from 'node:fs';
import path from 'node:path';
import { GIT_CREDENTIAL_URL_ENV } from '../../shared/contracts/session.ts';

function commandNameOf(entryName: string): string {
  return process.platform === 'win32' ? path.parse(entryName).name : entryName;
}

function listFolderEntries(folder: string): string[] {
  try {
    return fs.readdirSync(folder);
  } catch {
    return [];
  }
}

function linkEntry(target: string, linkPath: string): void {
  try {
    fs.symlinkSync(target, linkPath);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EPERM') || !fs.statSync(target).isFile()) throw error;
    fs.copyFileSync(target, linkPath);
  }
}

function agentFreeCopyOf(folder: string, agentCommandNames: ReadonlySet<string>, makeFolder: (prefix: string) => string): string {
  const entries = listFolderEntries(folder);
  if (!entries.some((entryName) => agentCommandNames.has(commandNameOf(entryName)))) return folder;
  const agentFreeFolder = makeFolder('glimmervoid-test-bin-');
  for (const entryName of entries.filter((candidate) => !agentCommandNames.has(commandNameOf(candidate)))) linkEntry(path.join(folder, entryName), path.join(agentFreeFolder, entryName));
  return agentFreeFolder;
}

function pathFoldersOf(pathValue: string): string[] {
  return pathValue.split(path.delimiter).filter((folder) => folder !== '');
}

export function pathWithoutAgentCommands(pathValue: string, agentCommandNames: ReadonlySet<string>, makeFolder: (prefix: string) => string): string {
  return pathFoldersOf(pathValue).map((folder) => agentFreeCopyOf(folder, agentCommandNames, makeFolder)).join(path.delimiter);
}

function agentCommandsIn(folder: string, agentCommandNames: ReadonlySet<string>): string[] {
  const commandsListed = listFolderEntries(folder).filter((entryName) => agentCommandNames.has(commandNameOf(entryName)));
  const commandsRunnableFromAnUnlistableFolder = [...agentCommandNames].filter((commandName) => fs.existsSync(path.join(folder, commandName)));
  return [...new Set([...commandsListed, ...commandsRunnableFromAnUnlistableFolder])].map((entryName) => path.join(folder, entryName));
}

export function listAgentCommandsOnPath(pathValue: string, agentCommandNames: ReadonlySet<string>, allowedFolders: readonly string[]): string[] {
  const allowedFoldersResolved = new Set(allowedFolders.map((folder) => path.resolve(folder)));
  return pathFoldersOf(pathValue)
    .filter((folder) => !allowedFoldersResolved.has(path.resolve(folder)))
    .flatMap((folder) => agentCommandsIn(folder, agentCommandNames));
}

export const HOST_LOGIN_COMMAND_NAMES: readonly string[] = ['gh'];

export function refuseReachableHostCommands(pathValue: string, strippedCommandNames: ReadonlySet<string>, isolatingStep: string): void {
  const reachableCommands = listAgentCommandsOnPath(pathValue, strippedCommandNames, []);
  if (reachableCommands.length > 0) throw new Error(`${isolatingStep} could not strip a host command from PATH, so a run would reach it: ${reachableCommands.join(', ')}`);
}

export const GITHUB_LOGIN_VARIABLES: readonly string[] = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', GIT_CREDENTIAL_URL_ENV];

export function isolateGithubLogin(env: NodeJS.ProcessEnv, emptyGhConfigFolder: string): void {
  for (const name of GITHUB_LOGIN_VARIABLES) delete env[name];
  fs.mkdirSync(emptyGhConfigFolder, { recursive: true });
  env.GH_CONFIG_DIR = emptyGhConfigFolder;
}
