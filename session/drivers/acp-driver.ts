import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { client, methods, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";
import type { ClientConnection, CreateElicitationResponse, McpServer, RequestPermissionResponse, SessionModeState } from "@agentclientprotocol/sdk";
import type { ChildProcess } from "node:child_process";
import { acpMcpEnvFor, acpMcpServersFor } from "../../mcp/core/agent-config.ts";
import { spawn } from "../../server/child-process-safe.ts";
import { glimmervoidHomeDir } from "../../server/core/config-path-core.ts";
import { ADAPTER_SCRIPT_RUN_ENTRY } from "../../server/core/runtime-paths.ts";
import { scriptLaunch } from "../../server/runtime-paths.ts";
import { isScriptFileName } from "../../shared/contracts/pinned-archive.ts";
import {
  CODEX_HOOKS_LIST_METHOD,
  CODEX_HOOKS_TRUST_METHOD,
  acpCodexSaneYoloEnvFor,
  acpPackSystemPromptFor,
  acpSaneYoloMetaFor,
  acpSessionMetaFor,
  acpSpawnEnvFor,
  agentErrorTextOf,
  classifyAcpPromptError,
  decideAcpSend,
  doesUpdateConfirmPrompt,
  findCodexSaneYoloHook,
  initializeRequestFor,
  isAcpSaneYoloCovered,
  isCodexHooksTrustConfirmed,
  mergeAcpMcpServers,
  openingModePlanFor,
  permissionFieldsOf,
  pickAcpSessionEnv,
  planAcpConfigOption,
  planSessionOpen,
  questionFieldsOf,
  supportsAcpSystemPrompt,
  wantedAcpConfigValues,
} from "../core/acp-driver-core.ts";
import type { AcpPhase } from "../core/acp-driver-core.ts";
import { validResumeSessionId } from "../core/auto-resume.ts";
import type { ResolvedHookTool } from "../core/hook-tools.ts";
import type { DeliverOptions, DeliveryOutcome } from "../core/input-delivery-core.ts";
import { scopedLaunch, sessionScopeUnitName } from "../core/session-scope-core.ts";
import { DETACHED_DESKTOP_BUS_ADDRESS } from "../core/spawn-env.ts";
import { resolveSessionScopeHost } from "../systemd-user.ts";
import { ADAPTER_DOWNLOAD_DEADLINE_MS, adapterArchiveStore, adapterDownloadNoticeOf, planAdapterLaunch } from "./acp-agents.ts";
import { NO_TERMINAL_MEMBERS } from "./driver.ts";
import type { AgentStart, AgentStartPort, DriverEvent, DriverFailureStage, DriverLaunch, DriverListener, SessionDriver } from "./driver.ts";

type AcpLoadFallback = "none" | "armed" | "pending";

interface AcpStartPort extends AgentStartPort {
  command: { file: string; args: string[] };
  releaseOpenAsks: () => void;
  startNewTurn: () => void;
  resumeSessionId: () => string | null;
  loadFallback: () => AcpLoadFallback;
  setLoadFallback: (loadFallback: AcpLoadFallback) => void;
  modelSelection: () => DriverLaunch["modelSelection"];
  holdLaunchPrompt: (launchPrompt: { text: string; isResumePrompt: boolean } | null) => void;
  noteAdapterDownload: (noticeText: string) => void;
}

type AdapterCommandOutcome = { ok: true; command: { file: string; args: string[] }; env: Record<string, string> } | { ok: false; reason: string };

const SUPERSESSION_CHECK_INTERVAL_MS = 250;

interface AcpDriverOptions {
  clientName: string;
  clientVersion: string;
  mcpServers: McpServer[];
  killTree: (pid: number, scopeUnit: string | null) => void;
  agentId?: string;
  saneYolo?: () => { tool: ResolvedHookTool; homeDir: string } | null;
  onSaneYoloCoverageChange?: (isCovered: boolean) => void;
  startPort?: AcpStartPort;
  openDeadlineMs?: number;
}

interface ActivePrompt {
  text: string;
  options: DeliverOptions;
  isConfirmed: boolean;
}

function signalNumberOf(signalName: NodeJS.Signals | null): number | undefined {
  if (signalName === null) return undefined;
  return os.constants.signals[signalName];
}

function dropAccountPrivateExtensionNotification(): void {}

const ACP_SPAWN_DIR_MODE = 0o700;
const ACP_INITIALIZE_DEADLINE_MS = 600_000;
const ACP_OPEN_DEADLINE_MS = 120_000;
const ACP_STDERR_LINE_LIMIT = 40;
const ACP_STDERR_LINE_MAX_CHARS = 512;
const ACP_STDERR_BUFFER_MAX_CHARS = 4096;
const ACP_STDERR_OVERLONG_LINE = "[overlong stderr line omitted]";

function attachStderrLogger(stderr: NodeJS.ReadableStream | null, prefix: string, isCurrent: () => boolean): void {
  if (stderr === null) return;
  let pending: string | null = "";
  let loggedLines = 0;
  const emitSafeLine = (safeLine: string): void => {
    if (!isCurrent() || safeLine.length === 0 || loggedLines > ACP_STDERR_LINE_LIMIT) return;
    loggedLines += 1;
    if (loggedLines > ACP_STDERR_LINE_LIMIT) {
      console.warn(`${prefix} acp stderr: suppressed further stderr lines after ${ACP_STDERR_LINE_LIMIT}`);
      return;
    }
    console.warn(`${prefix} acp stderr: ${safeLine}`);
  };
  const emitRawLine = (rawLine: string | null): void => {
    if (rawLine === null || rawLine.length > ACP_STDERR_BUFFER_MAX_CHARS) {
      emitSafeLine(ACP_STDERR_OVERLONG_LINE);
      return;
    }
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) return;
    emitSafeLine(agentErrorTextOf(trimmed).slice(0, ACP_STDERR_LINE_MAX_CHARS));
  };
  stderr.setEncoding("utf8");
  stderr.on("data", (chunk: string) => {
    if (!isCurrent()) return;
    const parts = chunk.split(/\r?\n/);
    if (parts.length === 1) {
      if (pending === null) return;
      pending = pending.length + parts[0].length > ACP_STDERR_BUFFER_MAX_CHARS ? null : pending + parts[0];
      return;
    }
    emitRawLine(pending === null ? null : pending + parts[0]);
    for (let index = 1; index < parts.length - 1; index += 1) emitRawLine(parts[index]);
    const trailing = parts[parts.length - 1];
    pending = trailing.length > ACP_STDERR_BUFFER_MAX_CHARS ? null : trailing;
  });
  stderr.on("end", () => {
    const tail = pending;
    pending = "";
    if (tail === "") return;
    emitRawLine(tail);
  });
  stderr.on("error", () => {});
}

function ensureAcpSpawnCwd(): string {
  const spawnCwd = path.join(glimmervoidHomeDir(os.homedir(), process.env), "acp");
  fs.mkdirSync(spawnCwd, { recursive: true, mode: ACP_SPAWN_DIR_MODE });
  return spawnCwd;
}

async function settledUnlessSuperseded<Settled>(pending: Promise<Settled>, isStartSuperseded: () => boolean): Promise<Settled | null> {
  let supersessionCheck: NodeJS.Timeout | undefined;
  const superseded = new Promise<null>((resolve) => {
    supersessionCheck = setInterval(() => {
      if (isStartSuperseded()) resolve(null);
    }, SUPERSESSION_CHECK_INTERVAL_MS);
    supersessionCheck.unref();
  });
  try {
    return await Promise.race([pending, superseded]);
  } finally {
    clearInterval(supersessionCheck);
  }
}

function fetchedAdapterCommandOf(executablePath: string): { file: string; args: string[] } {
  if (!isScriptFileName(executablePath)) return { file: executablePath, args: [] };
  const [file = process.execPath, ...args] = scriptLaunch(executablePath, ADAPTER_SCRIPT_RUN_ENTRY, process.execPath, [executablePath]);
  return { file, args };
}

async function adapterCommandFor(port: AcpStartPort, env: NodeJS.ProcessEnv, isStartSuperseded: () => boolean): Promise<AdapterCommandOutcome | null> {
  const plan = await planAdapterLaunch(port.agentId(), port.command, env);
  if (plan?.kind === "unresolved" && plan.reason !== undefined) return { ok: false, reason: plan.reason };
  if (plan === null || plan.kind === "declared" || plan.kind === "unresolved") return { ok: true, command: port.command, env: {} };
  if (plan.kind === "adapter-binary") return { ok: true, command: fetchedAdapterCommandOf(plan.file), env: plan.env ?? {} };
  port.noteAdapterDownload(adapterDownloadNoticeOf(plan.archive));
  const store = adapterArchiveStore();
  const fetched = await settledUnlessSuperseded(store.ensure(plan.archive, { deadlineMs: ADAPTER_DOWNLOAD_DEADLINE_MS }), isStartSuperseded);
  if (fetched === null) return null;
  if (!fetched.ok) return { ok: false, reason: `could not fetch the ${plan.archive.name} adapter: ${fetched.reason}` };
  await store.removeOtherInstalls(plan.archive);
  return { ok: true, command: fetchedAdapterCommandOf(fetched.executablePath), env: plan.env ?? {} };
}

function createAcpDriver(options: AcpDriverOptions): SessionDriver {
  const listeners = new Set<DriverListener>();
  let child: ChildProcess | null = null;
  let scopeUnit: string | null = null;
  let connection: ClientConnection | null = null;
  let phase: AcpPhase = "idle";
  let agentSessionId: string | null = null;
  let isPromptOpen = false;
  let activePrompt: ActivePrompt | null = null;
  let runGeneration = 0;
  const logPrefix = options.startPort?.sessionId ? `[session ${options.startPort.sessionId}]` : "[acp-driver]";

  function emit(event: DriverEvent): void {
    for (const listener of listeners) listener(event);
  }

  function reportFailure(generation: number, stage: DriverFailureStage, error: unknown): void {
    if (generation !== runGeneration || phase === "closed") return;
    emit({ kind: "failure", stage, message: agentErrorTextOf(error) });
  }

  function confirmActivePrompt(): void {
    if (activePrompt === null || activePrompt.isConfirmed || agentSessionId === null) return;
    activePrompt.isConfirmed = true;
    emit({ kind: "prompt", agentSessionId, text: activePrompt.text });
    activePrompt.options.onSettled?.("submitted");
  }

  function dropActivePrompt(detail?: string): void {
    const pending = activePrompt;
    activePrompt = null;
    if (pending === null || pending.isConfirmed) return;
    pending.options.onSettled?.("dropped", detail);
  }

  function openPrompt(generation: number, activeConnection: ClientConnection, sessionId: string, text: string, deliverOptions: DeliverOptions): void {
    isPromptOpen = true;
    activePrompt = { text, options: deliverOptions, isConfirmed: false };
    const turn = activeConnection.agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text }] });
    turn.then(
      (response) => {
        if (generation !== runGeneration || phase === "closed") return;
        confirmActivePrompt();
        activePrompt = null;
        isPromptOpen = false;
        console.log(`${logPrefix} acp turn-end: stopReason=${response.stopReason}`);
        emit({ kind: "turn-end", stopReason: response.stopReason });
      },
      (error: unknown) => {
        if (generation !== runGeneration || phase === "closed") return;
        const decision = classifyAcpPromptError({
          isRequestError: error instanceof RequestError,
          isConnectionAlive: phase === "ready",
          message: agentErrorTextOf(error),
        });
        isPromptOpen = false;
        dropActivePrompt(decision.failureMessage ?? undefined);
        if (decision.action === "end-turn") {
          console.warn(`${logPrefix} acp prompt-error: ${decision.failureMessage}`);
          emit({ kind: "prompt-error", message: decision.failureMessage });
          return;
        }
        reportFailure(generation, "prompt", error);
      },
    );
  }

  async function trustCodexSaneYoloHook(activeConnection: ClientConnection, cwd: string, hookCommand: string): Promise<boolean> {
    try {
      const listed = await activeConnection.agent.request(CODEX_HOOKS_LIST_METHOD, { cwd });
      const matched = findCodexSaneYoloHook(listed, hookCommand);
      if (matched === null) {
        console.warn("[acp-driver] Codex did not list the Sane YOLO hook as an enabled session flag; reporting Sane YOLO off");
        return false;
      }
      if (matched.isTrusted) return true;
      const trustResult = await activeConnection.agent.request(CODEX_HOOKS_TRUST_METHOD, {
        cwd,
        hooks: [{ key: matched.key, currentHash: matched.currentHash }],
      });
      if (isCodexHooksTrustConfirmed(trustResult)) return true;
      console.warn("[acp-driver] Codex did not confirm trust for the Sane YOLO hook; reporting Sane YOLO off");
      return false;
    } catch (error: unknown) {
      console.warn(`[acp-driver] failed to trust Codex Sane YOLO hook: ${agentErrorTextOf(error)}`);
      return false;
    }
  }

  async function applyOpeningConfigOptions(
    generation: number,
    activeConnection: ClientConnection,
    sessionId: string,
    agentId: string,
    initialConfigOptions: unknown,
    modelSelection: DriverLaunch["modelSelection"],
  ): Promise<void> {
    const wanted = wantedAcpConfigValues(agentId, modelSelection);
    let currentConfigOptions = initialConfigOptions;
    const steps: readonly { category: "model" | "thought_level"; wantedValue: string | null }[] = [
      { category: "model", wantedValue: wanted.model },
      { category: "thought_level", wantedValue: wanted.effort },
    ];
    for (const { category, wantedValue } of steps) {
      if (generation !== runGeneration || phase !== "opening") return;
      const plan = planAcpConfigOption(currentConfigOptions, category, wantedValue);
      if (plan.kind === "skip") continue;
      if (plan.kind === "warn") {
        console.warn(`[acp-driver] ${plan.message}`);
        continue;
      }
      try {
        const updated = await activeConnection.agent.request(methods.agent.session.setConfigOption, {
          sessionId,
          configId: plan.configId,
          value: plan.value,
        });
        if (typeof updated === "object" && updated !== null && "configOptions" in updated && Array.isArray(updated.configOptions)) {
          currentConfigOptions = updated.configOptions;
        }
      } catch (error: unknown) {
        console.warn(`[acp-driver] failed to set ${category} option "${plan.configId}" to "${plan.value}" on ${agentId}: ${agentErrorTextOf(error)}`);
      }
    }
  }

  async function openSession(
    generation: number,
    activeConnection: ClientConnection,
    launch: DriverLaunch,
    saneYoloConfig: { tool: ResolvedHookTool; homeDir: string } | null,
    codexHookCommand: string | null,
    onInitialized: () => void,
  ): Promise<void> {
    const initialized = await activeConnection.agent.request(methods.agent.initialize, initializeRequestFor(PROTOCOL_VERSION, options.clientName, options.clientVersion));
    onInitialized();
    const agentId = options.agentId ?? "";
    const hasClaudeSaneYoloMeta = acpSaneYoloMetaFor(agentId, saneYoloConfig?.tool, saneYoloConfig?.homeDir ?? "") !== undefined;
    const sessionMeta = acpSessionMetaFor({
      agentId,
      saneYoloTool: saneYoloConfig?.tool,
      saneYoloHomeDir: saneYoloConfig?.homeDir,
      isCleanHome: launch.isCleanHome,
      claudePluginDirs: launch.claudePluginDirs,
    });
    const hasSystemPromptSupport = supportsAcpSystemPrompt(initialized);
    const systemPrompt = acpPackSystemPromptFor(launch.packContextLines, hasSystemPromptSupport);
    if ((launch.packContextLines?.length ?? 0) > 0 && !hasSystemPromptSupport) {
      console.warn(`[acp-driver] ${agentId} does not advertise sessionCapabilities.systemPrompt; skipping pack context`);
    }
    let plan = planSessionOpen(PROTOCOL_VERSION, initialized, launch.cwd, launch.mcpServers ?? options.mcpServers, launch.resumeAgentSessionId, sessionMeta, systemPrompt);
    const canFallbackFresh = launch.allowFreshFallbackOnLoadFailure === true && launch.resumeAgentSessionId !== null && initialized.protocolVersion === PROTOCOL_VERSION;
    if (plan.method === "refuse" && canFallbackFresh) {
      plan = planSessionOpen(PROTOCOL_VERSION, initialized, launch.cwd, launch.mcpServers ?? options.mcpServers, null, sessionMeta, systemPrompt);
    }
    if (plan.method === "refuse") throw new Error(plan.message);
    if (generation !== runGeneration || phase !== "opening") return;
    const isCodexHookTrusted = codexHookCommand !== null
      ? await trustCodexSaneYoloHook(activeConnection, launch.cwd, codexHookCommand)
      : false;
    if (generation !== runGeneration || phase !== "opening") return;
    let didResume = plan.method === "session/load";
    let opened: { sessionId?: unknown; configOptions?: unknown; modes?: SessionModeState | null } | undefined;
    let openedSessionId: unknown;
    if (plan.method === "session/load") {
      try {
        opened = await activeConnection.agent.request(methods.agent.session.load, plan.request);
        openedSessionId = plan.request.sessionId;
      } catch (loadError: unknown) {
        if (!canFallbackFresh) throw loadError;
        const freshPlan = planSessionOpen(PROTOCOL_VERSION, initialized, launch.cwd, launch.mcpServers ?? options.mcpServers, null, sessionMeta, systemPrompt);
        if (freshPlan.method !== "session/new") throw loadError;
        opened = await activeConnection.agent.request(methods.agent.session.new, freshPlan.request);
        openedSessionId = (opened as { sessionId?: unknown }).sessionId;
        didResume = false;
      }
    }
    if (plan.method === "session/new") {
      opened = await activeConnection.agent.request(methods.agent.session.new, plan.request);
      openedSessionId = (opened as { sessionId?: unknown }).sessionId;
    }
    if (typeof openedSessionId !== "string" || openedSessionId.length === 0) {
      throw new Error("the ACP agent returned an invalid session id");
    }
    const openedConfigOptions = typeof opened === "object" && opened !== null && "configOptions" in opened ? opened.configOptions : undefined;
    await applyOpeningConfigOptions(generation, activeConnection, openedSessionId, agentId, openedConfigOptions, launch.modelSelection);
    if (generation !== runGeneration || phase !== "opening") return;
    const openedModes = typeof opened === "object" && opened !== null && "modes" in opened ? opened.modes : undefined;
    const modePlan = openingModePlanFor(agentId, saneYoloConfig !== null, openedModes);
    const modeOutcome = modePlan.kind === "set-mode"
      ? await activeConnection.agent.request(methods.agent.session.setMode, { sessionId: openedSessionId, modeId: modePlan.modeId })
        .then(() => "confirmed" as const)
        .catch((error: unknown) => {
          console.warn(`[acp-driver] failed to set mode "${modePlan.modeId}" on ${agentId}: ${agentErrorTextOf(error)}`);
          return "unconfirmed" as const;
        })
      : modePlan.kind === "already-asking" ? "confirmed" as const : "unconfirmed" as const;
    if (generation !== runGeneration || phase !== "opening") return;
    agentSessionId = openedSessionId;
    phase = "ready";
    const hasHookConfig = agentId === "codex" ? codexHookCommand !== null : hasClaudeSaneYoloMeta;
    const isConfirmed = agentId === "codex" ? isCodexHookTrusted : modeOutcome === "confirmed";
    const isSaneYoloCovered = isAcpSaneYoloCovered(agentId, saneYoloConfig !== null, hasHookConfig, isConfirmed);
    options.onSaneYoloCoverageChange?.(isSaneYoloCovered);
    console.log(`${logPrefix} acp opened: agent=${agentId} session=${openedSessionId} resumed=${didResume} mode=${modeOutcome} saneYolo=${isSaneYoloCovered}`);
    emit({ kind: "agent-session", agentSessionId: openedSessionId, isResumed: didResume });
  }

  function connect(generation: number, agentProcess: ChildProcess): ClientConnection {
    if (!agentProcess.stdin || !agentProcess.stdout) throw new Error("the ACP agent process has no stdio pipes");
    agentProcess.stdin.on("error", () => {});
    const toAgent = Writable.toWeb(agentProcess.stdin) as WritableStream<Uint8Array>;
    const fromAgent = Readable.toWeb(agentProcess.stdout) as ReadableStream<Uint8Array>;
    return client({ name: options.clientName })
      .onNotification(methods.client.session.update, ({ params }) => {
        if (generation !== runGeneration || phase === "closed") return;
        if (isPromptOpen && doesUpdateConfirmPrompt(params.update)) confirmActivePrompt();
        emit({ kind: "update", agentSessionId: params.sessionId, update: params.update });
      })
      .onNotification("*", dropAccountPrivateExtensionNotification)
      .onRequest(methods.client.session.requestPermission, ({ params, signal }) => new Promise<RequestPermissionResponse>((resolve) => {
        if (generation !== runGeneration || phase === "closed") return resolve({ outcome: { outcome: "cancelled" } });
        if (isPromptOpen) confirmActivePrompt();
        emit({ kind: "permission", request: { ...permissionFieldsOf(params), options: params.options, withdrawn: signal, respond: (outcome) => resolve({ outcome }) } });
      }))
      .onRequest(methods.client.elicitation.create, ({ params, signal }) => new Promise<CreateElicitationResponse>((resolve) => {
        if (generation !== runGeneration || phase === "closed") return resolve({ action: "cancel" });
        const fields = questionFieldsOf(params);
        if (fields === null) {
          console.warn(`${logPrefix} acp question declined: reason=unsupported-mode`);
          return resolve({ action: "decline" });
        }
        if (isPromptOpen) confirmActivePrompt();
        emit({ kind: "question", question: { ...fields, withdrawn: signal, respond: (answer) => resolve(answer as CreateElicitationResponse) } });
      }))
      .connect(ndJsonStream(toAgent, fromAgent));
  }

  function start(launch: DriverLaunch): void {
    const spawnCwd = ensureAcpSpawnCwd();
    if (child !== null && child.pid !== undefined && (phase === "opening" || phase === "ready")) {
      options.killTree(child.pid, scopeUnit);
    }
    const generation = ++runGeneration;
    agentSessionId = null;
    isPromptOpen = false;
    options.onSaneYoloCoverageChange?.(false);
    dropActivePrompt();
    const saneYoloConfig = options.saneYolo?.() ?? null;
    const baseEnv = acpSpawnEnvFor(launch.env, launch.sessionEnv);
    const codexSaneYolo = acpCodexSaneYoloEnvFor(baseEnv, options.agentId ?? "", saneYoloConfig?.tool, saneYoloConfig?.homeDir ?? "");
    const agentProcess = spawn(launch.file, launch.args, {
      cwd: spawnCwd,
      env: codexSaneYolo.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    child = agentProcess;
    scopeUnit = launch.scopeUnit;
    phase = "opening";
    attachStderrLogger(agentProcess.stderr, logPrefix, () => generation === runGeneration);
    agentProcess.on("error", (error) => {
      if (generation !== runGeneration) return;
      reportFailure(generation, "open", error);
      phase = "closed";
    });
    const activeConnection = connect(generation, agentProcess);
    connection = activeConnection;
    agentProcess.on("exit", () => {
      if (generation !== runGeneration || scopeUnit === null || agentProcess.pid === undefined) return;
      options.killTree(agentProcess.pid, scopeUnit);
    });
    agentProcess.on("close", (exitCode, signalName) => {
      if (generation !== runGeneration) return;
      phase = "closed";
      isPromptOpen = false;
      options.onSaneYoloCoverageChange?.(false);
      dropActivePrompt();
      void activeConnection.closed.then(() => {
        if (generation !== runGeneration) return;
        emit({ kind: "exit", exitCode: exitCode ?? 0, signal: signalNumberOf(signalName) });
      });
    });
    let openDeadline: NodeJS.Timeout | null = null;
    const armOpenDeadline = (deadlineMs: number, missedStep: string): void => {
      if (openDeadline !== null) clearTimeout(openDeadline);
      openDeadline = setTimeout(() => {
        if (generation !== runGeneration || phase !== "opening") return;
        reportFailure(generation, "open", new Error(`the ACP agent did not ${missedStep} within ${deadlineMs / 1000} s`));
        stop();
      }, deadlineMs);
      openDeadline.unref();
    };
    armOpenDeadline(ACP_INITIALIZE_DEADLINE_MS, "start");
    const markInitialized = (): void => armOpenDeadline(options.openDeadlineMs ?? ACP_OPEN_DEADLINE_MS, "open a session");
    openSession(generation, activeConnection, launch, saneYoloConfig, codexSaneYolo.hookCommand, markInitialized).catch((error: unknown) => {
      if (generation !== runGeneration) return;
      reportFailure(generation, "open", error);
      stop();
    }).finally(() => {
      if (openDeadline !== null) clearTimeout(openDeadline);
    });
  }

  async function startAgent({ isStartSuperseded, resumePrompt }: AgentStart): Promise<void> {
    const port = options.startPort;
    if (port === undefined) return;
    const launcher = port.launcher();
    const acpHomeRefusal = launcher.prepareAcpAgentHome(port.isCleanHome());
    if (acpHomeRefusal !== null) {
      port.abandonSpawn(new Error(acpHomeRefusal));
      return;
    }
    const mcpServers = mergeAcpMcpServers(
      options.mcpServers,
      acpMcpServersFor({
        listenerPort: port.hooks().listenerPort(),
        sessionId: port.sessionId,
        agentToken: port.agentToken(),
        packServers: launcher.packMcpServers,
        packEnv: launcher.packMcpEnv,
      }),
    );
    const agentApiEnv = launcher.agentApiEnv();
    const gitEnv = launcher.gitEnv();
    const acpMcpEnv = acpMcpEnvFor({ agentId: port.agentId(), listenerPort: port.hooks().listenerPort(), agentToken: port.agentToken() });
    const injectedEnv = { ...agentApiEnv, ...gitEnv, ...acpMcpEnv };
    const baseLaunchEnv = launcher.launchSpawnEnv();
    const spawnExtraEnv = Object.keys(injectedEnv).length > 0
      ? { ...(baseLaunchEnv || {}), ...injectedEnv }
      : baseLaunchEnv;
    const env = launcher.buildEnv({ prependPathDirs: port.prependPathDirs(), extraEnv: spawnExtraEnv });
    if (await launcher.shouldDetachDesktopBus()) env.DBUS_SESSION_BUS_ADDRESS = DETACHED_DESKTOP_BUS_ADDRESS;
    if (isStartSuperseded()) {
      launcher.releaseAcpAgentHome();
      return;
    }
    const scopeHost = await resolveSessionScopeHost();
    if (isStartSuperseded()) {
      launcher.releaseAcpAgentHome();
      return;
    }
    const adapterCommand = await adapterCommandFor(port, env, isStartSuperseded);
    if (adapterCommand === null || isStartSuperseded()) {
      launcher.releaseAcpAgentHome();
      return;
    }
    if (!adapterCommand.ok) {
      port.abandonSpawn(new Error(adapterCommand.reason));
      return;
    }
    const adapterEnv = { ...env, ...adapterCommand.env };
    const sandboxedCommand = await launcher.sandboxedCommand(adapterCommand.command, adapterEnv, [...Object.keys(spawnExtraEnv ?? {}), ...Object.keys(adapterCommand.env)], isStartSuperseded);
    if (sandboxedCommand === null) return;
    const spawnScopeUnit = scopeHost === null ? null : sessionScopeUnitName(port.sessionId, randomBytes(4).toString("hex"));
    const launch = spawnScopeUnit === null
      ? { file: sandboxedCommand.file, args: sandboxedCommand.args, env: sandboxedCommand.env }
      : scopedLaunch({ unitName: spawnScopeUnit, serverUnit: scopeHost?.serverUnit ?? null, file: sandboxedCommand.file, args: sandboxedCommand.args, env: sandboxedCommand.env });
    const sessionEnv = pickAcpSessionEnv(sandboxedCommand.env, [...Object.keys(agentApiEnv), ...Object.keys(gitEnv)]);
    const resumeAgentSessionId = validResumeSessionId(port.resumeSessionId());
    const allowFreshFallbackOnLoadFailure = port.loadFallback() !== "none" && resumeAgentSessionId !== null;
    if (allowFreshFallbackOnLoadFailure) port.setLoadFallback("pending");
    if (!allowFreshFallbackOnLoadFailure && port.loadFallback() === "pending") port.setLoadFallback("armed");
    try {
      start({
        file: launch.file,
        args: launch.args,
        cwd: port.cwd(),
        env: launch.env,
        scopeUnit: spawnScopeUnit,
        resumeAgentSessionId,
        allowFreshFallbackOnLoadFailure,
        mcpServers,
        sessionEnv,
        modelSelection: port.modelSelection(),
        isCleanHome: port.isCleanHome(),
        claudePluginDirs: launcher.packLaunch?.claudePluginDirs ?? [],
        packContextLines: launcher.packLaunch?.contextLines ?? [],
      });
    } catch (error) {
      port.abandonSpawn(error);
      return;
    }
    if (!port.transitionToSpawned(fs.existsSync(port.cwd()))) {
      port.failSpawn();
      return;
    }
    port.watchSandboxLogin();
    console.log(
      `[session ${port.sessionId}] spawn over ACP: ${sandboxedCommand.file} ${sandboxedCommand.args.join(" ")} (cwd=${port.cwd()}${spawnScopeUnit === null ? "" : `, scope=${spawnScopeUnit}`})`,
    );
    const launchPrompt = resumeAgentSessionId !== null ? resumePrompt : port.initialPrompt();
    port.holdLaunchPrompt(launchPrompt ? { text: launchPrompt, isResumePrompt: resumeAgentSessionId !== null } : null);
  }

  function send(text: string, deliverOptions: DeliverOptions): DeliveryOutcome {
    const decision = decideAcpSend({ phase, isPromptOpen }, deliverOptions);
    if (decision.action === "prompt" && connection !== null && agentSessionId !== null) {
      openPrompt(runGeneration, connection, agentSessionId, text, deliverOptions);
    }
    return decision.outcome;
  }

  function interrupt(): void {
    if (!isPromptOpen || connection === null || agentSessionId === null) return;
    const generation = runGeneration;
    connection.agent.notify(methods.agent.session.cancel, { sessionId: agentSessionId }).catch((error: unknown) => reportFailure(generation, "prompt", error));
  }

  function isLive(): boolean {
    return phase === "opening" || phase === "ready";
  }

  function stop(): boolean {
    if (child === null || child.pid === undefined) return false;
    phase = "closed";
    isPromptOpen = false;
    options.onSaneYoloCoverageChange?.(false);
    dropActivePrompt();
    options.killTree(child.pid, scopeUnit);
    return true;
  }

  return {
    hasTerminal: false,
    get pid() { return child?.pid ?? null; },
    get scopeUnit() { return scopeUnit; },
    get isLive() { return isLive(); },
    ...NO_TERMINAL_MEMBERS,
    start,
    startAgent,
    releaseOpenAsks: () => options.startPort?.releaseOpenAsks(),
    resetForStart: () => options.startPort?.startNewTurn(),
    send,
    interrupt,
    stop,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    liveHandle() {
      const pid = child?.pid ?? null;
      return pid !== null && isLive() ? { pid, scopeUnit } : null;
    },
  };
}

export { createAcpDriver };
