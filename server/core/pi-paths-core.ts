import path from 'node:path';
import { z } from 'zod';
import { parseJsonOrNull } from '../../shared/coerce.ts';
import { expandTilde, resolveHomeDir } from './claude-config-paths-core.ts';

const SESSION_FILE_SUFFIX = '.jsonl';
const SETTINGS_FILE_NAME = 'settings.json';

const PiSettings = z.object({ sessionDir: z.string() });

function piAgentFolder(env: NodeJS.ProcessEnv, homeDir: string): string {
  const configured = env.PI_CODING_AGENT_DIR?.trim();
  const expanded = configured ? expandTilde(configured, env, homeDir) : null;
  return expanded ? path.resolve(expanded) : path.join(resolveHomeDir(env, homeDir) ?? homeDir, '.pi', 'agent');
}

function piSettingsPath(env: NodeJS.ProcessEnv, homeDir: string): string {
  return path.join(piAgentFolder(env, homeDir), SETTINGS_FILE_NAME);
}

function chosenSessionFolders(env: NodeJS.ProcessEnv, homeDir: string, settingsText: string): string[] {
  const settings = PiSettings.safeParse(parseJsonOrNull(settingsText)).data;
  return [env.PI_CODING_AGENT_SESSION_DIR, settings?.sessionDir].flatMap((configured) => {
    const expanded = expandTilde(configured?.trim() ?? '', env, homeDir);
    return path.isAbsolute(expanded) ? [path.resolve(expanded)] : [];
  });
}

function piSessionRoots(env: NodeJS.ProcessEnv, homeDir: string, settingsText: string): string[] {
  return [...new Set([...chosenSessionFolders(env, homeDir, settingsText), path.join(piAgentFolder(env, homeDir), 'sessions')])];
}

function piSessionFolderFor(cwd: string, env: NodeJS.ProcessEnv, homeDir: string, settingsText: string): { folder: string; isSharedByProjects: boolean } {
  const [chosenFolder] = chosenSessionFolders(env, homeDir, settingsText);
  if (chosenFolder !== undefined) return { folder: chosenFolder, isSharedByProjects: true };
  const projectFolderName = `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
  return { folder: path.join(piAgentFolder(env, homeDir), 'sessions', projectFolderName), isSharedByProjects: false };
}

function piSessionIdFromPath(filePath: string): string | null {
  const fileName = path.basename(filePath);
  if (!fileName.endsWith(SESSION_FILE_SUFFIX)) return null;
  const idStart = fileName.indexOf('_') + 1;
  return fileName.slice(idStart, -SESSION_FILE_SUFFIX.length) || null;
}

export { piAgentFolder, piSessionFolderFor, piSessionIdFromPath, piSessionRoots, piSettingsPath };
