import fsp from 'node:fs/promises';
import type { RequestListener, Server } from 'node:http';
import { findNodeLauncherPath, resolveSrtCliPath, seatbeltLauncherPath } from '../runtime-paths.ts';
import { firstCommandOnPath } from '../stable-node-path.ts';
import type { PrepareSandbox } from '../../session/sessions.ts';
import type { SandboxRefusalCode } from '../../session/session-launch.ts';
import { sessionSandboxFor } from './sandbox-launch.ts';
import { createCredentialProxies } from './credential-proxy.ts';
import { createLoginRefresher } from './login-refresh.ts';
import type { ModelLogin } from './credential-proxy.ts';
import { isKeyringLoginAgent, keyringEntryFor, modelTokenFrom } from './core/credential-decider-core.ts';
import { antigravityLoginOf } from './core/keyring-login-core.ts';
import type { AntigravityLogin } from './core/keyring-login-core.ts';
import { nextRefreshAtMs } from './core/login-refresh-core.ts';
import { clock } from '../../shared/clock.ts';
import { readKeyringSecret } from './keyring-reader.ts';
import type { KeyringRead } from './keyring-reader.ts';
import type { SandboxLauncher, SandboxTools } from './sandbox-launch.ts';

interface ModelLoginAccess {
  readModelToken: (login: ModelLogin) => Promise<string | null>;
  readKeyringLogin: (agent: string) => Promise<KeyringRead>;
  watchLogin: (login: ModelLogin) => { ready: Promise<void>; unwatch: () => void };
  refreshIfDue: (login: ModelLogin) => Promise<void>;
  recheckAll: () => void;
}

function createModelLoginAccess(logger: Pick<Console, 'warn'>): ModelLoginAccess {
  const loginRefresher = createLoginRefresher(logger, readKeyringLogin);
  return {
    readModelToken: (login) => readModelToken(login, loginRefresher.refreshIfDue),
    readKeyringLogin,
    watchLogin: loginRefresher.watch,
    refreshIfDue: loginRefresher.refreshIfDue,
    recheckAll: loginRefresher.recheckAll,
  };
}

interface SessionSandboxWiring {
  platform: NodeJS.Platform;
  glimmervoidHome: string;
  configPath: string;
  agentIngressServer: Server;
  listenIngressSocket: (options: { socketPath: string; ingressApp: RequestListener }) => Promise<{ close(): Promise<void> }>;
  getIngressPort: () => number | null;
  getExtraAllowedHosts: () => readonly string[];
  isWeakerNetworkIsolationOn: () => boolean;
  getAgentAccountFolders: () => readonly string[];
  githubUserToken: () => Promise<string | null>;
  modelLogins?: ModelLoginAccess;
  logger: Pick<Console, 'warn'>;
}

interface ProxyCertificateAuthority {
  certificatePem: string;
  privateKeyPem: string;
}

async function generateProxyCertificateAuthority(): Promise<ProxyCertificateAuthority> {
  const { generateCa } = await import('@anthropic-ai/sandbox-runtime');
  const generated = generateCa({ cn: 'Glimmervoid session egress' });
  return { certificatePem: generated.certPem, privateKeyPem: generated.keyPem };
}

const REMEMBERED_LOGIN_MAX_AGE_MS = 30_000;

interface RememberedLogin {
  login: AntigravityLogin | null;
  readAtMs: number;
}

const rememberedLoginByAgent = new Map<string, RememberedLogin>();

function loginOfRead(read: KeyringRead): AntigravityLogin | null {
  return 'refusal' in read ? null : antigravityLoginOf(read.secret);
}

async function readKeyringLogin(agent: string): Promise<KeyringRead> {
  const keyringEntry = keyringEntryFor(agent);
  if (keyringEntry === null) return { refusal: `${agent} keeps no keyring login Glimmervoid reads` };
  const read = await readKeyringSecret(keyringEntry);
  const isAnswer = !('refusal' in read) || read.isLinkFailure !== true;
  if (isAnswer) rememberedLoginByAgent.set(agent, { login: loginOfRead(read), readAtMs: clock.nowMs() });
  return read;
}

async function rereadRememberedLogin(agent: string): Promise<AntigravityLogin | null> {
  await readKeyringLogin(agent);
  return rememberedLoginByAgent.get(agent)?.login ?? null;
}

function isLoginFresh(agent: string, login: AntigravityLogin | null): login is AntigravityLogin {
  return login !== null && clock.nowMs() < nextRefreshAtMs(agent, login.expiresAtMs, 0);
}

function rememberedFreshLogin(agent: string): AntigravityLogin | null {
  const remembered = rememberedLoginByAgent.get(agent);
  if (remembered === undefined || clock.nowMs() - remembered.readAtMs >= REMEMBERED_LOGIN_MAX_AGE_MS) return null;
  return isLoginFresh(agent, remembered.login) ? remembered.login : null;
}

async function readKeyringToken(login: ModelLogin, refreshIfDue: (login: ModelLogin) => Promise<void>): Promise<string | null> {
  const remembered = rememberedFreshLogin(login.agent);
  if (remembered !== null) return remembered.accessToken;
  const current = await rereadRememberedLogin(login.agent);
  if (current === null || isLoginFresh(login.agent, current)) return current?.accessToken ?? null;
  await refreshIfDue(login);
  const afterRefresh = await rereadRememberedLogin(login.agent);
  return afterRefresh !== null && clock.nowMs() < afterRefresh.expiresAtMs ? afterRefresh.accessToken : null;
}

async function readModelToken(login: ModelLogin, refreshIfDue: (login: ModelLogin) => Promise<void>): Promise<string | null> {
  if (isKeyringLoginAgent(login.agent)) return readKeyringToken(login, refreshIfDue);
  if (login.loginFile === null) return null;
  const loginFileText = await fsp.readFile(login.loginFile, 'utf8').catch(() => null);
  return loginFileText === null ? null : modelTokenFrom(login.agent, loginFileText);
}

const SANDBOXED_PLATFORMS: readonly NodeJS.Platform[] = Object.freeze(['linux', 'darwin']);

async function findSandboxLauncher(platform: NodeJS.Platform): Promise<SandboxLauncher | { refusal: string }> {
  if (platform === 'darwin') return { kind: 'seatbelt', seatbeltLauncherPath };
  const socatPath = await firstCommandOnPath('socat');
  if (socatPath === null) return { refusal: 'socat is not on PATH' };
  return { kind: 'bubblewrap', socatPath };
}

async function findSandboxTools(platform: NodeJS.Platform): Promise<SandboxTools | { refusal: string }> {
  const srtCliPath = resolveSrtCliPath();
  if (srtCliPath === null) return { refusal: 'the sandbox runtime (srt) is not installed' };
  const launcher = await findSandboxLauncher(platform);
  if ('refusal' in launcher) return launcher;
  const nodePath = await findNodeLauncherPath();
  if (nodePath === null) return { refusal: 'node is not on PATH' };
  return { nodePath, srtCliPath, launcher };
}

const RUNTIME_COMMANDS_BY_PLATFORM: Readonly<Partial<Record<NodeJS.Platform, readonly string[]>>> = Object.freeze({ linux: ['bwrap', 'rg'], darwin: ['sandbox-exec'] });

async function missingRuntimeCommand(platform: NodeJS.Platform): Promise<string | null> {
  const commandPaths = await Promise.all((RUNTIME_COMMANDS_BY_PLATFORM[platform] ?? []).map(async (command) => ({ command, commandPath: await firstCommandOnPath(command) })));
  const missing = commandPaths.find((found) => found.commandPath === null);
  return missing ? `${missing.command} is not on PATH` : null;
}

function refusingSandbox(reason: string, code: SandboxRefusalCode): PrepareSandbox {
  return async () => ({ ok: false, reason, code });
}

interface SessionSandbox {
  sandboxFor: (sessionTempFolder: string | null, hiddenFolders: readonly string[]) => PrepareSandbox;
  refusal: () => Promise<string | null>;
  recheckLogins: () => void;
}

function createSessionSandbox(wiring: SessionSandboxWiring): SessionSandbox | null {
  if (!SANDBOXED_PLATFORMS.includes(wiring.platform)) return null;
  let foundTools: SandboxTools | null = null;
  let certificateAuthority: Promise<ProxyCertificateAuthority> | null = null;
  const proxyCertificateAuthority = () => {
    certificateAuthority ??= generateProxyCertificateAuthority();
    return certificateAuthority;
  };
  const resolveTools = async () => {
    if (foundTools !== null) return foundTools;
    const tools = await findSandboxTools(wiring.platform);
    if (!('refusal' in tools)) foundTools = tools;
    return tools;
  };
  const modelLogins = wiring.modelLogins ?? createModelLoginAccess(wiring.logger);
  const credentialProxies = createCredentialProxies({
    resolveTools,
    certificateAuthorityPem: async () => {
      const authority = await proxyCertificateAuthority();
      return `${authority.privateKeyPem.trim()}\n${authority.certificatePem.trim()}\n`;
    },
    readGithubToken: wiring.githubUserToken,
    readModelToken: modelLogins.readModelToken,
    watchLogin: modelLogins.watchLogin,
    logger: wiring.logger,
  });
  const dependencies = {
    glimmervoidHome: wiring.glimmervoidHome,
    configPath: wiring.configPath,
    ingressRequestListener: ((request, response) => { wiring.agentIngressServer.emit('request', request, response); }) satisfies RequestListener,
    listenIngressSocket: wiring.listenIngressSocket,
    getIngressPort: wiring.getIngressPort,
    getExtraAllowedHosts: wiring.getExtraAllowedHosts,
    isWeakerNetworkIsolationOn: wiring.isWeakerNetworkIsolationOn,
    getAgentAccountFolders: wiring.getAgentAccountFolders,
    resolveTools,
    credentialProxies,
    readKeyringLogin: modelLogins.readKeyringLogin,
    proxyCertificatePem: async () => (await proxyCertificateAuthority()).certificatePem,
  };
  return {
    sandboxFor: (sessionTempFolder, hiddenFolders) => sessionTempFolder === null
      ? refusingSandbox('the session has no temp folder to hold its sandbox', 'SANDBOX_NO_TEMP_FOLDER')
      : sessionSandboxFor(dependencies, sessionTempFolder, hiddenFolders),
    refusal: async () => {
      const tools = await resolveTools();
      if ('refusal' in tools) return tools.refusal;
      return missingRuntimeCommand(wiring.platform);
    },
    recheckLogins: modelLogins.recheckAll,
  };
}

export { createModelLoginAccess, createSessionSandbox };
export type { ModelLoginAccess };
