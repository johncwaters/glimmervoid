import { errorMessage, isMissingFileError } from "../shared/text.ts";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { sessionSettingsHandle, writeSessionSettings, generateToken, unreadNoticeFlagPath } from "../detection/settings-injector.ts";
import type { HookRegistration, HookSignal } from "../detection/hook-source.ts";
import type { ModelSelection } from "../shared/contracts/agent-models.ts";
import { HOOK_URL_ENV, UNREAD_FLAG_ENV } from "./core/hook-relay-core.ts";
import { HOOK_TOOLS } from "./core/hook-tools.ts";
import type { ResolvedHookTool } from "./core/hook-tools.ts";
import { saneYoloHomeDir } from "../server/hook-tools.ts";
import { hookLaunch } from "../server/runtime-paths.ts";
import { packHookUserHooks } from "./core/pack-hook-core.ts";
import type { UserHook } from "./core/user-hooks-core.ts";
import type { DecisionEntry } from "./core/decision-log.ts";
import { holdAgentHome, releaseAgentHome } from "./agent-home.ts";
import { hookProfileOf, reportedSessionIdOf } from "./adapters/index.ts";
import { createConversationOwnership } from "./core/conversation-ownership.ts";
import type { ConversationOwnership } from "./core/conversation-ownership.ts";
import type { HookPayload } from "../shared/contracts/index.ts";
import type { PackMcpServer } from "../shared/contracts/pack.ts";
import type {
  AgentAdapter,
  ArgvConfigInjection,
  GeneratedHomeInjection,
  HomeHooksFileInjection,
  HookedAgentHome,
  ProjectConfigCandidate,
} from "./adapters/index.ts";
import { clock } from '../shared/clock.ts';

interface HookInjectionResult {
  args: readonly string[];
  env: Readonly<Record<string, string>>;
  isSaneYoloActive: boolean;
  refusal?: string;
}

const NO_HOOK_INJECTION: HookInjectionResult = Object.freeze({
  args: Object.freeze<string[]>([]),
  env: Object.freeze<Record<string, string>>({}),
  isSaneYoloActive: false,
});
const MAX_PROJECT_CONFIG_DEPTH = 12;

interface HookRouterPort {
  register(glimmervoidId: string, registration: HookRegistration): void;
  unregister(glimmervoidId: string): void;
}

function overrideHomeFromEnv(agentEnv: Record<string, string | undefined>, envKey: string): string | null {
  const value = agentEnv[envKey];
  return value && value !== process.env[envKey] ? value : null;
}

interface SessionHookOptions {
  id: string;
  name: string;
  agentId: string;
  adapter: AgentAdapter;
  hookRouter: HookRouterPort | null;
  getHookPort: (() => number | null) | null;
  hooksBaseDir: string | undefined;
  settingsPermissions: Record<string, unknown> | null;
  observeToolCalls: boolean;
  enableProjectMcp: boolean;
  hookTools: ResolvedHookTool[];
  planLimits: boolean;
  getUserHooks?: (() => UserHook[]) | null;
  extraUserHooks?: UserHook[];
  isCleanHome?: boolean;
  isOsSandboxed?: boolean;
  packSkillDirs?: () => readonly string[];
  packHookFiles?: () => readonly string[];
  modelSelection?: () => ModelSelection | null;
  requiresHooks: boolean;
  bypassHookTrust: boolean;
  effectiveCwd: () => string;
  folderTrustRoot: () => string;
  packMcpServers: () => readonly PackMcpServer[];
  sharedPackMcpServers: () => readonly PackMcpServer[];
  agentEnv: () => Record<string, string | undefined>;
  accountFolder: () => string | null;
  ingestSignal: (signal: HookSignal) => void;
  observeHook: ((event: string, payload: Record<string, unknown>) => void) | null;
  recordDecision: (entry: DecisionEntry) => void;
}

type SaneYoloState = "inactive" | "pending" | "active";

interface HookHandover {
  token: string | null;
  hasSettings: boolean;
  generatedHome: string | null;
  arePromptKeysRebound: boolean;
  isSaneYoloActive: boolean;
}

interface SessionHookLifecycle {
  handover(): HookHandover;
  takeOver(handover: HookHandover, conversationId: string | null): void;
  leaveInPlace(): void;
  prepare(): Promise<void>;
  inject(): HookInjectionResult;
  cleanup(): void;
  confirmSaneYoloActive(): void;
  setSaneYoloActive(isActive: boolean): void;
  deactivateSaneYolo(): void;
  isSaneYoloActive(): boolean;
  token(): string | null;
  listenerPort(): number | null;
  hasInjection(): boolean;
  hasSettings(): boolean;
  arePromptKeysRebound(): boolean;
  endConversationTurn(): void;
}

function payloadEnricherFor(adapter: AgentAdapter, agentEnv: () => Record<string, string | undefined>, ownership: ConversationOwnership) {
  const hookProfile = hookProfileOf(adapter);
  if (!hookProfile) return null;
  const enrichPayloadInOrder = hookProfile.createPayloadEnricher?.(ownership);
  if (enrichPayloadInOrder) return async (event: string, payload: HookPayload) => enrichPayloadInOrder(event, payload);
  return async (event: string, payload: HookPayload) => {
    const isAdmitted = ownership.admits({ conversationId: reportedSessionIdOf(adapter, payload), event, signal: hookProfile.mapSignal(event, payload), payload });
    if (!isAdmitted) return { ...payload, isForeignConversation: true };
    return hookProfile.enrichPayload ? hookProfile.enrichPayload(event, payload, agentEnv()) : payload;
  };
}

function findProjectAgentConfig(
  startFolder: string,
  candidates: readonly ProjectConfigCandidate[],
  userConfigFolders: readonly string[],
  isMatchingConfig: ((contents: string) => boolean) | undefined,
): string | null {
  const resolvedUserConfigFolders = new Set(userConfigFolders.map((folder) => path.resolve(folder)));
  let directory = startFolder;
  for (let depth = 0; depth < MAX_PROJECT_CONFIG_DEPTH; depth += 1) {
    for (const { relPath, presenceIsHit } of candidates) {
      const candidate = path.join(directory, relPath);
      if (resolvedUserConfigFolders.has(path.resolve(path.dirname(candidate)))) continue;
      if (presenceIsHit) {
        if (fs.existsSync(candidate)) return candidate;
        continue;
      }
      let contents: string | null = null;
      try {
        contents = fs.readFileSync(candidate, "utf8");
      } catch (error) {
        if (!isMissingFileError(error)) return candidate;
        continue;
      }
      if (typeof isMatchingConfig === "function" && isMatchingConfig(contents)) return candidate;
    }
    const parent = path.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
  return null;
}

function createSessionHookLifecycle(options: SessionHookOptions): SessionHookLifecycle {
  let token: string | null = null;
  let conversationOwnership: ConversationOwnership | null = null;
  let settingsHandle: ReturnType<typeof writeSessionSettings> | null = null;
  let hasWarnedSaneYoloHookMissing = false;
  let saneYoloState: SaneYoloState = "inactive";
  let promptKeyOrigin: "default" | "rebound" = "default";
  let heldGeneratedHome: { releaseHome: (home: string) => void; home: string } | null = null;
  let isLeftInPlace = false;

  function register(router: HookRouterPort, sessionToken: string): ConversationOwnership {
    token = sessionToken;
    const ownership = createConversationOwnership();
    conversationOwnership = ownership;
    router.register(options.id, {
      token: sessionToken,
      onSignal: options.ingestSignal,
      onEvent: options.observeHook,
      hooks: hookProfileOf(options.adapter),
      enrichPayload: payloadEnricherFor(options.adapter, options.agentEnv, ownership),
    });
    return ownership;
  }

  function takeOver(handover: HookHandover, conversationId: string | null): void {
    promptKeyOrigin = handover.arePromptKeysRebound ? "rebound" : "default";
    saneYoloState = handover.isSaneYoloActive ? "active" : "inactive";
    if (handover.token === null || !options.hookRouter) return;
    const ownership = register(options.hookRouter, handover.token);
    if (conversationId !== null) ownership.claim(conversationId);
    if (handover.hasSettings) settingsHandle = sessionSettingsHandle(options.id, handover.token, options.hooksBaseDir);
    if (handover.generatedHome === null || hookProfileOf(options.adapter)?.injection?.kind !== "argv-config") return;
    holdAgentHome(handover.generatedHome);
    heldGeneratedHome = { releaseHome: releaseAgentHome, home: handover.generatedHome };
  }

  function saneYoloTool(): ResolvedHookTool | undefined {
    return options.hookTools.find((tool) => tool.id === "saneYolo");
  }

  function injectedHookTools(isSaneYoloActive: boolean): ResolvedHookTool[] {
    return options.hookTools.filter((tool) => tool.id !== "saneYolo" || isSaneYoloActive);
  }

  function hookToolEnv(isSaneYoloActive: boolean): Record<string, string> {
    return Object.assign({}, ...injectedHookTools(isSaneYoloActive).map((tool) => HOOK_TOOLS[tool.id].env(tool, saneYoloHomeDir())));
  }

  function releaseGeneratedHome(): void {
    if (!heldGeneratedHome) return;
    heldGeneratedHome.releaseHome(heldGeneratedHome.home);
    heldGeneratedHome = null;
  }

  function cleanup(): void {
    if (isLeftInPlace) return;
    if (saneYoloState === "pending") saneYoloState = "inactive";
    releaseGeneratedHome();
    void fsp.unlink(unreadNoticeFlagPath(options.id)).catch(() => {});
    if (!token && !settingsHandle) return;
    if (options.hookRouter) {
      try { options.hookRouter.unregister(options.id); } catch {}
    }
    if (settingsHandle) {
      try { settingsHandle.cleanup(); } catch {}
      settingsHandle = null;
    }
    token = null;
  }

  function doesProjectRebindPromptKeys(injection: ArgvConfigInjection): boolean {
    if (!injection.mayRebindPromptKeys) return false;
    const readableCandidates = injection.projectConfigCandidates.filter(({ presenceIsHit }) => !presenceIsHit);
    return findProjectAgentConfig(options.effectiveCwd(), readableCandidates, injection.userConfigFolders(options.agentEnv()), injection.mayRebindPromptKeys) !== null;
  }

  function decideTrustBypass(injection: ArgvConfigInjection): boolean {
    if (!options.bypassHookTrust) return false;
    const candidates = injection.projectConfigCandidates;
    if (!Array.isArray(candidates) || candidates.length === 0) return true;
    const found = findProjectAgentConfig(options.effectiveCwd(), candidates, injection.userConfigFolders(options.agentEnv()), injection.mayContributeHooks);
    if (!found) return true;
    console.warn(`[session:${options.name}] hook-trust bypass refused: ${found} could contribute hooks Glimmervoid did not write - falling back to OSC title only`);
    options.recordDecision({ kind: "hook-trust", ts: clock.nowMs(), decision: "bypass-refused", reason: "project agent config could contribute hooks" });
    return false;
  }

  function registerRelayHooks(
    port: number,
    args: string[],
    isSaneYoloActive: boolean,
  ): HookInjectionResult {
    if (!options.hookRouter) return NO_HOOK_INJECTION;
    const nextToken = generateToken();
    const hookUrl = `http://127.0.0.1:${port}/hook/${encodeURIComponent(options.id)}?t=${encodeURIComponent(nextToken)}`;
    try {
      register(options.hookRouter, nextToken);
      return { args, env: { [HOOK_URL_ENV]: hookUrl, [UNREAD_FLAG_ENV]: unreadNoticeFlagPath(options.id), ...hookToolEnv(isSaneYoloActive) }, isSaneYoloActive };
    } catch (error) {
      console.warn(`[session:${options.name}] hook injection failed: ${errorMessage(error)} - falling back to OSC title only`);
      cleanup();
      return NO_HOOK_INJECTION;
    }
  }

  function argvCarriesSaneYoloHook(args: readonly string[]): boolean {
    const tool = saneYoloTool();
    if (!tool) return false;
    const saneYoloGroup = HOOK_TOOLS.saneYolo.codexGroup(tool);
    if (!saneYoloGroup) return false;
    return args.some((arg) => arg.includes(saneYoloGroup));
  }

  function glimmervoidSuppliedHooks(): UserHook[] {
    return [...(options.extraUserHooks ?? []), ...packHookUserHooks(options.agentId, hookLaunch("hook-tool-relay"), options.packHookFiles?.() ?? [])];
  }

  function holdHookedHome(home: HookedAgentHome): Exclude<ReturnType<HookedAgentHome["prepareHome"]>, { refusal: string }> | { refusal: string } {
    const sessionFolder = options.effectiveCwd();
    const accountFolder = options.accountFolder();
    const prepared = home.prepareHome(process.env, sessionFolder, { isClean: options.isCleanHome ?? false, accountFolder, isSandboxed: options.isOsSandboxed ?? false, overrideHome: accountFolder === null ? overrideHomeFromEnv(options.agentEnv(), home.homeEnvName) : null }, options.packSkillDirs?.() ?? []);
    if ("refusal" in prepared) return prepared;
    heldGeneratedHome = { releaseHome: (heldHome) => home.releaseHome(heldHome, sessionFolder), home: prepared.home }; return prepared;
  }

  function injectRelayHooks(port: number, injection: ArgvConfigInjection): HookInjectionResult {
    releaseGeneratedHome();
    const hookedHome = injection.home ? holdHookedHome(injection.home) : null;
    if (hookedHome && "refusal" in hookedHome) return { ...NO_HOOK_INJECTION, refusal: `${options.agentId} cannot start: ${hookedHome.refusal}` };
    promptKeyOrigin = hookedHome?.mayRebindPromptKeys === true || doesProjectRebindPromptKeys(injection) ? "rebound" : "default";
    const isTrustBypassed = decideTrustBypass(injection);
    const args = injection.buildHookArgs({
      bypassHookTrust: isTrustBypassed,
      hookTools: options.hookTools,
      userHooks: glimmervoidSuppliedHooks(),
      observeToolCalls: options.observeToolCalls,
      hasHomeHooks: hookedHome !== null,
    });
    if (!args) {
      releaseGeneratedHome();
      console.warn(`[session:${options.name}] hook injection skipped: the relay path cannot be expressed for ${options.agentId} - falling back to OSC title only`);
      return NO_HOOK_INJECTION;
    }
    const doesHomeRunHooks = hookedHome !== null && (hookedHome.isTrusted || isTrustBypassed);
    const doesArgvRunSaneYolo = isTrustBypassed && argvCarriesSaneYoloHook(args);
    const relayHooks = registerRelayHooks(port, args, saneYoloTool() !== undefined && (doesHomeRunHooks || doesArgvRunSaneYolo));
    if (relayHooks === NO_HOOK_INJECTION) {
      releaseGeneratedHome();
      return relayHooks;
    }
    if (!injection.home || !hookedHome) return relayHooks;
    return { ...relayHooks, env: { ...relayHooks.env, [injection.home.homeEnvName]: hookedHome.home } };
  }

  function warnIfSaneYoloHookMissing(hooksPath: string, contents: string, injection: HomeHooksFileInjection): void {
    if (hasWarnedSaneYoloHookMissing) return;
    if (!saneYoloTool()) return;
    if (injection.isSaneYoloReady(contents)) return;
    hasWarnedSaneYoloHookMissing = true;
    console.warn(`[session:${options.name}] Sane YOLO is not active: ${hooksPath} has no Sane YOLO PreToolUse hook; run "${injection.setupCommand}"`);
  }

  function injectHomeRelayHooks(port: number, injection: HomeHooksFileInjection): HookInjectionResult {
    const contributingConfig = findProjectAgentConfig(
      options.effectiveCwd(),
      injection.projectConfigCandidates,
      injection.userConfigFolders(options.agentEnv()),
      injection.mayContributeHooks,
    );
    if (contributingConfig) {
      console.warn(`[session:${options.name}] home hook injection refused: ${contributingConfig} could contribute hooks Glimmervoid did not write - falling back to OSC title only`);
      options.recordDecision({
        kind: "hook-trust",
        ts: clock.nowMs(),
        decision: "injection-refused",
        reason: "Claude compatibility settings could contribute hooks",
      });
      return NO_HOOK_INJECTION;
    }
    let hooksPath: string | null = null;
    let contents: string | null = null;
    try {
      const resolvedHooksPath = injection.filePath(process.env);
      hooksPath = resolvedHooksPath;
      contents = fs.readFileSync(resolvedHooksPath, "utf8");
    } catch (error) {
      const reason = isMissingFileError(error, { includeNotDir: false }) ? "not installed" : errorMessage(error);
      console.warn(`[session:${options.name}] ${options.agentId} hook injection skipped: ${reason}; run "${injection.setupCommand}"`);
      return NO_HOOK_INJECTION;
    }
    const classification = injection.classifyContents(contents);
    if (classification !== "current") {
      console.warn(`[session:${options.name}] ${options.agentId} hook injection skipped: ${hooksPath} is ${classification}; run "${injection.setupCommand}"`);
      return NO_HOOK_INJECTION;
    }
    warnIfSaneYoloHookMissing(hooksPath, contents, injection);
    const isSaneYoloHookInFile = injection.isSaneYoloReady(contents);
    return registerRelayHooks(port, [], saneYoloTool() !== undefined && isSaneYoloHookInFile);
  }

  function injectGeneratedHomeHooks(port: number, injection: GeneratedHomeInjection): HookInjectionResult {
    releaseGeneratedHome();
    const prepared = injection.prepareHome(process.env, { listenerPort: port, folderTrustRoot: options.folderTrustRoot(), sessionFolder: options.effectiveCwd(), isCleanHome: options.isCleanHome ?? false, accountFolder: options.accountFolder(), packSkillDirs: options.packSkillDirs?.() ?? [], hasPackHooks: (options.packHookFiles?.() ?? []).length > 0, modelSelection: options.modelSelection?.() ?? null, isSandboxed: options.isOsSandboxed ?? false, overrideHome: overrideHomeFromEnv(options.agentEnv(), "HOME"), packServers: options.packMcpServers(), sharedPackServers: options.sharedPackMcpServers() });
    if ("refusal" in prepared) return { ...NO_HOOK_INJECTION, refusal: `${options.agentId} cannot start: ${prepared.refusal}` };
    heldGeneratedHome = { releaseHome: injection.releaseHome, home: prepared.home };
    const hooksOffConfig = findProjectAgentConfig(options.effectiveCwd(), injection.projectConfigCandidates, injection.userConfigFolders(options.agentEnv()), injection.mayTurnHooksOff);
    if (hooksOffConfig) {
      console.warn(`[session:${options.name}] ${hooksOffConfig} turns ${options.agentId} hooks off, so Sane YOLO and hook status are off for this session`);
      options.recordDecision({ kind: "hook-trust", ts: clock.nowMs(), decision: "hooks-off-by-project", reason: "project agent config turns hooks off" });
    }
    const relayHooks = registerRelayHooks(port, prepared.args ?? [], saneYoloTool() !== undefined && !hooksOffConfig);
    if (relayHooks === NO_HOOK_INJECTION) {
      releaseGeneratedHome();
      return { ...NO_HOOK_INJECTION, refusal: `${options.agentId} cannot start: its hooks could not be registered` };
    }
    return { ...relayHooks, env: { ...relayHooks.env, ...prepared.env, [injection.homeEnvName]: prepared.homeEnvValue ?? prepared.home } };
  }

  function resolveListenerPort(): number | null {
    if (!options.getHookPort) return null;
    try {
      return options.getHookPort() || null;
    } catch {
      return null;
    }
  }

  async function prepare(): Promise<void> {
    const injection = hookProfileOf(options.adapter)?.injection;
    if (injection?.kind !== "argv-config" || !injection.home || !options.hookRouter || !options.getHookPort) return;
    await injection.home.readTrust(options.effectiveCwd());
  }

  function inject(): HookInjectionResult {
    const injected = injectHooks();
    if (options.isCleanHome && !injected.refusal && !heldGeneratedHome && !settingsHandle) {
      saneYoloState = "inactive";
      cleanup();
      return { ...NO_HOOK_INJECTION, refusal: `${options.agentId} cannot start in a clean home: its hooks could not be injected, so it would read your own home` };
    }
    if (!options.requiresHooks || injected.refusal || injected.isSaneYoloActive) {
      saneYoloState = !injected.refusal && injected.isSaneYoloActive ? "pending" : "inactive";
      return injected;
    }
    saneYoloState = "inactive";
    cleanup();
    return { ...NO_HOOK_INJECTION, refusal: `${options.agentId} cannot start: Sane YOLO hooks could not be injected` };
  }

  function injectHooks(): HookInjectionResult {
    const hookProfile = hookProfileOf(options.adapter);
    if (!hookProfile || !options.hookRouter || !options.getHookPort) return NO_HOOK_INJECTION;
    const port = resolveListenerPort();
    if (!port) {
      console.warn(`[session:${options.name}] hook injection skipped: HTTP listener port unavailable - hooks were not injected`);
      return NO_HOOK_INJECTION;
    }
    const injection = hookProfile.injection;
    if (injection?.kind === "argv-config") return injectRelayHooks(port, injection);
    if (injection?.kind === "home-hooks-file") return injectHomeRelayHooks(port, injection);
    if (injection?.kind === "generated-home") return injectGeneratedHomeHooks(port, injection);
    try {
      const buildSettingsArgs = options.adapter.settingsArgs;
      if (typeof buildSettingsArgs !== "function") {
        throw new TypeError(`agent ${options.agentId} carries no settings-file argv`);
      }
      const nextSettingsHandle = writeSessionSettings({
        port,
        glimmervoidId: options.id,
        baseDir: options.hooksBaseDir,
        permissions: options.settingsPermissions,
        observeToolCalls: options.observeToolCalls,
        enableProjectMcp: options.enableProjectMcp,
        carryOperatorPermissions: options.isCleanHome ?? false,
        agentSandboxSetting: options.isOsSandboxed ? { enabled: false } : null,
        hookTools: options.hookTools,
        planLimits: options.planLimits,
        userHooks: [
          ...(typeof options.getUserHooks === "function" ? options.getUserHooks() : []),
          ...glimmervoidSuppliedHooks(),
        ],
      });
      settingsHandle = nextSettingsHandle;
      register(options.hookRouter, nextSettingsHandle.token);
      const isSaneYoloActive = saneYoloTool() !== undefined;
      return { args: buildSettingsArgs(nextSettingsHandle.settingsPath), env: hookToolEnv(isSaneYoloActive), isSaneYoloActive };
    } catch (error) {
      console.warn(`[session:${options.name}] hook injection failed: ${errorMessage(error)} - falling back to OSC title only`);
      cleanup();
      return NO_HOOK_INJECTION;
    }
  }

  return {
    handover: () => ({
      token, hasSettings: settingsHandle !== null, generatedHome: heldGeneratedHome?.home ?? null,
      arePromptKeysRebound: promptKeyOrigin === "rebound", isSaneYoloActive: saneYoloState === "active",
    }),
    takeOver,
    leaveInPlace: () => { isLeftInPlace = true; },
    prepare,
    inject,
    cleanup,
    endConversationTurn: () => { conversationOwnership?.endTurn(); },
    confirmSaneYoloActive: () => { if (saneYoloState === "pending") saneYoloState = "active"; },
    setSaneYoloActive: (isActive) => { saneYoloState = isActive ? "active" : "inactive"; },
    deactivateSaneYolo: () => { saneYoloState = "inactive"; },
    isSaneYoloActive: () => saneYoloState === "active",
    token: () => token,
    listenerPort: resolveListenerPort,
    hasInjection: () => token !== null,
    hasSettings: () => settingsHandle !== null,
    arePromptKeysRebound: () => promptKeyOrigin === "rebound",
  };
}

export { createSessionHookLifecycle };
export type { HookRouterPort };
