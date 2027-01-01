import { createHash } from 'node:crypto';
import path from 'node:path';
import { safePathSegment } from '../../shared/paths.ts';
import { MemoryStoreFile } from '../../shared/contracts/memory.ts';
import { BOARD_STORE_FILENAME } from '../whiteboard/board-store-core.ts';

const CONFIG_STATE_FOLDER_NAME = 'configs';
const CONFIG_STATE_HASH_HEX_LENGTH = 12;

const GLIMMERVOID_STATE_NAMES = Object.freeze([
  'agent-accounts',
  'agent-logins',
  'bin',
  'commit-sessions',
  'commit-signing',
  'director-state.json',
  'displays',
  'feature-hints.json',
  'gh-bin',
  'github-connection-alerts.json',
  'hand-links.json',
  'home-identity.json',
  'machine-link-backs.json',
  'machine-links.json',
  'machine-sleep.json',
  'memory.json',
  'owned-paths.json',
  'pack-session-files',
  'pairings-seen.json',
  'pairings.json',
  'peer-messages',
  'phone-alerts.json',
  'placed-children.json',
  'plans',
  'provenance-writer.json',
  'recordings',
  'reviews',
  'shown',
  'shown-check-runs.json',
  'spawned-children',
  'speech',
  'terminal-keeper',
  'traces',
  'uploads',
  'usage-budget-state.json',
  'usage-lanes.json',
  'usage-plan-limits.json',
  'usage-scan',
  'usage-scan-snapshot.json',
  'usage-warehouse.json',
  'vault-home.json',
  'wakes.json',
  'web-push.json',
  'whiteboards',
] as const);

type GlimmervoidStateName = typeof GLIMMERVOID_STATE_NAMES[number];

const HOST_SIGNING_KEY_FOLDER_NAME: GlimmervoidStateName = 'commit-signing';
const HAND_LINKS_FILENAME: GlimmervoidStateName = 'hand-links.json';
const HOME_IDENTITY_FILENAME: GlimmervoidStateName = 'home-identity.json';
const MACHINE_LINK_BACKS_FILENAME: GlimmervoidStateName = 'machine-link-backs.json';
const MACHINE_LINKS_FILENAME: GlimmervoidStateName = 'machine-links.json';
const MACHINE_SLEEP_FILENAME: GlimmervoidStateName = 'machine-sleep.json';
const PAIRINGS_FILENAME: GlimmervoidStateName = 'pairings.json';
const PAIRINGS_SEEN_FILENAME: GlimmervoidStateName = 'pairings-seen.json';
const VAULT_HOME_FILENAME: GlimmervoidStateName = 'vault-home.json';
const WEB_PUSH_FILENAME: GlimmervoidStateName = 'web-push.json';

const SESSION_ID_IN_NAME = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

type ConfigFolderMove =
  | { kind: 'whole' }
  | { kind: 'sessionEntries' }
  | { kind: 'wholeWhenHolding'; markers: readonly string[] }
  | { kind: 'wholeWhenParsing'; schema: { safeParse: (value: unknown) => { success: boolean } } }
  | { kind: 'left' };

const WHOLE: ConfigFolderMove = { kind: 'whole' };
const SESSION_ENTRIES: ConfigFolderMove = { kind: 'sessionEntries' };

const CONFIG_FOLDER_MOVE_BY_NAME: Readonly<Record<GlimmervoidStateName, ConfigFolderMove>> = Object.freeze({
  'agent-accounts': WHOLE,
  'agent-logins': WHOLE,
  bin: { kind: 'left' },
  'commit-sessions': WHOLE,
  'commit-signing': WHOLE,
  'director-state.json': WHOLE,
  displays: SESSION_ENTRIES,
  'feature-hints.json': WHOLE,
  'gh-bin': WHOLE,
  'github-connection-alerts.json': WHOLE,
  'hand-links.json': WHOLE,
  'home-identity.json': { kind: 'left' },
  'machine-link-backs.json': WHOLE,
  'machine-links.json': WHOLE,
  'machine-sleep.json': WHOLE,
  'memory.json': { kind: 'wholeWhenParsing', schema: MemoryStoreFile },
  'owned-paths.json': WHOLE,
  'pack-session-files': WHOLE,
  'pairings-seen.json': WHOLE,
  'pairings.json': WHOLE,
  'peer-messages': SESSION_ENTRIES,
  'phone-alerts.json': { kind: 'left' },
  'placed-children.json': WHOLE,
  plans: SESSION_ENTRIES,
  'provenance-writer.json': WHOLE,
  recordings: SESSION_ENTRIES,
  reviews: SESSION_ENTRIES,
  shown: SESSION_ENTRIES,
  'shown-check-runs.json': WHOLE,
  'spawned-children': SESSION_ENTRIES,
  speech: { kind: 'left' },
  'terminal-keeper': { kind: 'left' },
  traces: SESSION_ENTRIES,
  uploads: SESSION_ENTRIES,
  'usage-budget-state.json': WHOLE,
  'usage-lanes.json': WHOLE,
  'usage-plan-limits.json': WHOLE,
  'usage-scan': { kind: 'left' },
  'usage-scan-snapshot.json': WHOLE,
  'usage-warehouse.json': WHOLE,
  'vault-home.json': WHOLE,
  'wakes.json': WHOLE,
  'web-push.json': { kind: 'left' },
  whiteboards: { kind: 'wholeWhenHolding', markers: [BOARD_STORE_FILENAME] },
});

function configFolderMoveOf(name: GlimmervoidStateName): ConfigFolderMove {
  return CONFIG_FOLDER_MOVE_BY_NAME[name];
}

function isSessionEntryName(entryName: string): boolean {
  return SESSION_ID_IN_NAME.test(entryName);
}

function configBackupName(configPath: string): string {
  return `${path.basename(configPath)}.bak`;
}

function configBackupPath({ configPath, stateRoot }: { configPath: string; stateRoot: string }): string {
  return path.join(stateRoot, configBackupName(configPath));
}

function configStateFolderOf({ realConfigFolder, glimmervoidHome }: { realConfigFolder: string; glimmervoidHome: string }): string {
  const configFolderHash = createHash('sha256').update(realConfigFolder).digest('hex').slice(0, CONFIG_STATE_HASH_HEX_LENGTH);
  return path.join(glimmervoidHome, CONFIG_STATE_FOLDER_NAME, `${safePathSegment(path.basename(realConfigFolder))}-${configFolderHash}`);
}

function nameForCopyFromConfigFolder(name: string, nowMs: number): string {
  return `${name}.from-config-${nowMs}`;
}

export { GLIMMERVOID_STATE_NAMES, HAND_LINKS_FILENAME, HOME_IDENTITY_FILENAME, HOST_SIGNING_KEY_FOLDER_NAME, MACHINE_LINK_BACKS_FILENAME, MACHINE_LINKS_FILENAME, MACHINE_SLEEP_FILENAME, PAIRINGS_FILENAME, PAIRINGS_SEEN_FILENAME, VAULT_HOME_FILENAME, WEB_PUSH_FILENAME, configBackupName, configBackupPath, configFolderMoveOf, configStateFolderOf, isSessionEntryName, nameForCopyFromConfigFolder };
export type { GlimmervoidStateName };
