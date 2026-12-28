import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { execFileSync } from "../../server/child-process-safe.ts";
import { hookLaunch } from "../../server/runtime-paths.ts";
import { expandTilde } from "../../server/core/claude-config-paths-core.ts";
import { glimmervoidHomeDir } from "../../server/core/config-path-core.ts";
import { compareSemver } from "../../server/core/update-core.ts";
import { writeTextAtomicSync } from "../../server/json-file.ts";
import { errorMessage } from "../../shared/text.ts";
import { PI_LAUNCH_ENV_NAME, PI_SKIP_PERMISSIONS_FLAG, piLaunchConfigContent, renderPiExtension } from "../core/pi-extension-core.ts";
import type { AgentEnvProfile } from "../core/spawn-env.ts";
import type { HookPayload } from "../../shared/contracts/index.ts";
import type {
  AgentAdapterShape,
  AgentArgsOptions,
  AgentHookProfile,
  AgentTitleProfile,
  GeneratedHomeLaunch,
} from "./index.ts";
import { pathCommandLaunch } from "./path-command-launch.ts";
import { ASK_USER_QUESTION_TOOL_NAME } from "../../shared/contracts/session.ts";

const ID = "pi";
const COMMAND_NAME = "pi";
const TITLE_PREFIX = `${String.fromCharCode(0x3c0)} - `;
const EXTENSION_FILE_NAME = "glimmervoid.js";
const RELAY_LAUNCH = hookLaunch("hook-relay");
const HOOK_TOOL_RELAY_LAUNCH = hookLaunch("hook-tool-relay");
const EXTENSION_FOLDER_MODE = 0o700;
const EXTENSION_FILE_MODE = 0o600;
const EXTENSION_REFUSAL = "the hook relay path cannot be written into a pi extension";
const CLEAN_HOME_REFUSAL = "pi always reads the operator's own settings, so it cannot run in a clean home";
const SANDBOX_REFUSAL = "the session sandbox hides the file pi keeps its login in, so pi runs only on a machine with the session sandbox off";

const OLDEST_WORKING_VERSION = "1.2.0";
const VERSION_TIMEOUT_MS = 3000;
const VERSION_RE = /\d+\.\d+\.\d+/;

const envProfile: AgentEnvProfile = {
  scrub: [],
  set: { PI_SKIP_VERSION_CHECK: "1" },
};

const SIGNAL_BY_EVENT: Readonly<Record<string, string>> = Object.freeze({
  sessionstart: "session-start",
  userpromptsubmit: "resume",
  turnstart: "working",
  stop: "ready",
  interrupt: "ready",
  permissionrequest: "awaiting-input",
  permissionresult: "working",
  elicitation: "awaiting-input",
  elicitationresult: "working",
  precompact: "compaction-start",
  postcompact: "compaction-end",
});

const PROMPT_KIND_BY_EVENT: Readonly<Record<string, string>> = Object.freeze({
  permissionrequest: "permission",
  elicitation: "elicitation",
});

function normalizedEventOf(event: string): string {
  return String(event || "").toLowerCase();
}

function mapHookToSignal(event: string): string | null {
  return SIGNAL_BY_EVENT[normalizedEventOf(event)] ?? null;
}

function mapHookPromptKind(event: string): string | null {
  return PROMPT_KIND_BY_EVENT[normalizedEventOf(event)] ?? null;
}

function mapHookConfidence(): string | null {
  return null;
}

function sessionIdOf(payload: HookPayload): unknown {
  return payload?.session_id;
}

function classifyTitle(): string {
  return "unknown";
}

const titleProfile: AgentTitleProfile = {
  classifyTitle,
  taskTitle: { readsTranscriptTitle: false, genericTitles: [ID], agentSuffix: null, agentPrefix: TITLE_PREFIX, projectSeparator: " - " },
};

function extensionFolderPath(env: Record<string, string | undefined> = process.env, homedir: string = os.homedir()): string {
  return path.join(glimmervoidHomeDir(homedir, env), "agent-homes", ID);
}

function extensionFilePath(env: Record<string, string | undefined> = process.env): string {
  return path.join(extensionFolderPath(env), EXTENSION_FILE_NAME);
}

function installedVersion(): string | null {
  const versionCommand = buildSpawnCommand({ platform: process.platform, resolved: resolveCommand(), agentArgs: ["--version"] });
  try {
    return VERSION_RE.exec(execFileSync(versionCommand.file, versionCommand.args, { encoding: "utf8", timeout: VERSION_TIMEOUT_MS, windowsHide: true }))?.[0] ?? null;
  } catch {
    return null;
  }
}

function tooOldReason(version: string | null): string | null {
  if (version === null || compareSemver(version, OLDEST_WORKING_VERSION) >= 0) return null;
  return `pi ${version} is too old: Glimmervoid needs pi ${OLDEST_WORKING_VERSION} or newer. Update it with npm install -g @earendil-works/pi-coding-agent@latest`;
}

let isInstalledVersionNewEnough = false;

function installProblem(): string | null {
  if (isInstalledVersionNewEnough) return null;
  const version = installedVersion();
  const problem = tooOldReason(version);
  isInstalledVersionNewEnough = version !== null && problem === null;
  return problem;
}

function writeExtension(extensionFolder: string, extensionSource: string): string | null {
  try {
    fs.mkdirSync(extensionFolder, { recursive: true, mode: EXTENSION_FOLDER_MODE });
    writeTextAtomicSync(path.join(extensionFolder, EXTENSION_FILE_NAME), extensionSource, { mode: EXTENSION_FILE_MODE });
    return null;
  } catch (error) {
    return `${extensionFolder} could not be written: ${errorMessage(error)}`;
  }
}

function prepareHome(env: Record<string, string | undefined>, { listenerPort, isCleanHome, isSandboxed = false, packSkillDirs = [], packServers = [] }: GeneratedHomeLaunch): { home: string; homeEnvValue: string } | { refusal: string } {
  if (isCleanHome) return { refusal: CLEAN_HOME_REFUSAL };
  if (isSandboxed) return { refusal: SANDBOX_REFUSAL };
  const problem = installProblem();
  if (problem !== null) return { refusal: problem };
  const extensionSource = renderPiExtension(RELAY_LAUNCH, HOOK_TOOL_RELAY_LAUNCH);
  if (extensionSource === null) return { refusal: EXTENSION_REFUSAL };
  const extensionFolder = extensionFolderPath(env);
  const writeFailure = writeExtension(extensionFolder, extensionSource);
  if (writeFailure) return { refusal: writeFailure };
  return { home: extensionFolder, homeEnvValue: piLaunchConfigContent({ mcpUrl: `http://127.0.0.1:${listenerPort}/mcp`, skillPaths: packSkillDirs, packServers }) };
}

function releaseHome(): void {}

const { resolveCommand, buildSpawnCommand, buildEnv } = pathCommandLaunch(COMMAND_NAME, envProfile);

function buildArgs({
  dangerouslySkipPermissions = false,
  resumeSessionId = null,
  extraArgs = [],
  initialPrompt = null,
}: AgentArgsOptions = {}): string[] {
  const args = ["-e", extensionFilePath()];
  if (dangerouslySkipPermissions) args.push(`--${PI_SKIP_PERMISSIONS_FLAG}`);
  if (resumeSessionId) args.push("--session-id", resumeSessionId);
  if (extraArgs.length > 0) args.push(...extraArgs);
  if (initialPrompt) args.push("--", initialPrompt.startsWith("@") ? ` ${initialPrompt}` : initialPrompt);
  return args;
}

const hooks: AgentHookProfile = {
  questionToolName: ASK_USER_QUESTION_TOOL_NAME,
  mapSignal: mapHookToSignal,
  mapConfidence: mapHookConfidence,
  mapPromptKind: mapHookPromptKind,
  injection: {
    kind: "generated-home",
    homeEnvName: PI_LAUNCH_ENV_NAME,
    prepareHome,
    releaseHome,
    projectConfigCandidates: [],
    userConfigFolders: () => [],
    mayTurnHooksOff: () => false,
  },
};

const pi = {
  id: ID,
  inputReady: "startup-hook",
  promptContextReply: "additional-context",
  label: "pi",
  usageVendor: ID,
  commandName: COMMAND_NAME,
  envProfile,
  titleProfile,
  hooks,
  resolveCommand,
  buildSpawnCommand,
  buildEnv,
  buildArgs,
  installProblem,
  sessionIdOf,
  mapHookToSignal,
  capabilities: {
    hooks: true,
    awaitingInput: true,
    backgroundAgents: false,
    resume: true,
    planLimits: false,
    saneYolo: false,
    compactQuiet: true,
    headless: false,
    subagentTurnStops: false,
  },
} satisfies AgentAdapterShape;

function piAgentFolder(agentEnv: Record<string, string | undefined>): string {
  const configured = agentEnv.PI_CODING_AGENT_DIR?.trim() ?? "";
  const expanded = configured ? expandTilde(configured, agentEnv, os.homedir()) : null;
  return expanded ? path.resolve(expanded) : path.join(agentEnv.HOME?.trim() || os.homedir(), ".pi", "agent");
}

export { piAgentFolder, tooOldReason };
export default pi;
