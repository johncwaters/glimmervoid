import { createHash } from 'node:crypto';
import type { SshPublicKey } from './ssh-signing-core.ts';
import type { CommitSigningRecord, CommitSigningStatus, GitIdentity, GithubUser } from '../../shared/contracts/commit-signing.ts';
import type { AgentNote } from '../../shared/contracts/hooks.ts';

const OWN_SIGNING_SETTINGS_PATTERN = '^(user\\.signingkey|gpg\\..+|(commit|tag|push)\\.gpgsign)$';
const HOST_SIGNING_MARKER_LINE = '[glimmervoid]\n\thostSigning = true\n';
const INCLUDED_SYSTEM_CONFIG_PATTERN = /^\[include\]\n\tpath = (.+)$/m;

function sshPublicKeyFingerprint(publicKey: SshPublicKey): string {
  const digest = createHash('sha256').update(Buffer.from(publicKey.keyBlob, 'base64')).digest('base64');
  return `SHA256:${digest.replace(/=+$/, '')}`;
}

function quoteGitConfigValue(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

interface HostSigningSettings {
  publicKeyText: string;
  allowedSignersPath: string;
}

function userSectionText(identity: GitIdentity | null, signing: HostSigningSettings | null): string {
  const settingLines = [
    ...(identity ? [`name = ${quoteGitConfigValue(identity.name)}`, `email = ${quoteGitConfigValue(identity.email)}`] : []),
    ...(signing ? [`signingkey = ${quoteGitConfigValue(`key::${signing.publicKeyText}`)}`] : []),
  ];
  return settingLines.length === 0 ? '' : `[user]\n${settingLines.map((line) => `\t${line}\n`).join('')}`;
}

function signingSectionsText(signing: HostSigningSettings | null): string {
  if (!signing) return '';
  return `[gpg]\n\tformat = ssh\n[gpg "ssh"]\n\tallowedSignersFile = ${quoteGitConfigValue(signing.allowedSignersPath)}\n[commit]\n\tgpgsign = true\n`;
}

function hostGitConfigText({ signing, identity, baseSystemConfigPath }: { signing: HostSigningSettings | null; identity: GitIdentity | null; baseSystemConfigPath: string | null }): string {
  const defaults = `${HOST_SIGNING_MARKER_LINE}${userSectionText(identity, signing)}${signingSectionsText(signing)}`;
  return baseSystemConfigPath === null ? defaults : `${defaults}[include]\n\tpath = ${quoteGitConfigValue(baseSystemConfigPath)}\n`;
}

function allowedSignersText({ principal, publicKeyText }: { principal: string; publicKeyText: string }): string {
  return `${principal} namespaces="git" ${publicKeyText}\n`;
}

function githubNoreplyIdentity(user: GithubUser): GitIdentity {
  return { name: user.name?.trim() || user.login, email: `${user.id}+${user.login}@users.noreply.github.com` };
}

function isHostSigningSystemConfig(configText: string): boolean {
  return configText.startsWith(HOST_SIGNING_MARKER_LINE);
}

function includedSystemConfigPath(configText: string): string | null {
  const quotedPath = INCLUDED_SYSTEM_CONFIG_PATTERN.exec(configText)?.[1];
  if (!quotedPath) return null;
  return quotedPath.slice(1, -1).replace(/\\(["\\])/g, '$1');
}

function hostSigningGitEnv({ systemConfigPath, baseSystemConfigPath, usesHostConfig, inheritsHostSigningConfig }: {
  systemConfigPath: string;
  baseSystemConfigPath: string | null;
  usesHostConfig: boolean;
  inheritsHostSigningConfig: boolean;
}): Record<string, string> {
  if (usesHostConfig) return { GIT_CONFIG_SYSTEM: systemConfigPath, GIT_CONFIG_NOSYSTEM: '0' };
  if (!inheritsHostSigningConfig) return {};
  return baseSystemConfigPath === null ? { GIT_CONFIG_NOSYSTEM: '1' } : { GIT_CONFIG_SYSTEM: baseSystemConfigPath, GIT_CONFIG_NOSYSTEM: '0' };
}

function commitSigningStatusOf({ hostKey, record, connectedLogin, githubState, problem }: {
  hostKey: { publicKeyText: string; fingerprint: string } | null;
  record: CommitSigningRecord;
  connectedLogin: string | null;
  githubState: CommitSigningStatus['githubState'];
  problem: string | null;
}): CommitSigningStatus {
  const canRegister = connectedLogin !== null;
  const identity = record.identity;
  const isSwitchedOff = record.isSwitchedOff;
  if (!hostKey) return { state: 'off', fingerprint: null, publicKey: null, login: null, canRegister, isSwitchedOff, githubState, problem, identity };
  const registration = record.github;
  return {
    state: registration ? 'registered' : 'unregistered',
    fingerprint: hostKey.fingerprint,
    publicKey: hostKey.publicKeyText,
    login: registration?.login ?? connectedLogin,
    canRegister,
    isSwitchedOff,
    githubState,
    problem,
    identity,
  };
}

function githubRefusalText(action: 'register' | 'delete' | 'list', status: number, githubMessage: string | null): string {
  const said = githubMessage ? `: ${githubMessage}` : '';
  if (status === 401) return `GitHub did not accept the connected sign-in (HTTP 401${said}). Reconnect GitHub.`;
  if (status === 403 || status === 404) return `GitHub refused to ${action} the signing key (HTTP ${status}${said}). The Glimmervoid App needs the account permission "SSH signing keys: Read and write"; reconnect GitHub after it is granted.`;
  return `GitHub refused to ${action} the signing key (HTTP ${status}${said}).`;
}

const HOST_SIGNING_NOTE_TEXT = "Commits in this session sign through Glimmervoid. Run git from this session's own shell, never inside devbox shell, nix develop or a container, which drop the GLIMMERVOID_SIGN_URL and GIT_CONFIG_* variables signing needs. Never turn signing off to get a commit through.";

function globalOverrideConfigText({ includedPaths, signing }: { includedPaths: readonly string[]; signing: HostSigningSettings }): string {
  const includes = includedPaths.map((includedPath) => `[include]\n\tpath = ${quoteGitConfigValue(includedPath)}\n`).join('');
  return `${includes}${userSectionText(null, signing)}${signingSectionsText(signing)}`;
}

const HOST_SIGNING_NOTE: AgentNote = {
  name: 'Commit signing',
  carriedBy: 'UserPromptSubmit',
  firesWhen: 'the first prompt of a conversation, when Glimmervoid holds a commit signing key registered on GitHub',
  text: HOST_SIGNING_NOTE_TEXT,
  isTemplate: false,
};

export { allowedSignersText, commitSigningStatusOf, githubNoreplyIdentity, githubRefusalText, hostGitConfigText, globalOverrideConfigText, hostSigningGitEnv, HOST_SIGNING_NOTE, HOST_SIGNING_NOTE_TEXT, includedSystemConfigPath, isHostSigningSystemConfig, OWN_SIGNING_SETTINGS_PATTERN, sshPublicKeyFingerprint };
