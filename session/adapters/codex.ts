import { HOOK_TOOLS, mergeCodexPreToolUse } from '../core/hook-tools.ts';
import type { ResolvedHookTool } from '../core/hook-tools.ts';
import type { InstalledHooks, UserHook } from '../core/user-hooks-core.ts';

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "../../server/child-process-safe.ts";
import { hookLaunch } from "../../server/runtime-paths.ts";
import { QUESTION_TOOL_HOLD_TIMEOUT_MS } from "../../shared/question-tool-hold.ts";
import { CONVERSATION_PERMISSION_HOOK_EVENT, REQUEST_USER_INPUT_ASYNC_TOOL_NAME, REQUEST_USER_INPUT_TOOL_NAME } from "../../shared/contracts/session.ts";
import { classifyAgentTitle, isBrailleChar } from "../core/title-classifier-core.ts";
import { LONE_ESCAPE } from "../core/waiting-input-core.ts";
import type { AgentEnvProfile } from "../core/spawn-env.ts";
import { buildHookCommand } from "../core/hook-command-core.ts";
import { codexHomes, codexSessionIdFromPath } from "../../server/usage/core/usage-scan-core.ts";
import { openContainedFile } from "../../server/contained-file.ts";
import { isRelevantRolloutLine, isTurnStartLine, proposedPlanOfTurn } from "../core/codex-plan-rollout-core.ts";
import { PROPOSED_PLAN_TEXT_FIELD } from "../../shared/contracts/plan-gate.ts";
import { codexHookPlanFor, LEGACY_HOOK_EVENTS, parseCodexVersion } from "../core/codex-version-core.ts";
import { CODEX_HOME_PROFILE, renderCodexHookTables, renderCodexHooksBlock } from "../core/agent-home-core.ts";
import type { CodexHomeHook, ProjectHookTrust } from "../core/agent-home-core.ts";
import { CODEX_SANE_YOLO_FLAVOR } from "../core/sane-yolo.ts";
import { generatedAgentHomePath, holdPreparedAgentHome, realAgentHome, releaseAgentHome, sessionAgentHomePath } from "../agent-home.ts";
import type { SessionAgentHomeChoice } from "../agent-home.ts";
import { readCodexHookHashes } from "../codex-hook-trust.ts";
import type { UserHookTrust } from "../codex-hook-trust.ts";
import type { CodexAppServerCommand } from "../../server/codex-app-server-request.ts";
import { canonicalizePath } from "../../shared/canonical-paths.ts";
import { errorMessage } from "../../shared/text.ts";
import { isPathInside } from "../../shared/paths.ts";
import { glimmervoidHomeDir } from "../../server/core/config-path-core.ts";
import type { CodexHookPlan, CodexUnreadNoticeHook, MatchedRelayHook } from "../core/codex-version-core.ts";
import type {
  AgentAdapterShape,
  AgentArgsOptions,
  AgentHookProfile,
  AgentTitleProfile,
} from "./index.ts";
import { pathCommandLaunch } from "./path-command-launch.ts";
import type { HookPayload } from "../../shared/contracts/index.ts";

const ID = "codex";
const COMMAND_NAME = "codex";

const RELAY_LAUNCH = hookLaunch("hook-relay");
const PLAN_PROPOSED_FIELD = "glimmervoid_plan_proposed";
const ROLLOUT_CHUNK_BYTES = 1024 * 1024;
const ROLLOUT_SCAN_LIMIT_BYTES = 64 * ROLLOUT_CHUNK_BYTES;
const HOOK_TOOL_RELAY_LAUNCH = hookLaunch("hook-tool-relay");
const QUESTION_HOLD_HOOK_TIMEOUT_SECONDS = Math.ceil(QUESTION_TOOL_HOLD_TIMEOUT_MS / 1000) + 10;
const QUESTION_HOLD_MATCHER = `^${REQUEST_USER_INPUT_TOOL_NAME}$`;

const HOOK_EVENTS = LEGACY_HOOK_EVENTS;

const FOCUS_QUESTION_KEY = "\x1b[1;2D";
const SKIP_QUESTION_KEY = "\x1d";

const envProfile: AgentEnvProfile = { scrub: [], set: {} };

const ACTION_REQUIRED_RE = /^\[\s*[.!]\s*\]\s*Action Required\b/;

function classifyActionRequired(title: string, cwdBasename: string): string | null {
  if (!ACTION_REQUIRED_RE.test(title)) return null;
  return title.trimEnd().endsWith(cwdBasename) ? "awaiting-input" : "unknown";
}

function classifyTitle(title: string, { cwdBasename = null }: { cwdBasename?: string | null } = {}): string {
  return classifyAgentTitle(title, { cwdBasename }, {
    isSpinnerChar: isBrailleChar,
    classifyAgainstCwdBasename: classifyActionRequired,
  });
}

const PROJECT_TITLE_MAX_GRAPHEMES = 24;
const PROJECT_TITLE_TRUNCATION_MARKER = "...";
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function codexProjectTitle(projectName: string): string {
  const graphemes = Array.from(graphemeSegmenter.segment(projectName), (part) => part.segment);
  if (graphemes.length <= PROJECT_TITLE_MAX_GRAPHEMES) return projectName;
  return graphemes.slice(0, PROJECT_TITLE_MAX_GRAPHEMES - PROJECT_TITLE_TRUNCATION_MARKER.length).join("") + PROJECT_TITLE_TRUNCATION_MARKER;
}

const titleProfile: AgentTitleProfile = {
  classifyTitle,
  quietUntilFirstPrompt: true,
  projectTitleOf: codexProjectTitle,
  taskTitle: { readsTranscriptTitle: false, genericTitles: [ID], agentSuffix: ` - ${ID}` },
};

function isRequestUserInput(event: string, payload?: HookPayload): boolean {
  return event === "pretooluse" && (payload?.tool_name === REQUEST_USER_INPUT_TOOL_NAME || payload?.tool_name === REQUEST_USER_INPUT_ASYNC_TOOL_NAME);
}

function hasQuestionHook(matchedRelayHooks: readonly MatchedRelayHook[]): boolean {
  return matchedRelayHooks.some(({ event, matcher }) => event === "PreToolUse" && matcher === REQUEST_USER_INPUT_TOOL_NAME);
}

function isProposedPlanStop(event: string, payload?: HookPayload): boolean {
  return event === "stop" && payload?.[PLAN_PROPOSED_FIELD] === true;
}

async function readTurnRolloutLines(handle: fs.promises.FileHandle, fileSize: number, turnId: string): Promise<string[] | null> {
  const scanFloor = Math.max(0, fileSize - ROLLOUT_SCAN_LIMIT_BYTES);
  const relevantLines: string[] = [];
  let chunkEnd = fileSize;
  let carriedBytes = Buffer.alloc(0);
  while (chunkEnd > scanFloor) {
    const chunkStart = Math.max(scanFloor, chunkEnd - ROLLOUT_CHUNK_BYTES);
    const chunk = Buffer.alloc(chunkEnd - chunkStart);
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, chunkStart);
    const window = Buffer.concat([chunk.subarray(0, bytesRead), carriedBytes]);
    const firstNewline = chunkStart === 0 ? -1 : window.indexOf(0x0a);
    carriedBytes = window.subarray(0, firstNewline + 1);
    const chunkLines = window.subarray(firstNewline + 1).toString("utf8").split("\n").filter(isRelevantRolloutLine);
    relevantLines.unshift(...chunkLines);
    if (chunkLines.some((line) => isTurnStartLine(line, turnId))) return relevantLines;
    chunkEnd = chunkStart;
  }
  if (scanFloor > 0) console.warn(`codex rollout scan stopped at ${ROLLOUT_SCAN_LIMIT_BYTES} bytes without the start of turn ${turnId}`);
  return relevantLines;
}

function codexRolloutRoots(agentEnv: Record<string, string | undefined>): string[] {
  const rolloutHomes = [
    ...codexHomes(agentEnv, null),
    generatedAgentHomePath(CODEX_HOME_PROFILE, agentEnv),
    generatedAgentHomePath(CODEX_HOME_PROFILE, agentEnv, undefined, true),
    sessionAgentHomePath(CODEX_HOME_PROFILE, agentEnv, { isSandboxed: true }),
    sessionAgentHomePath(CODEX_HOME_PROFILE, agentEnv, { isClean: true, isSandboxed: true }),
  ];
  return rolloutHomes.map((codexHome) => path.join(codexHome, "sessions"));
}

async function readTurnRolloutLinesFromCodexHome(transcriptPath: string, turnId: string, agentEnv: Record<string, string | undefined>): Promise<string[] | null> {
  for (const rolloutRoot of codexRolloutRoots(agentEnv)) {
    const opened = await openContainedFile(path.resolve(transcriptPath), rolloutRoot);
    if (!opened.ok) continue;
    const { handle, stat } = opened.file;
    try {
      return await readTurnRolloutLines(handle, stat.size, turnId);
    } finally {
      await handle.close();
    }
  }
  return null;
}

async function enrichHookPayload(event: string, payload: HookPayload, agentEnv: Record<string, string | undefined>): Promise<HookPayload> {
  if (String(event || "").toLowerCase() !== "stop") return payload;
  const { transcript_path: transcriptPath, session_id: sessionId, turn_id: turnId } = payload;
  if (typeof transcriptPath !== "string" || typeof sessionId !== "string" || typeof turnId !== "string") return payload;
  if (codexSessionIdFromPath(transcriptPath) !== sessionId) return payload;
  const rolloutLines = await readTurnRolloutLinesFromCodexHome(transcriptPath, turnId, agentEnv);
  const planText = rolloutLines ? proposedPlanOfTurn(rolloutLines, turnId) : null;
  if (planText === null) return payload;
  return { ...payload, [PLAN_PROPOSED_FIELD]: true, [PROPOSED_PLAN_TEXT_FIELD]: planText };
}

function mapHookToSignal(event: string, payload?: HookPayload): string | null {
  const e = String(event || "").toLowerCase();
  switch (e) {
    case "sessionstart":
      return "session-start";
    case "sessionend":
      return "session-end";
    case "userpromptsubmit":
      return "resume";
    case "stop":
      return isProposedPlanStop(e, payload) ? "awaiting-input" : "ready";
    case "permissionrequest":
      return "awaiting-input";
    case "precompact":
      return "compaction-start";
    case "postcompact":
      return "compaction-end";
    case "subagentstart":
      return "subagent-start";
    case "subagentstop":
      return "subagent-stop";
    case "pretooluse":
      return isRequestUserInput(e, payload) ? "awaiting-input" : null;
    case "posttooluse":
      return payload?.tool_name === REQUEST_USER_INPUT_TOOL_NAME ? "working" : null;
    default:
      return null;
  }
}

function mapHookConfidence(): string | null {
  return null;
}

function mapHookPromptKind(event: string, payload?: HookPayload): string | null {
  const e = String(event || "").toLowerCase();
  if (e === "permissionrequest") return "permission";
  if (isRequestUserInput(e, payload)) return "elicitation";
  if (isProposedPlanStop(e, payload)) return "plan";
  return null;
}

function sessionIdOf(payload: HookPayload): unknown {
  return payload?.session_id;
}

const TRUST_BYPASS_FLAG = "--dangerously-bypass-hook-trust";

const PROJECT_CONFIG_CANDIDATES = Object.freeze([
  Object.freeze({ relPath: ".codex/config.toml", presenceIsHit: false }),
  Object.freeze({ relPath: ".codex/hooks.json", presenceIsHit: true }),
]);

const HOOKS_DECLARATION_RE = /^[^\S\r\n]*(?:\[{1,2}[^\S\r\n]*["']?hooks\b|hooks[.\w"'-]*[^\S\r\n]*=|extends[^\S\r\n]*=)/m;

function mayContributeHooks(configText: unknown): boolean {
  if (typeof configText !== "string") return false;
  return HOOKS_DECLARATION_RE.test(configText);
}

const KEYMAP_DECLARATION_RE = /^[^#\r\n]*\bkeymap\b/m;

function mayRebindPromptKeys(configText: string): boolean {
  return KEYMAP_DECLARATION_RE.test(configText);
}

function userConfigFolders(env: Record<string, string | undefined>): string[] {
  return codexHomes(env, null);
}

const TOML_LITERAL_STRING_FORBIDDEN = /[\x00-\x08\x0a-\x1f\x27\x7f]/;

function unreadGatedPostToolUseCommand(relayLaunch: readonly string[]): string | null {
  return buildHookCommand(relayLaunch, "PostToolUse", ["unread"]);
}

function buildHookArgs({
  relayLaunch = RELAY_LAUNCH,
  events = HOOK_EVENTS,
  matchedRelayHooks = [],
  bypassHookTrust = false,
  gatesMcpToolCalls = false,
  unreadNoticeHook = "none",
  hookTools = [],
  userHooks = [],
  observeToolCalls = false,
  hasHomeHooks = false,
}: {
  relayLaunch?: readonly string[];
  events?: string[];
  matchedRelayHooks?: readonly MatchedRelayHook[];
  bypassHookTrust?: boolean;
  gatesMcpToolCalls?: boolean;
  unreadNoticeHook?: CodexUnreadNoticeHook;
  hookTools?: ResolvedHookTool[];
  userHooks?: readonly UserHook[];
  observeToolCalls?: boolean;
  hasHomeHooks?: boolean;
} = {}): string[] | null {
  const args = bypassHookTrust ? [TRUST_BYPASS_FLAG] : [];
  const preToolUseGroups: string[] = [];
  const groupsByEvent = new Map<string, string[]>();
  const argvEvents = hasHomeHooks ? [] : events;
  const argvMatchedHooks = hasHomeHooks ? [] : matchedRelayHooks;
  const argvHookTools = hasHomeHooks ? hookTools.filter((tool) => tool.id !== "saneYolo") : hookTools;
  const relayedEvents = observeToolCalls && !argvEvents.includes("PreToolUse") ? [...argvEvents, "PreToolUse"] : argvEvents;
  const relayedMatchedHooks = observeToolCalls ? argvMatchedHooks.filter(({ event }) => event !== "PreToolUse") : argvMatchedHooks;
  for (const event of relayedEvents) {
    const command = buildHookCommand(relayLaunch, event);
    if (!command) return null;
    if (event === "PreToolUse") {
      preToolUseGroups.push(`{hooks=[{type='command',command='${command}'}]}`);
      continue;
    }
    groupsByEvent.set(event, [`{hooks=[{type='command',command='${command}'}]}`]);
  }
  for (const { event, matcher, isAsync } of relayedMatchedHooks) {
    const command = buildHookCommand(relayLaunch, event, isAsync ? ["async"] : []);
    if (!command) return null;
    const asyncField = isAsync ? ",async=true" : "";
    const group = `{matcher='${matcher}',hooks=[{type='command',command='${command}'${asyncField}}]}`;
    if (event === "PreToolUse") {
      preToolUseGroups.push(group);
      continue;
    }
    groupsByEvent.set(event, [...(groupsByEvent.get(event) ?? []), group]);
  }
  if (!hasHomeHooks && unreadNoticeHook === "gated-post-tool-use") {
    const unreadCommand = unreadGatedPostToolUseCommand(relayLaunch);
    if (!unreadCommand) return null;
    groupsByEvent.set("PostToolUse", [...(groupsByEvent.get("PostToolUse") ?? []), `{hooks=[{type='command',command='${unreadCommand}'}]}`]);
  }
  const groups = argvHookTools.flatMap((tool) => {
    const group = HOOK_TOOLS[tool.id].codexGroup(tool);
    return group ? [group] : [];
  });
  preToolUseGroups.push(...groups);
  for (const hook of userHooks) {
    if (!hook.enabled || hook.type !== 'command' || !hook.command) continue;
    if (TOML_LITERAL_STRING_FORBIDDEN.test(hook.command) || (hook.matcher !== undefined && TOML_LITERAL_STRING_FORBIDDEN.test(hook.matcher))) {
      console.warn(`[codex] hook ${hook.id} skipped: command or matcher cannot be expressed as a TOML literal string`);
      continue;
    }
    const matcherField = hook.matcher === undefined ? '' : `matcher='${hook.matcher}',`;
    const group = `{${matcherField}hooks=[{type='command',command='${hook.command}'}]}`;
    if (hook.event === 'PreToolUse') {
      preToolUseGroups.push(group);
      continue;
    }
    const eventGroups = groupsByEvent.get(hook.event) ?? [];
    eventGroups.push(group);
    groupsByEvent.set(hook.event, eventGroups);
  }
  for (const [event, eventGroups] of groupsByEvent) {
    args.push('-c', `hooks.${event}=[${eventGroups.join(',')}]`);
  }
  args.push(...mergeCodexPreToolUse(preToolUseGroups));
  if (bypassHookTrust && gatesMcpToolCalls) args.push(...argvHookTools.flatMap((tool) => HOOK_TOOLS[tool.id].codexTrustedArgs(tool)));
  return args;
}

const HOOKS_BLOCK_REFUSAL = "the hook relay path cannot be written into a codex hooks block";
let installedHookPlan: CodexHookPlan | null = null;
let installedVersion: string | null = null;

function probeInstalledCodexVersion(): string | null {
  const versionCommand = buildSpawnCommand({ platform: process.platform, resolved: resolveCommand(), agentArgs: ["--version"] });
  try {
    return parseCodexVersion(execFileSync(versionCommand.file, versionCommand.args, { encoding: "utf8", timeout: 3000, windowsHide: true }));
  } catch {
    return null;
  }
}

function installedCodexVersion(): string | null {
  installedVersion ??= probeInstalledCodexVersion();
  return installedVersion;
}

function hookPlanForInstalledCodex(): CodexHookPlan {
  if (installedHookPlan) return installedHookPlan;
  const version = installedCodexVersion();
  if (version === null) return codexHookPlanFor(null);
  installedHookPlan = codexHookPlanFor(version);
  return installedHookPlan;
}

function buildInstalledHookArgs(options: Parameters<typeof buildHookArgs>[0] = {}): string[] | null {
  return buildHookArgs({ ...hookPlanForInstalledCodex(), ...options });
}

function codexHomeHooks(plan: CodexHookPlan = hookPlanForInstalledCodex()): CodexHomeHook[] | null {
  const hooks: CodexHomeHook[] = [];
  for (const event of plan.events) {
    const command = buildHookCommand(RELAY_LAUNCH, event);
    if (!command) return null;
    hooks.push({ event, matcher: null, command });
  }
  for (const { event, matcher, isAsync } of plan.matchedRelayHooks) {
    const command = buildHookCommand(RELAY_LAUNCH, event, isAsync ? ["async"] : []);
    if (!command) return null;
    hooks.push({ event, matcher, command, isAsync });
  }
  if (plan.unreadNoticeHook === "gated-post-tool-use") {
    const unreadCommand = unreadGatedPostToolUseCommand(RELAY_LAUNCH);
    if (!unreadCommand) return null;
    hooks.push({ event: "PostToolUse", matcher: null, command: unreadCommand });
  }
  if (hasQuestionHook(plan.matchedRelayHooks)) {
    const questionHoldCommand = buildHookCommand(RELAY_LAUNCH, CONVERSATION_PERMISSION_HOOK_EVENT);
    if (!questionHoldCommand) return null;
    hooks.push({ event: "PreToolUse", matcher: QUESTION_HOLD_MATCHER, command: questionHoldCommand, timeoutSeconds: QUESTION_HOLD_HOOK_TIMEOUT_SECONDS });
  }
  const saneYoloCommand = saneYoloHookCommand();
  if (!saneYoloCommand) return null;
  hooks.push({ event: "PreToolUse", matcher: "Bash", command: saneYoloCommand });
  return hooks;
}

function saneYoloHookCommand(): string | null {
  return buildHookCommand(HOOK_TOOL_RELAY_LAUNCH, "saneYolo", [CODEX_SANE_YOLO_FLAVOR]);
}

function installedHookRoute(command: string, saneYoloCommand: string | null): string | null {
  if (command === saneYoloCommand) return "saneYolo";
  if (command === buildHookCommand(RELAY_LAUNCH, CONVERSATION_PERMISSION_HOOK_EVENT)) return CONVERSATION_PERMISSION_HOOK_EVENT;
  return null;
}

function describeInstalledHooks(): InstalledHooks {
  const version = installedCodexVersion();
  if (version === null) return { unavailableReason: "Codex was not found, or codex --version printed no version, so its hook set is unknown.", isBestEffort: false };
  const homeHooks = codexHomeHooks();
  if (!homeHooks) return { unavailableReason: HOOKS_BLOCK_REFUSAL, isBestEffort: false };
  const saneYoloCommand = saneYoloHookCommand();
  const hooks = homeHooks.map((hook) => ({ event: hook.event, matcher: hook.matcher, route: installedHookRoute(hook.command, saneYoloCommand) }));
  return { version, isBestEffort: false, hooks };
}

const trustedHashesByHookTables = new Map<string, readonly string[]>();
const pendingTrustReadingByFolder = new Map<string, Promise<void>>();

function installedAppServerCommand(): CodexAppServerCommand {
  const command = buildSpawnCommand({ platform: process.platform, resolved: resolveCommand(), agentArgs: [] });
  return { file: command.file, argsBeforeAppServer: command.args };
}

type TrustedFolder = { liveSessionCount: number; projectHookTrust: readonly ProjectHookTrust[] };

const trustedFolderByPath = new Map<string, TrustedFolder>();
const projectHookTrustReadByFolder = new Map<string, readonly ProjectHookTrust[]>();
const userHookTrustByRealHome = new Map<string, readonly UserHookTrust[]>();

function canonicalPathForFutureFolder(folderPath: string): string {
  const pendingSegments: string[] = [];
  let cursor = path.resolve(folderPath);
  for (;;) {
    const canonical = canonicalizePath(cursor);
    if (canonical !== cursor) return path.join(canonical, ...pendingSegments);
    const parent = path.dirname(cursor);
    if (parent === cursor) return path.join(cursor, ...pendingSegments);
    pendingSegments.unshift(path.basename(cursor));
    cursor = parent;
  }
}

function disabledRealHomeHookRelativeKeys(operatorText: string, realHome: string): Set<string> {
  const realPrefixes = [...new Set([`${realHome}${path.sep}`, `${canonicalizePath(realHome)}${path.sep}`])];
  const disabled = new Set<string>();
  let currentRelativeKey: string | null = null;
  for (const rawLine of operatorText.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    const headerMatch = /^\s*\[\s*hooks\s*\.\s*state\s*\.\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*\]\s*$/.exec(line);
    if (headerMatch) {
      const key = headerMatch[2] !== undefined ? headerMatch[2] : (headerMatch[1] ?? "").replaceAll(/\\(["\\])/g, "$1");
      const matchedPrefix = realPrefixes.find((prefix) => key.startsWith(prefix));
      currentRelativeKey = matchedPrefix ? key.slice(matchedPrefix.length) : null;
      continue;
    }
    if (/^\s*\[/.test(line)) {
      currentRelativeKey = null;
      continue;
    }
    if (currentRelativeKey !== null && /^\s*enabled\s*=\s*false(?:\s*(?:#.*)?)$/.test(line)) {
      disabled.add(currentRelativeKey);
    }
  }
  return disabled;
}

async function readHomeHookTrust(hooks: readonly CodexHomeHook[], hookTables: string, sessionFolder: string): Promise<void> {
  const realHome = realAgentHome(CODEX_HOME_PROFILE, process.env);
  const realHooksJsonPath = path.join(realHome, "hooks.json");
  const reading = await Promise.resolve()
    .then(() => readCodexHookHashes(installedAppServerCommand(), hooks, sessionFolder, process.env, realHooksJsonPath))
    .catch((error: unknown) => ({ failure: errorMessage(error) }));
  if ("failure" in reading) {
    console.warn(`[codex] Glimmervoid's hooks and the project hooks of ${sessionFolder} stay untrusted in the generated Codex home, so Sane YOLO and project hooks are off for this launch: ${reading.failure}`);
    return;
  }
  trustedHashesByHookTables.set(hookTables, reading.hashes);
  userHookTrustByRealHome.set(canonicalizePath(realHome), reading.userHookTrust);
  projectHookTrustReadByFolder.set(sessionFolder, reading.projectHookTrust);
}

function readTrust(sessionFolder: string): Promise<void> {
  const hooks = codexHomeHooks();
  if (!hooks) return Promise.resolve();
  const pendingReading = pendingTrustReadingByFolder.get(sessionFolder);
  if (pendingReading) return pendingReading;
  const reading = readHomeHookTrust(hooks, renderCodexHookTables(hooks), sessionFolder).finally(() => { pendingTrustReadingByFolder.delete(sessionFolder); });
  pendingTrustReadingByFolder.set(sessionFolder, reading);
  return reading;
}

function holdTrustedFolder(sessionFolder: string): void {
  const heldFolder = trustedFolderByPath.get(sessionFolder);
  const projectHookTrust = projectHookTrustReadByFolder.get(sessionFolder) ?? heldFolder?.projectHookTrust ?? [];
  projectHookTrustReadByFolder.delete(sessionFolder);
  trustedFolderByPath.set(sessionFolder, { liveSessionCount: (heldFolder?.liveSessionCount ?? 0) + 1, projectHookTrust });
}

function releaseTrustedFolder(sessionFolder: string): void {
  const heldFolder = trustedFolderByPath.get(sessionFolder);
  if (!heldFolder) return;
  if (heldFolder.liveSessionCount > 1) {
    trustedFolderByPath.set(sessionFolder, { ...heldFolder, liveSessionCount: heldFolder.liveSessionCount - 1 });
    return;
  }
  trustedFolderByPath.delete(sessionFolder);
}

function prepareHome(env: Record<string, string | undefined>, sessionFolder: string, homeChoice: SessionAgentHomeChoice, packSkillDirs: readonly string[] = []): { home: string; isTrusted: boolean; mayRebindPromptKeys: boolean } | { refusal: string } {
  const hooks = codexHomeHooks();
  if (!hooks) return { refusal: HOOKS_BLOCK_REFUSAL };
  const trustedHashes = trustedHashesByHookTables.get(renderCodexHookTables(hooks)) ?? null;
  const realHome = realAgentHome(CODEX_HOME_PROFILE, env);
  const generatedHome = sessionAgentHomePath(CODEX_HOME_PROFILE, env, homeChoice);
  holdTrustedFolder(sessionFolder);
  const heldFolders = [...trustedFolderByPath.keys()];
  const trustedFolders = [...new Set(heldFolders.flatMap((folder) => [folder, canonicalizePath(folder)]))];
  const canonicalGeneratedHome = canonicalPathForFutureFolder(generatedHome);
  const cachedUserHooks = homeChoice.isClean ? [] : (userHookTrustByRealHome.get(canonicalizePath(realHome)) ?? []);
  const folderProjectHookTrust = [sessionFolder, ...heldFolders.filter((folder) => folder !== sessionFolder)].flatMap((folder) => trustedFolderByPath.get(folder)?.projectHookTrust ?? []);
  let operatorConfigText = "";
  const prepared = holdPreparedAgentHome(CODEX_HOME_PROFILE, env, (operatorText) => {
    operatorConfigText = operatorText;
    const disabledKeys = disabledRealHomeHookRelativeKeys(operatorText, realHome);
    const userHookTrust: ProjectHookTrust[] = cachedUserHooks
      .filter(({ relativeKey }) => !disabledKeys.has(relativeKey))
      .map(({ relativeKey, currentHash }) => ({ key: `${canonicalGeneratedHome}${path.sep}${relativeKey}`, currentHash }));
    return renderCodexHooksBlock({ hooks, trustedHashes, projectHookTrust: [...userHookTrust, ...folderProjectHookTrust], operatorText, realHome, generatedHome: canonicalGeneratedHome, trustedFolders });
  }, { isClean: homeChoice.isClean, accountFolder: homeChoice.accountFolder ?? null, packSkillDirs, isSandboxed: homeChoice.isSandboxed });
  if ("refusal" in prepared) {
    releaseTrustedFolder(sessionFolder);
    return prepared;
  }
  return { home: prepared.home, isTrusted: trustedHashes !== null, mayRebindPromptKeys: mayRebindPromptKeys(operatorConfigText) };
}

function releaseHome(home: string, sessionFolder: string): void {
  releaseTrustedFolder(sessionFolder);
  releaseAgentHome(home);
}

const hooks: AgentHookProfile = {
  questionToolName: REQUEST_USER_INPUT_TOOL_NAME,
  terminalPromptKeys: {
    permissionSubjectByToolName: { Bash: "command", apply_patch: "command" },
    approve: ["y"],
    deny: [LONE_ESCAPE],
    questionToolName: REQUEST_USER_INPUT_ASYNC_TOOL_NAME,
    doesAgentWorkWhileAsking: true,
    openOptions: [FOCUS_QUESTION_KEY],
    close: [FOCUS_QUESTION_KEY, SKIP_QUESTION_KEY],
  },
  mapSignal: mapHookToSignal,
  mapConfidence: mapHookConfidence,
  mapPromptKind: mapHookPromptKind,
  enrichPayload: enrichHookPayload,
  describeInstalledHooks,
  injection: {
    kind: "argv-config",
    relayLaunch: RELAY_LAUNCH,
    events: HOOK_EVENTS,
    buildHookArgs: buildInstalledHookArgs,
    projectConfigCandidates: PROJECT_CONFIG_CANDIDATES,
    userConfigFolders,
    mayContributeHooks,
    mayRebindPromptKeys,
    home: {
      homeEnvName: CODEX_HOME_PROFILE.homeEnvName,
      readTrust,
      prepareHome,
      releaseHome,
    },
  },
};

const { resolveCommand, buildSpawnCommand, buildEnv } = pathCommandLaunch(COMMAND_NAME, envProfile);

const UPDATE_CHECK_ARGS = ["-c", "check_for_update_on_startup=false"];

const SKIP_PERMISSIONS_ARGS = ["-a", "never", "-s", "danger-full-access"];

function osSandboxArgs({ dangerouslySkipPermissions }: { dangerouslySkipPermissions: boolean }): string[] {
  return dangerouslySkipPermissions ? ["--no-daemon"] : ["--no-daemon", "-s", "danger-full-access"];
}

const INHERIT_WHOLE_ENVIRONMENT_ARGS = ["-c", 'shell_environment_policy.inherit="all"'];
const MAX_CODEX_CONFIG_BYTES = 262144;
const MAX_TOML_NESTING_DEPTH = 32;
const CMD_UNSAFE_CLI_RE = /[&|<>^%!"'\r\n\x00-\x1f\x7f]/;
const POSIX_UNSAFE_CLI_RE = /[\r\n\0]/;
const BARE_TOML_KEY_CHAR_RE = /[A-Za-z0-9_-]/;
const DYNAMIC_PROTECTED_ENV_KEY_RE = /^(?:GLIMMERVOID_|GIT_CONFIG_)/i;
const GIT_CONFIG_KEY_ENV_RE = /^GIT_CONFIG_KEY_\d+$/;
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const REQUIRED_INCLUDE_PATTERNS = ["PATH", "GLIMMERVOID_*", "GIT_CONFIG_*"];
const BASE_REQUIRED_ENV_PROBES = [
  "PATH",
  "GLIMMERVOID_AGENT_URL",
  "GLIMMERVOID_SIGN_URL",
  "GLIMMERVOID_HOOK_URL",
  "GLIMMERVOID_MCP_TOKEN",
  "GLIMMERVOID_GIT_CREDENTIAL_URL",
  "GLIMMERVOID_PACK_HOOK_FILES",
  "GLIMMERVOID_SANE_YOLO_PATH",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_KEY_0",
  "GIT_CONFIG_VALUE_0",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_NOSYSTEM",
];

interface CodexShellPolicy {
  path?: string;
  pathKey?: string;
  includeOnly?: string[];
  exclude?: string[];
  filters?: Record<string, string>;
  ignoreDefaultExcludes?: boolean;
}

interface ResolvedCodexShellPolicy {
  effective: CodexShellPolicy;
  hasProjectFilterPolicy: boolean;
  hasProjectIgnoreDefaultExcludesFalse: boolean;
}

interface ParsedCodexConfig {
  shellPolicy: CodexShellPolicy;
  projectTrustByFolder: Map<string, string>;
}

interface TomlCursor {
  text: string;
  index: number;
}

interface SmallFileRead {
  text: string;
  truncated: boolean;
}

function createNullRecord(): Record<string, unknown> {
  return Object.create(null) as Record<string, unknown>;
}

function createNullStringMap(): Record<string, string> {
  return Object.create(null) as Record<string, string>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function readSmallRegularFile(filePath: string, allowSymlinks: boolean): SmallFileRead | null {
  try {
    const stat = allowSymlinks ? fs.statSync(filePath) : fs.lstatSync(filePath);
    if (!stat.isFile()) return null;
    const noFollowFlag = !allowSymlinks && typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
    const fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollowFlag);
    try {
      const fdStat = fs.fstatSync(fd);
      if (!fdStat.isFile()) return null;
      const truncated = fdStat.size > MAX_CODEX_CONFIG_BYTES;
      const maxLength = Math.min(fdStat.size, MAX_CODEX_CONFIG_BYTES);
      if (maxLength === 0) return { text: "", truncated };
      const buffer = Buffer.alloc(maxLength);
      let offset = 0;
      while (offset < maxLength) {
        const bytesRead = fs.readSync(fd, buffer, offset, maxLength - offset, offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      return { text: buffer.subarray(0, offset).toString("utf8"), truncated };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function skipInlineWhitespace(cursor: TomlCursor): void {
  while (cursor.index < cursor.text.length) {
    const ch = cursor.text[cursor.index];
    if (ch !== " " && ch !== "\t") return;
    cursor.index += 1;
  }
}

function skipToLineEnd(cursor: TomlCursor): void {
  while (cursor.index < cursor.text.length) {
    const ch = cursor.text[cursor.index];
    cursor.index += 1;
    if (ch === "\n") return;
  }
}

function skipWhitespaceAndComments(cursor: TomlCursor): void {
  while (cursor.index < cursor.text.length) {
    const ch = cursor.text[cursor.index];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      cursor.index += 1;
      continue;
    }
    if (ch === "#") {
      skipToLineEnd(cursor);
      continue;
    }
    return;
  }
}

function consumeLeadingNewline(cursor: TomlCursor): void {
  if (cursor.text.startsWith("\r\n", cursor.index)) {
    cursor.index += 2;
    return;
  }
  if (cursor.text[cursor.index] === "\n") cursor.index += 1;
}

function decodeHexCodePoint(cursor: TomlCursor, digitCount: number): string | null {
  const hex = cursor.text.slice(cursor.index, cursor.index + digitCount);
  if (hex.length !== digitCount || !/^[0-9A-Fa-f]+$/.test(hex)) return null;
  const codePoint = Number.parseInt(hex, 16);
  if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return null;
  cursor.index += digitCount;
  return String.fromCodePoint(codePoint);
}

function decodeBasicEscape(cursor: TomlCursor, isMultiline: boolean): string | null {
  if (cursor.index >= cursor.text.length) return null;
  const ch = cursor.text[cursor.index];
  cursor.index += 1;
  if (ch === '"') return '"';
  if (ch === "\\") return "\\";
  if (ch === "b") return "\b";
  if (ch === "f") return "\f";
  if (ch === "n") return "\n";
  if (ch === "r") return "\r";
  if (ch === "t") return "\t";
  if (ch === "u") return decodeHexCodePoint(cursor, 4);
  if (ch === "U") return decodeHexCodePoint(cursor, 8);
  if (isMultiline && (ch === " " || ch === "\t" || ch === "\r" || ch === "\n")) {
    let sawNewline = ch === "\n";
    while (cursor.index < cursor.text.length) {
      const next = cursor.text[cursor.index];
      if (next === "\n") sawNewline = true;
      if (next !== " " && next !== "\t" && next !== "\r" && next !== "\n") break;
      cursor.index += 1;
    }
    return sawNewline ? "" : null;
  }
  return null;
}

function readBasicString(cursor: TomlCursor, allowMultiline: boolean): string | null {
  if (cursor.text[cursor.index] !== '"') return null;
  const isMultiline = allowMultiline && cursor.text.startsWith('"""', cursor.index);
  cursor.index += isMultiline ? 3 : 1;
  if (isMultiline) consumeLeadingNewline(cursor);
  let output = "";
  while (cursor.index < cursor.text.length) {
    if (isMultiline && cursor.text.startsWith('"""', cursor.index)) {
      cursor.index += 3;
      let extraQuotes = 0;
      while (extraQuotes < 2 && cursor.text[cursor.index] === '"') {
        output += '"';
        cursor.index += 1;
        extraQuotes += 1;
      }
      return output;
    }
    const ch = cursor.text[cursor.index];
    if (!isMultiline && ch === '"') {
      cursor.index += 1;
      return output;
    }
    if (!isMultiline && (ch === "\n" || ch === "\r")) return null;
    if (ch === "\\") {
      cursor.index += 1;
      const decoded = decodeBasicEscape(cursor, isMultiline);
      if (decoded === null) return null;
      output += decoded;
      continue;
    }
    output += ch;
    cursor.index += 1;
  }
  return null;
}

function readLiteralString(cursor: TomlCursor, allowMultiline: boolean): string | null {
  if (cursor.text[cursor.index] !== "'") return null;
  const isMultiline = allowMultiline && cursor.text.startsWith("'''", cursor.index);
  cursor.index += isMultiline ? 3 : 1;
  if (isMultiline) consumeLeadingNewline(cursor);
  const start = cursor.index;
  while (cursor.index < cursor.text.length) {
    if (isMultiline && cursor.text.startsWith("'''", cursor.index)) {
      const value = cursor.text.slice(start, cursor.index);
      cursor.index += 3;
      let suffix = "";
      while (suffix.length < 2 && cursor.text[cursor.index] === "'") {
        suffix += "'";
        cursor.index += 1;
      }
      return `${value}${suffix}`;
    }
    const ch = cursor.text[cursor.index];
    if (!isMultiline && ch === "'") {
      const value = cursor.text.slice(start, cursor.index);
      cursor.index += 1;
      return value;
    }
    if (!isMultiline && (ch === "\n" || ch === "\r")) return null;
    cursor.index += 1;
  }
  return null;
}

function readKeySegment(cursor: TomlCursor): string | null {
  skipInlineWhitespace(cursor);
  if (cursor.index >= cursor.text.length) return null;
  const ch = cursor.text[cursor.index];
  if (ch === '"') return readBasicString(cursor, false);
  if (ch === "'") return readLiteralString(cursor, false);
  const start = cursor.index;
  while (cursor.index < cursor.text.length && BARE_TOML_KEY_CHAR_RE.test(cursor.text[cursor.index])) {
    cursor.index += 1;
  }
  if (cursor.index === start) return null;
  return cursor.text.slice(start, cursor.index);
}

function readDottedKey(cursor: TomlCursor): string[] | null {
  const first = readKeySegment(cursor);
  if (first === null) return null;
  const segments = [first];
  for (;;) {
    skipInlineWhitespace(cursor);
    if (cursor.text[cursor.index] !== ".") return segments;
    cursor.index += 1;
    const next = readKeySegment(cursor);
    if (next === null) return null;
    segments.push(next);
  }
}

function assignNestedKey(target: Record<string, unknown>, segments: readonly string[], value: unknown): void {
  if (segments.some((segment) => FORBIDDEN_OBJECT_KEYS.has(segment))) return;
  let current: Record<string, unknown> = target;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const key = segments[i];
    const existing = Object.hasOwn(current, key) ? current[key] : undefined;
    if (!isPlainRecord(existing)) {
      const child = createNullRecord();
      current[key] = child;
      current = child;
      continue;
    }
    current = existing;
  }
  current[segments[segments.length - 1]] = value;
}

function readTomlArray(cursor: TomlCursor, depth: number): unknown[] | null {
  if (depth > MAX_TOML_NESTING_DEPTH) return null;
  cursor.index += 1;
  const items: unknown[] = [];
  for (;;) {
    skipWhitespaceAndComments(cursor);
    if (cursor.index >= cursor.text.length) return null;
    if (cursor.text[cursor.index] === "]") {
      cursor.index += 1;
      return items;
    }
    const item = readTomlValue(cursor, depth + 1);
    if (item === undefined) return null;
    items.push(item);
    skipWhitespaceAndComments(cursor);
    if (cursor.text[cursor.index] === ",") {
      cursor.index += 1;
      continue;
    }
    if (cursor.text[cursor.index] === "]") {
      cursor.index += 1;
      return items;
    }
    return null;
  }
}

function readInlineTable(cursor: TomlCursor, depth: number): Record<string, unknown> | null {
  if (depth > MAX_TOML_NESTING_DEPTH) return null;
  cursor.index += 1;
  const table = createNullRecord();
  for (;;) {
    skipWhitespaceAndComments(cursor);
    if (cursor.index >= cursor.text.length) return null;
    if (cursor.text[cursor.index] === "}") {
      cursor.index += 1;
      return table;
    }
    const keyPath = readDottedKey(cursor);
    skipInlineWhitespace(cursor);
    if (keyPath === null || cursor.text[cursor.index] !== "=") return null;
    cursor.index += 1;
    skipInlineWhitespace(cursor);
    const value = readTomlValue(cursor, depth + 1);
    if (value === undefined) return null;
    assignNestedKey(table, keyPath, value);
    skipWhitespaceAndComments(cursor);
    if (cursor.text[cursor.index] === ",") {
      cursor.index += 1;
      continue;
    }
    if (cursor.text[cursor.index] === "}") {
      cursor.index += 1;
      return table;
    }
    return null;
  }
}

function readTomlValue(cursor: TomlCursor, depth = 0): unknown {
  if (depth > MAX_TOML_NESTING_DEPTH) return undefined;
  skipInlineWhitespace(cursor);
  if (cursor.index >= cursor.text.length) return undefined;
  const ch = cursor.text[cursor.index];
  if (ch === '"') return readBasicString(cursor, true) ?? undefined;
  if (ch === "'") return readLiteralString(cursor, true) ?? undefined;
  if (ch === "[") return readTomlArray(cursor, depth + 1) ?? undefined;
  if (ch === "{") return readInlineTable(cursor, depth + 1) ?? undefined;
  const start = cursor.index;
  while (cursor.index < cursor.text.length) {
    const tokenChar = cursor.text[cursor.index];
    if (tokenChar === "," || tokenChar === "}" || tokenChar === "]" || tokenChar === "#" || tokenChar === "\r" || tokenChar === "\n") break;
    cursor.index += 1;
  }
  const raw = cursor.text.slice(start, cursor.index).trim();
  if (!raw) return undefined;
  if (raw === "true") return true;
  if (raw === "false") return false;
  return raw;
}

function assignFilterEntry(policy: CodexShellPolicy, pattern: string, action: unknown): void {
  if (typeof action !== "string" || FORBIDDEN_OBJECT_KEYS.has(pattern)) return;
  const normalizedAction = action.toLowerCase();
  if (normalizedAction !== "include" && normalizedAction !== "exclude") return;
  if (!policy.filters) policy.filters = createNullStringMap();
  policy.filters[pattern] = normalizedAction;
}

function applyConfigValue(parsed: ParsedCodexConfig, fullPath: readonly string[], value: unknown, foldCase: boolean): void {
  if (fullPath.length === 0) return;
  if (fullPath[0] === "shell_environment_policy") {
    if (fullPath.length === 1 && isPlainRecord(value)) {
      for (const [key, entry] of Object.entries(value)) {
        applyConfigValue(parsed, ["shell_environment_policy", key], entry, foldCase);
      }
      return;
    }
    if (fullPath.length === 2 && fullPath[1] === "set" && isPlainRecord(value)) {
      for (const [key, entry] of Object.entries(value)) {
        if (typeof entry !== "string") continue;
        if (key === "PATH" || (foldCase && key.toLowerCase() === "path")) {
          parsed.shellPolicy.path = entry;
          parsed.shellPolicy.pathKey = key;
        }
      }
      return;
    }
    if (fullPath.length === 3 && fullPath[1] === "set" && typeof value === "string") {
      const key = fullPath[2];
      if (key === "PATH" || (foldCase && key.toLowerCase() === "path")) {
        parsed.shellPolicy.path = value;
        parsed.shellPolicy.pathKey = key;
      }
      return;
    }
    if (fullPath.length === 2 && fullPath[1] === "include_only" && isStringList(value)) {
      parsed.shellPolicy.includeOnly = value;
      return;
    }
    if (fullPath.length === 2 && fullPath[1] === "exclude" && isStringList(value)) {
      parsed.shellPolicy.exclude = value;
      return;
    }
    if (fullPath.length === 2 && fullPath[1] === "filters" && isPlainRecord(value)) {
      for (const [pattern, action] of Object.entries(value)) assignFilterEntry(parsed.shellPolicy, pattern, action);
      return;
    }
    if (fullPath.length === 3 && fullPath[1] === "filters") {
      assignFilterEntry(parsed.shellPolicy, fullPath[2], value);
      return;
    }
    if (fullPath.length === 2 && fullPath[1] === "ignore_default_excludes" && typeof value === "boolean") {
      parsed.shellPolicy.ignoreDefaultExcludes = value;
      return;
    }
    return;
  }
  if (fullPath[0] !== "projects") return;
  if (fullPath.length === 1 && isPlainRecord(value)) {
    for (const [folder, entry] of Object.entries(value)) {
      applyConfigValue(parsed, ["projects", folder], entry, foldCase);
    }
    return;
  }
  if (fullPath.length === 2 && isPlainRecord(value)) {
    if (Object.hasOwn(value, "trust_level") && typeof value.trust_level === "string") {
      parsed.projectTrustByFolder.set(fullPath[1], value.trust_level);
    }
    return;
  }
  if (fullPath.length === 3 && fullPath[2] === "trust_level" && typeof value === "string") {
    parsed.projectTrustByFolder.set(fullPath[1], value);
  }
}

function parseCodexConfig(configText: string, foldCase: boolean): ParsedCodexConfig {
  const parsed: ParsedCodexConfig = { shellPolicy: {}, projectTrustByFolder: new Map() };
  const cursor: TomlCursor = { text: configText, index: 0 };
  let currentTable: string[] = [];
  while (cursor.index < cursor.text.length) {
    skipWhitespaceAndComments(cursor);
    if (cursor.index >= cursor.text.length) break;
    if (cursor.text[cursor.index] === "[") {
      const isArrayTable = cursor.text[cursor.index + 1] === "[";
      cursor.index += isArrayTable ? 2 : 1;
      const headerKey = readDottedKey(cursor);
      skipInlineWhitespace(cursor);
      const closing = isArrayTable ? "]]" : "]";
      if (headerKey !== null && cursor.text.startsWith(closing, cursor.index)) {
        cursor.index += closing.length;
        currentTable = isArrayTable ? ["__array__", ...headerKey] : headerKey;
      }
      skipToLineEnd(cursor);
      continue;
    }
    const keyPath = readDottedKey(cursor);
    skipInlineWhitespace(cursor);
    if (keyPath === null || cursor.text[cursor.index] !== "=") {
      skipToLineEnd(cursor);
      continue;
    }
    cursor.index += 1;
    const value = readTomlValue(cursor, 0);
    if (value !== undefined) applyConfigValue(parsed, [...currentTable, ...keyPath], value, foldCase);
    skipToLineEnd(cursor);
  }
  return parsed;
}

function hasGitMarker(directory: string): boolean {
  try {
    fs.lstatSync(path.join(directory, ".git"));
    return true;
  } catch {
    return false;
  }
}

function projectConfigDirs(cwd: string): string[] {
  const resolvedCwd = path.resolve(cwd);
  const walked: string[] = [];
  let directory = resolvedCwd;
  for (;;) {
    walked.push(directory);
    if (hasGitMarker(directory)) return walked.reverse();
    const parent = path.dirname(directory);
    if (parent === directory) return [resolvedCwd];
    directory = parent;
  }
}

function comparableFolderKey(folder: string, foldCase: boolean): string {
  const resolved = path.resolve(folder);
  return foldCase ? resolved.toLowerCase() : resolved;
}

function buildTrustLookup(projectTrustByFolder: ReadonlyMap<string, string>, foldCase: boolean): Map<string, string> {
  const lookup = new Map<string, string>();
  for (const [folder, trustLevel] of projectTrustByFolder) {
    lookup.set(comparableFolderKey(folder, foldCase), trustLevel);
    lookup.set(comparableFolderKey(canonicalizePath(folder), foldCase), trustLevel);
  }
  return lookup;
}

function isProjectTrusted(
  projectDirs: readonly string[],
  trustLookup: ReadonlyMap<string, string>,
  foldCase: boolean,
): boolean {
  for (let i = projectDirs.length - 1; i >= 0; i -= 1) {
    const directory = projectDirs[i];
    const trustLevel = trustLookup.get(comparableFolderKey(directory, foldCase))
      ?? trustLookup.get(comparableFolderKey(canonicalizePath(directory), foldCase));
    if (trustLevel !== undefined) return trustLevel === "trusted";
  }
  return false;
}

function isRealSubdirectory(codexDir: string): boolean {
  try {
    return fs.lstatSync(codexDir).isDirectory();
  } catch {
    return false;
  }
}

function mergeProjectShellPolicy(target: CodexShellPolicy, layer: CodexShellPolicy): void {
  if (layer.path !== undefined) {
    target.path = layer.path;
    target.pathKey = layer.pathKey;
  }
  if (layer.ignoreDefaultExcludes !== undefined) target.ignoreDefaultExcludes = layer.ignoreDefaultExcludes;
  if (layer.filters !== undefined) {
    target.filters = Object.assign(createNullStringMap(), target.filters, layer.filters);
    target.includeOnly = undefined;
    target.exclude = undefined;
  }
  if (layer.includeOnly !== undefined) {
    target.includeOnly = layer.includeOnly;
    target.filters = undefined;
  }
  if (layer.exclude !== undefined) {
    target.exclude = layer.exclude;
    target.filters = undefined;
  }
}

function resolveEffectiveShellPolicy(
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
  foldCase: boolean,
): ResolvedCodexShellPolicy {
  try {
    const codexHomeOverride = typeof env.CODEX_HOME === "string" ? env.CODEX_HOME.trim() : "";
    const activeCodexHome = codexHomeOverride ? path.resolve(codexHomeOverride) : path.join(os.homedir(), ".codex");
    const userConfigRead = readSmallRegularFile(path.join(activeCodexHome, "config.toml"), true);
    const userConfig = userConfigRead === null
      ? { shellPolicy: {}, projectTrustByFolder: new Map<string, string>() }
      : parseCodexConfig(userConfigRead.text, foldCase);
    const effective: CodexShellPolicy = { ...userConfig.shellPolicy };
    if (userConfigRead === null || userConfigRead.truncated) {
      return { effective, hasProjectFilterPolicy: false, hasProjectIgnoreDefaultExcludesFalse: false };
    }
    const projectDirs = projectConfigDirs(cwd);
    const trustLookup = buildTrustLookup(userConfig.projectTrustByFolder, foldCase);
    if (!isProjectTrusted(projectDirs, trustLookup, foldCase)) {
      return { effective, hasProjectFilterPolicy: false, hasProjectIgnoreDefaultExcludesFalse: false };
    }

    const excludedUserDirs = new Set<string>();
    for (const folder of userConfigFolders({ ...env })) {
      excludedUserDirs.add(comparableFolderKey(folder, foldCase));
      excludedUserDirs.add(comparableFolderKey(canonicalizePath(folder), foldCase));
    }

    const projectMerged: CodexShellPolicy = {};
    for (const directory of projectDirs) {
      const codexDir = path.join(directory, ".codex");
      if (excludedUserDirs.has(comparableFolderKey(codexDir, foldCase))) continue;
      if (excludedUserDirs.has(comparableFolderKey(canonicalizePath(codexDir), foldCase))) continue;
      if (!isRealSubdirectory(codexDir)) continue;
      const configPath = path.join(codexDir, "config.toml");
      if (!isPathInside(canonicalizePath(directory), canonicalizePath(configPath), { foldCase })) continue;
      const projectConfigRead = readSmallRegularFile(configPath, false);
      if (projectConfigRead === null) continue;
      const projectPolicy = parseCodexConfig(projectConfigRead.text, foldCase).shellPolicy;
      mergeProjectShellPolicy(effective, projectPolicy);
      mergeProjectShellPolicy(projectMerged, projectPolicy);
    }
    const hasProjectFilterPolicy = projectMerged.filters !== undefined
      || projectMerged.includeOnly !== undefined
      || projectMerged.exclude !== undefined;
    return {
      effective,
      hasProjectFilterPolicy,
      hasProjectIgnoreDefaultExcludesFalse: projectMerged.ignoreDefaultExcludes === false,
    };
  } catch {
    return { effective: {}, hasProjectFilterPolicy: false, hasProjectIgnoreDefaultExcludesFalse: false };
  }
}

function containsGlimmervoidExecutable(directory: string, isWindows: boolean): boolean {
  const names = isWindows ? ["glimmervoid.exe", "glimmervoid.cmd", "glimmervoid"] : ["glimmervoid"];
  for (const name of names) {
    try {
      if (fs.statSync(path.join(directory, name)).isFile()) return true;
    } catch {
      continue;
    }
  }
  return false;
}

function collectGlimmervoidPathDirs(
  shellPath: string | null,
  prependPathDirs: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  isWindows: boolean,
  delimiter: string,
): string[] {
  const seen = new Set<string>();
  const collected: string[] = [];
  const addDirectory = (directory: string): void => {
    if (!directory) return;
    const key = comparableFolderKey(directory, isWindows);
    if (seen.has(key)) return;
    seen.add(key);
    collected.push(directory);
  };
  for (const directory of prependPathDirs) addDirectory(directory);
  if (!shellPath) return collected;

  const activeGlimmervoidHome = glimmervoidHomeDir(os.homedir(), env);
  const defaultGlimmervoidHome = glimmervoidHomeDir(os.homedir(), {});
  const shellEntries = shellPath.split(delimiter).filter(Boolean);
  for (const entry of shellEntries) {
    if (isPathInside(activeGlimmervoidHome, entry, { foldCase: isWindows }) || isPathInside(defaultGlimmervoidHome, entry, { foldCase: isWindows })) {
      addDirectory(entry);
    }
  }
  const executableDir = shellEntries.find((entry) => containsGlimmervoidExecutable(entry, isWindows));
  if (executableDir) addDirectory(executableDir);
  return collected;
}

function matchesCodexEnvPattern(pattern: string, name: string): boolean {
  const loweredPattern = pattern.toLowerCase();
  const loweredName = name.toLowerCase();
  let patternIndex = 0;
  let nameIndex = 0;
  let starIndex = -1;
  let matchIndex = 0;
  while (nameIndex < loweredName.length) {
    if (patternIndex < loweredPattern.length && (loweredPattern[patternIndex] === "?" || loweredPattern[patternIndex] === loweredName[nameIndex])) {
      patternIndex += 1;
      nameIndex += 1;
      continue;
    }
    if (patternIndex < loweredPattern.length && loweredPattern[patternIndex] === "*") {
      starIndex = patternIndex;
      matchIndex = nameIndex;
      patternIndex += 1;
      continue;
    }
    if (starIndex !== -1) {
      patternIndex = starIndex + 1;
      matchIndex += 1;
      nameIndex = matchIndex;
      continue;
    }
    return false;
  }
  while (patternIndex < loweredPattern.length && loweredPattern[patternIndex] === "*") {
    patternIndex += 1;
  }
  return patternIndex === loweredPattern.length;
}

function encodeCliString(value: string, isWindows: boolean): string | null {
  if (isWindows) {
    if (CMD_UNSAFE_CLI_RE.test(value)) return null;
    return `'${value}'`;
  }
  if (POSIX_UNSAFE_CLI_RE.test(value)) return null;
  if (!CMD_UNSAFE_CLI_RE.test(value)) return `'${value}'`;
  return JSON.stringify(value);
}

function encodeCliStringArray(values: readonly string[], isWindows: boolean): string {
  const encoded: string[] = [];
  for (const value of values) {
    const literal = encodeCliString(value, isWindows);
    if (literal !== null) encoded.push(literal);
  }
  return `[${encoded.join(",")}]`;
}

function collectRequiredEnvProbes(
  effectiveEnv: Readonly<Record<string, string | undefined>>,
  injectedEnvKeys: readonly string[],
): string[] {
  const probes = new Set<string>(BASE_REQUIRED_ENV_PROBES);
  for (const key of injectedEnvKeys) probes.add(key);
  for (const key of Object.keys(effectiveEnv)) {
    if (DYNAMIC_PROTECTED_ENV_KEY_RE.test(key)) probes.add(key);
  }
  return [...probes];
}

function filterSafePathEntries(rawPath: string, delimiter: string, isWindows: boolean): string[] {
  const entries = rawPath.split(delimiter).filter(Boolean);
  if (!isWindows) return entries.filter((entry) => !POSIX_UNSAFE_CLI_RE.test(entry));
  return entries.filter((entry) => !CMD_UNSAFE_CLI_RE.test(entry));
}

function appendProjectFilterOverrides(
  args: string[],
  effectivePolicy: CodexShellPolicy,
  requiredProbes: readonly string[],
  isWindows: boolean,
): void {
  if (effectivePolicy.filters !== undefined) {
    const includePatterns: string[] = [];
    const excludePatterns: string[] = [];
    for (const [pattern, action] of Object.entries(effectivePolicy.filters)) {
      if (action === "include") includePatterns.push(pattern);
      if (action === "exclude") excludePatterns.push(pattern);
    }
    const missingRequired = includePatterns.length > 0
      ? REQUIRED_INCLUDE_PATTERNS.filter((required) => !includePatterns.some((pattern) => pattern.toUpperCase() === required))
      : [];
    const remainingExcludes = excludePatterns.filter(
      (pattern) => !requiredProbes.some((probe) => matchesCodexEnvPattern(pattern, probe)),
    );
    if (missingRequired.length === 0 && remainingExcludes.length === excludePatterns.length) return;
    if (includePatterns.length > 0) {
      args.push("-c", `shell_environment_policy.include_only=${encodeCliStringArray([...includePatterns, ...missingRequired], isWindows)}`);
    }
    args.push("-c", `shell_environment_policy.exclude=${encodeCliStringArray(remainingExcludes, isWindows)}`);
    return;
  }

  if (effectivePolicy.includeOnly !== undefined && effectivePolicy.includeOnly.length > 0) {
    const missingRequired = REQUIRED_INCLUDE_PATTERNS.filter(
      (required) => !effectivePolicy.includeOnly?.some((pattern) => pattern.toUpperCase() === required),
    );
    if (missingRequired.length > 0) {
      args.push("-c", `shell_environment_policy.include_only=${encodeCliStringArray([...effectivePolicy.includeOnly, ...missingRequired], isWindows)}`);
    }
  }

  if (effectivePolicy.exclude !== undefined) {
    const remainingExcludes = effectivePolicy.exclude.filter(
      (pattern) => !requiredProbes.some((probe) => matchesCodexEnvPattern(pattern, probe)),
    );
    if (remainingExcludes.length < effectivePolicy.exclude.length) {
      args.push("-c", `shell_environment_policy.exclude=${encodeCliStringArray(remainingExcludes, isWindows)}`);
    }
  }
}

function shellEnvironmentArgs({
  cwd,
  shellPath,
  prependPathDirs,
  shellEnv,
  injectedEnvKeys,
  platform,
}: {
  cwd: string | null;
  shellPath: string | null;
  prependPathDirs: readonly string[];
  shellEnv: Readonly<Record<string, string | undefined>> | null;
  injectedEnvKeys: readonly string[];
  platform: NodeJS.Platform;
}): string[] {
  const args = [...INHERIT_WHOLE_ENVIRONMENT_ARGS];
  if (!cwd) return args;
  const effectiveEnv = shellEnv ?? process.env;
  const isWindows = platform === "win32";
  const delimiter = isWindows ? ";" : ":";
  const resolved = resolveEffectiveShellPolicy(cwd, effectiveEnv, isWindows);
  const effectivePolicy = resolved.effective;

  if (effectivePolicy.path !== undefined) {
    const glimmervoidDirs = collectGlimmervoidPathDirs(shellPath, prependPathDirs, effectiveEnv, isWindows, delimiter);
    const safeGlimmervoidDirs = glimmervoidDirs.filter((entry) => encodeCliString(entry, isWindows) !== null);
    if (safeGlimmervoidDirs.length > 0) {
      const safeProjectEntries = filterSafePathEntries(effectivePolicy.path, delimiter, isWindows);
      const mergedPath = [...safeGlimmervoidDirs, ...safeProjectEntries].join(delimiter);
      const encodedPath = encodeCliString(mergedPath, isWindows);
      const pathKey = effectivePolicy.pathKey ?? "PATH";
      if (encodedPath !== null) args.push("-c", `shell_environment_policy.set.${pathKey}=${encodedPath}`);
    }
  }

  if (resolved.hasProjectFilterPolicy) {
    const requiredProbes = collectRequiredEnvProbes(effectiveEnv, injectedEnvKeys);
    appendProjectFilterOverrides(args, effectivePolicy, requiredProbes, isWindows);
  }

  if (resolved.hasProjectIgnoreDefaultExcludesFalse) {
    for (const [key, value] of Object.entries(effectiveEnv)) {
      if (!GIT_CONFIG_KEY_ENV_RE.test(key) || typeof value !== "string" || !value) continue;
      const encodedKeyName = encodeCliString(value, isWindows);
      if (encodedKeyName !== null) args.push("-c", `shell_environment_policy.set.${key}=${encodedKeyName}`);
    }
  }

  return args;
}

function buildArgs({
  dangerouslySkipPermissions = false,
  resumeSessionId = null,
  cwd = null,
  shellPath = null,
  prependPathDirs = [],
  shellEnv = null,
  injectedEnvKeys = [],
  platform = process.platform,
  extraArgs = [],
  initialPrompt = null,
}: AgentArgsOptions = {}): string[] {
  const args = [...UPDATE_CHECK_ARGS, ...shellEnvironmentArgs({ cwd, shellPath, prependPathDirs, shellEnv, injectedEnvKeys, platform })];
  if (resumeSessionId) args.push("resume", resumeSessionId);
  if (resumeSessionId && cwd) args.push("-C", cwd);
  if (dangerouslySkipPermissions) args.push(...SKIP_PERMISSIONS_ARGS);
  if (extraArgs.length > 0) args.push(...extraArgs);
  if (initialPrompt != null) args.push(initialPrompt);
  return args;
}

const codex = {
  credentialEnvNames: ["OPENAI_API_KEY", "CODEX_API_KEY"],
  id: ID,
  label: "Codex CLI",
  usageVendor: "codex",
  commandName: COMMAND_NAME,
  envProfile,
  titleProfile,
  hooks,
  resolveCommand,
  buildSpawnCommand,
  buildEnv,
  buildArgs,
  osSandboxArgs,
  accountHomeProfile: CODEX_HOME_PROFILE,
  buildHookArgs,
  buildHookCommand,
  mayContributeHooks,
  PROJECT_CONFIG_CANDIDATES,
  classifyTitle,
  mapHookToSignal,
  mapHookConfidence,
  mapHookPromptKind,
  sessionIdOf,
  HOOK_EVENTS,
  RELAY_LAUNCH,
  HOOK_TOOL_RELAY_LAUNCH,
  TRUST_BYPASS_FLAG,
  SKIP_PERMISSIONS_ARGS,
  UPDATE_CHECK_ARGS,
  capabilities: {
    hooks: true,
    awaitingInput: true,
    backgroundAgents: true,
    resume: true,
    planLimits: true,
    saneYolo: true,
    compactQuiet: true,
    skipPermissionsFlag: true,
    headless: true,
    toolHookContext: true,
  },
  promptContextReply: "additional-context",
  emptiesInputOnLineKill: true,
} satisfies AgentAdapterShape;

export default codex;
export { codexRolloutRoots };
