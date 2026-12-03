import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clock } from '../shared/clock.ts';
import { errorCode, errorLabel, isMissingFileError } from '../shared/text.ts';
import { glimmervoidHomeDir } from './core/config-path-core.ts';
import { GLIMMERVOID_STATE_NAMES, configBackupName, configBackupPath, configFolderMoveOf, configStateFolderOf, isSessionEntryName, nameForCopyFromConfigFolder } from './core/glimmervoid-state-core.ts';
import type { GlimmervoidStateName } from './core/glimmervoid-state-core.ts';
import { configSecretsPath, glimmervoidSecretPaths } from './secrets/core/secret-files-core.ts';
import { folderIdentityOf } from './home-lock.ts';

const STATE_FOLDER_MODE = 0o700;

const stateRootByLayout = new Map<string, string>();

function glimmervoidStateRootOf({ configPath, glimmervoidHome }: { configPath: string; glimmervoidHome: string }): string {
  const layoutKey = `${glimmervoidHome}\u0000${configPath}`;
  const knownStateRoot = stateRootByLayout.get(layoutKey);
  if (knownStateRoot !== undefined) return knownStateRoot;
  const isConfigInHome = folderIdentityOf(path.dirname(configPath)) === folderIdentityOf(glimmervoidHome);
  const stateRoot = isConfigInHome ? glimmervoidHome : configStateFolderOf({ realConfigFolder: folderIdentityOf(path.dirname(configPath)), glimmervoidHome });
  if (!isConfigInHome) createStateRoot(stateRoot);
  stateRootByLayout.set(layoutKey, stateRoot);
  return stateRoot;
}

function createStateRoot(stateRoot: string): void {
  try {
    fs.mkdirSync(stateRoot, { recursive: true, mode: STATE_FOLDER_MODE });
  } catch (error) {
    console.warn(`[state] Could not create ${stateRoot} (${errorLabel(error)}); saving server state there will fail.`);
  }
}

function glimmervoidStateRoot(): string {
  const glimmervoidHome = glimmervoidHomeDir(os.homedir(), process.env);
  const configPath = process.env.GLIMMERVOID_CONFIG;
  if (!configPath) return glimmervoidHome;
  return glimmervoidStateRootOf({ configPath: path.resolve(configPath), glimmervoidHome });
}

function configBackupPathOf(configPath: string): string {
  const resolvedConfigPath = path.resolve(configPath);
  return configBackupPath({ configPath: resolvedConfigPath, stateRoot: glimmervoidStateRootOf({ configPath: resolvedConfigPath, glimmervoidHome: glimmervoidHomeDir(os.homedir(), process.env) }) });
}

function secretPathsOf({ glimmervoidHome, configPath }: { glimmervoidHome: string; configPath: string }): string[] {
  const resolvedConfigPath = path.resolve(configPath);
  return glimmervoidSecretPaths({ glimmervoidHome, configPath: resolvedConfigPath, stateRoot: glimmervoidStateRootOf({ configPath: resolvedConfigPath, glimmervoidHome }) });
}

function glimmervoidStatePath(name: GlimmervoidStateName, stateRoot: string = glimmervoidStateRoot()): string {
  return path.join(stateRoot, name);
}

function pathExists(filePath: string): boolean {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch (error) {
    if (isMissingFileError(error)) return false;
    throw error;
  }
}

function freeTargetIn(stateRoot: string, name: string): string {
  const target = path.join(stateRoot, name);
  if (!pathExists(target)) return target;
  return path.join(stateRoot, nameForCopyFromConfigFolder(name, clock.nowMs()));
}

function moveAcrossDevices(source: string, target: string): void {
  const stagingTarget = `${target}.moving-${clock.nowMs()}`;
  try {
    fs.cpSync(source, stagingTarget, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true, verbatimSymlinks: true });
    fs.renameSync(stagingTarget, target);
  } catch (error) {
    fs.rmSync(stagingTarget, { recursive: true, force: true });
    throw error;
  }
  fs.rmSync(source, { recursive: true, force: true });
}

function moveIntoStateRoot(source: string, stateRoot: string, name: string, log: Pick<Console, 'warn'>): void {
  try {
    if (!pathExists(source)) return;
    const target = freeTargetIn(stateRoot, name);
    try {
      fs.renameSync(source, target);
      return;
    } catch (error) {
      if (errorCode(error) !== 'EXDEV') throw error;
    }
    moveAcrossDevices(source, target);
  } catch (error) {
    log.warn(`[state] Could not move ${source} into ${stateRoot} (${errorLabel(error)}); it was left where it is.`);
  }
}

function folderEntryNames(folder: string): string[] {
  try {
    return fs.readdirSync(folder);
  } catch (error) {
    if (isMissingFileError(error)) return [];
    throw error;
  }
}

function folderHoldsAny(folder: string, markers: readonly string[]): boolean {
  return markers.some((marker) => pathExists(path.join(folder, marker)));
}

function jsonOfFile(filePath: string): unknown {
  const text = fs.readFileSync(filePath, 'utf8');
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function fileParses(filePath: string, schema: { safeParse: (value: unknown) => { success: boolean } }): boolean {
  if (!pathExists(filePath)) return false;
  return schema.safeParse(jsonOfFile(filePath)).success;
}

function moveSessionEntriesIntoStateRoot(source: string, target: string, log: Pick<Console, 'warn'>): void {
  try {
    const sessionEntryNames = folderEntryNames(source).filter(isSessionEntryName);
    if (sessionEntryNames.length === 0) return;
    fs.mkdirSync(target, { recursive: true, mode: STATE_FOLDER_MODE });
    for (const entryName of sessionEntryNames) moveIntoStateRoot(path.join(source, entryName), target, entryName, log);
    if (folderEntryNames(source).length === 0) fs.rmdirSync(source);
  } catch (error) {
    log.warn(`[state] Could not move the session files in ${source} into ${target} (${errorLabel(error)}); they were left where they are.`);
  }
}

function moveMarkedFolderIntoStateRoot({ source, stateRoot, name, markers, log }: { source: string; stateRoot: string; name: string; markers: readonly string[]; log: Pick<Console, 'warn'> }): void {
  try {
    if (!folderHoldsAny(source, markers)) return;
  } catch (error) {
    log.warn(`[state] Could not read ${source} (${errorLabel(error)}); it was left where it is.`);
    return;
  }
  moveIntoStateRoot(source, stateRoot, name, log);
}

function moveParsingFileIntoStateRoot({ source, stateRoot, name, schema, log }: { source: string; stateRoot: string; name: string; schema: { safeParse: (value: unknown) => { success: boolean } }; log: Pick<Console, 'warn'> }): void {
  try {
    if (!fileParses(source, schema)) return;
  } catch (error) {
    log.warn(`[state] Could not read ${source} (${errorLabel(error)}); it was left where it is.`);
    return;
  }
  moveIntoStateRoot(source, stateRoot, name, log);
}

function moveStateNameIntoStateRoot({ configFolder, stateRoot, name, log }: { configFolder: string; stateRoot: string; name: GlimmervoidStateName; log: Pick<Console, 'warn'> }): void {
  const source = path.join(configFolder, name);
  const move = configFolderMoveOf(name);
  switch (move.kind) {
    case 'whole':
      moveIntoStateRoot(source, stateRoot, name, log);
      return;
    case 'sessionEntries':
      moveSessionEntriesIntoStateRoot(source, path.join(stateRoot, name), log);
      return;
    case 'wholeWhenHolding':
      moveMarkedFolderIntoStateRoot({ source, stateRoot, name, markers: move.markers, log });
      return;
    case 'wholeWhenParsing':
      moveParsingFileIntoStateRoot({ source, stateRoot, name, schema: move.schema, log });
      return;
    case 'left':
      return;
  }
}

function moveConfigSiblingsIntoStateRoot({ configPath, stateRoot, log }: { configPath: string; stateRoot: string; log: Pick<Console, 'warn'> }): void {
  const configFolder = path.dirname(configPath);
  if (folderIdentityOf(configFolder) === folderIdentityOf(stateRoot)) return;
  for (const name of GLIMMERVOID_STATE_NAMES) moveStateNameIntoStateRoot({ configFolder, stateRoot, name, log });
  const backupName = configBackupName(configPath);
  moveIntoStateRoot(path.join(configFolder, backupName), stateRoot, backupName, log);
}

function createConfigSecretsFolder(configPath: string, log: Pick<Console, 'warn'>): void {
  const secretsFolder = path.dirname(configSecretsPath(configPath));
  try {
    fs.mkdirSync(secretsFolder, { recursive: true, mode: STATE_FOLDER_MODE });
  } catch (error) {
    log.warn(`[state] Could not create ${secretsFolder} (${errorLabel(error)}).`);
  }
}

function prepareConfigFolder({ configPath, glimmervoidHome, log = console }: { configPath: string; glimmervoidHome: string; log?: Pick<Console, 'warn'> }): void {
  const resolvedConfigPath = path.resolve(configPath);
  moveConfigSiblingsIntoStateRoot({ configPath: resolvedConfigPath, stateRoot: glimmervoidStateRootOf({ configPath: resolvedConfigPath, glimmervoidHome }), log });
  createConfigSecretsFolder(resolvedConfigPath, log);
}

export { configBackupPathOf, glimmervoidStatePath, glimmervoidStateRoot, glimmervoidStateRootOf, prepareConfigFolder, secretPathsOf };
