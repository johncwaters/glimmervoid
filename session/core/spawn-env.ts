import path from "node:path";
import { AGENT_URL_ENV, GIT_CREDENTIAL_URL_ENV, SIGN_URL_ENV } from "../../shared/contracts/session.ts";
import { HOOK_URL_ENV } from "./hook-relay-core.ts";
import { MCP_CREDENTIAL_ENV, PACK_SECRET_ENV_PREFIX } from "../../server/core/mcp-env-core.ts";
import { SANE_YOLO_PATH_ENV, saneYoloEnv } from "./sane-yolo.ts";
import { PACK_HOOK_FILES_ENV } from "./pack-hook-core.ts";
import { ENV_SECRET_BINDINGS } from "../../server/core/config-secrets-core.ts";
import { ALLOW_SHARED_HOME_ENV, HANDOFF_FROM_PID_ENV } from "../../server/core/home-lock-core.ts";
import { runnerConcurrencyEnv } from "../../server/core/memory-admission-core.ts";
import type { HostResourceProfile } from "../../server/core/memory-admission-core.ts";

const GLIMMERVOID_SECRET_KEYS = [...ENV_SECRET_BINDINGS.map((binding) => binding.environmentVariable), "GLIMMERVOID_CLAUDE_OAUTH_TOKEN"];
const GLIMMERVOID_SCRUB_KEYS = ["GLIMMERVOID_PORT", "GLIMMERVOID_PYROSCOPE_URL", "GLIMMERVOID_CONFIG", "GLIMMERVOID_HEADLESS", "GLIMMERVOID_SUPERVISOR", ALLOW_SHARED_HOME_ENV, HANDOFF_FROM_PID_ENV, "INVOCATION_ID", "SYSTEMD_EXEC_PID", HOOK_URL_ENV, AGENT_URL_ENV, MCP_CREDENTIAL_ENV, SIGN_URL_ENV, GIT_CREDENTIAL_URL_ENV, SANE_YOLO_PATH_ENV, PACK_HOOK_FILES_ENV, ...GLIMMERVOID_SECRET_KEYS];
const SANE_YOLO_GUARD_KEYS = [SANE_YOLO_PATH_ENV, ...Object.keys(saneYoloEnv(""))];
const SAFETY_NET_ENV_PREFIXES = ["CC_SAFETY_NET_", "SAFETY_NET_"];
const PASSWORD_MANAGER_SIGN_IN_KEYS = ["OP_SERVICE_ACCOUNT_TOKEN", "OP_CONNECT_TOKEN"];
const PASSWORD_MANAGER_SIGN_IN_PREFIXES = ["OP_SESSION_"];
const LAUNCHING_TERMINAL_IDENTITY_KEYS = ["TERM_PROGRAM", "TERM_PROGRAM_VERSION"];

const DETACHED_DESKTOP_BUS_ADDRESS = "disabled:";

type SpawnEnv = Record<string, string | undefined>;
type GraphicalSessionState = "active" | "inactive" | "unknown";

interface AgentEnvProfile {
  scrub?: readonly string[];
  set?: Readonly<Record<string, string>>;
}

interface AgentEnvOptions {
  prependPathDirs?: readonly string[];
  resourceProfile?: HostResourceProfile;
}

function normalizePathEntry(entry: string): string {
  return entry.replace(/\\/g, "/").toLowerCase();
}

function isWindowsDriveColon(value: string, index: number, entryStart: number): boolean {
  if (path.delimiter !== ":") return false;
  if (index !== entryStart + 1) return false;
  if (!/[A-Za-z]/.test(value[index - 1] || "")) return false;
  return value[index + 1] === "\\" || value[index + 1] === "/";
}

function splitPathEntries(value: string): string[] {
  const entries: string[] = [];
  let entryStart = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] !== path.delimiter) continue;
    if (isWindowsDriveColon(value, index, entryStart)) continue;
    entries.push(value.slice(entryStart, index));
    entryStart = index + 1;
  }
  entries.push(value.slice(entryStart));
  return entries.filter(Boolean);
}

function prependPathDir(env: SpawnEnv, prependPathDirValue: string | null | undefined): void {
  if (!prependPathDirValue) return;
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") || "PATH";
  const existingPath = env[pathKey] || "";
  const pathEntries = splitPathEntries(existingPath);
  const normalizedPrependDir = normalizePathEntry(prependPathDirValue);
  const alreadyPresent = pathEntries.some((entry) => normalizePathEntry(entry) === normalizedPrependDir);
  if (alreadyPresent) return;
  if (!existingPath) {
    env[pathKey] = prependPathDirValue;
    return;
  }
  env[pathKey] = `${prependPathDirValue}${path.delimiter}${existingPath}`;
}

function isSafetyNetKey(key: string): boolean {
  const upperKey = key.toUpperCase();
  return SAFETY_NET_ENV_PREFIXES.some((prefix) => upperKey.startsWith(prefix));
}

function isPasswordManagerSignInKey(key: string): boolean {
  const upperKey = key.toUpperCase();
  return PASSWORD_MANAGER_SIGN_IN_KEYS.includes(upperKey) || PASSWORD_MANAGER_SIGN_IN_PREFIXES.some((prefix) => upperKey.startsWith(prefix));
}

function isProfilerNodeOption(option: string): boolean {
  const dashedOption = option.replaceAll("_", "-");
  return dashedOption.startsWith("--perf-basic-prof") || dashedOption.startsWith("--perf-prof") || dashedOption === "--interpreted-frames-native-stack";
}

function scrubProfilerNodeOptions(env: SpawnEnv): void {
  if (env.NODE_OPTIONS === undefined) return;
  const keptNodeOptions = env.NODE_OPTIONS.split(/\s+/).filter((option) => option !== "" && !isProfilerNodeOption(option)).join(" ");
  if (keptNodeOptions === "") {
    delete env.NODE_OPTIONS;
    return;
  }
  env.NODE_OPTIONS = keptNodeOptions;
}

function scrubGlimmervoidSecrets(env: SpawnEnv): void {
  for (const key of GLIMMERVOID_SCRUB_KEYS) delete env[key];
  scrubProfilerNodeOptions(env);
  for (const key of Object.keys(env)) {
    if (isPasswordManagerSignInKey(key) || key.startsWith(PACK_SECRET_ENV_PREFIX)) delete env[key];
  }
}

function isSaneYoloGuarded(extraEnv: SpawnEnv | null | undefined): boolean {
  if (!extraEnv) return false;
  return SANE_YOLO_GUARD_KEYS.some((key) => extraEnv[key] !== undefined);
}

function scrubInheritedSafetyNetEnv(env: SpawnEnv): void {
  for (const key of Object.keys(env)) {
    if (isSafetyNetKey(key)) delete env[key];
  }
}

function buildAgentEnv(
  baseEnv: SpawnEnv,
  extraEnv: SpawnEnv | null | undefined,
  profile: AgentEnvProfile,
  { prependPathDirs = [], resourceProfile }: AgentEnvOptions = {},
): SpawnEnv {
  const env: SpawnEnv = { ...baseEnv };
  for (const key of profile.scrub || []) delete env[key];
  scrubGlimmervoidSecrets(env);
  for (const key of LAUNCHING_TERMINAL_IDENTITY_KEYS) delete env[key];
  if (isSaneYoloGuarded(extraEnv)) scrubInheritedSafetyNetEnv(env);
  for (const [key, value] of Object.entries(extraEnv || {})) {
    if (value === undefined) { delete env[key]; continue; }
    env[key] = value;
  }
  Object.assign(env, profile.set || {});
  if (resourceProfile) Object.assign(env, runnerConcurrencyEnv(resourceProfile, env));
  const uniquePathDirs = prependPathDirs.filter((directory, index) =>
    prependPathDirs.findIndex((candidate) => normalizePathEntry(candidate) === normalizePathEntry(directory)) === index);
  for (const directory of uniquePathDirs.reverse()) prependPathDir(env, directory);
  return env;
}

function withoutGlimmervoidSecrets(env: SpawnEnv): SpawnEnv {
  const scrubbed: SpawnEnv = { ...env };
  scrubGlimmervoidSecrets(scrubbed);
  return scrubbed;
}

export { DETACHED_DESKTOP_BUS_ADDRESS, buildAgentEnv, scrubProfilerNodeOptions, withoutGlimmervoidSecrets };
export type { AgentEnvOptions, AgentEnvProfile, GraphicalSessionState, SpawnEnv };
