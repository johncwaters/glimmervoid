import { MCP_CREDENTIAL_ENV, packSecretEnvName } from "../../server/core/mcp-env-core.ts";
import { GLIMMERVOID_MCP_SERVER_NAME } from "../../shared/contracts/pack.ts";
import { ASK_USER_QUESTION_TOOL_NAME, CONVERSATION_PERMISSION_HOOK_EVENT } from "../../shared/contracts/session.ts";
import type { PackHookAgent, PackMcpServer } from "../../shared/contracts/pack.ts";
import { PACK_HOOK_RELAY_TOOL_ID } from "./hook-command-core.ts";
import { PACK_HOOK_FILES_ENV, packHookToolNamesOf } from "./pack-hook-core.ts";

const PI_PACK_HOOK_FLAVOR: PackHookAgent = "pi";

const SAFE_LAUNCH_PART_RE = /^[^\0\r\n]+$/;
const PI_LAUNCH_ENV_NAME = "GLIMMERVOID_PI_LAUNCH";
const PI_SKIP_PERMISSIONS_FLAG = "glimmervoid-skip-permissions";
const READ_ONLY_COMMAND = /^(?:git branch|(?:ls|pwd|cat|head|tail|wc|stat|which|git (?:status|diff|log|show|rev-parse))(?: (?!--output)[\w./:@,+-]+)*)$/;

const EXTENSION_SOURCE = `const RELAY_LAUNCH = __RELAY_LAUNCH__;
const PACK_HOOK_LAUNCH = __PACK_HOOK_LAUNCH__;
const PACK_HOOK_FILES_ENV = "${PACK_HOOK_FILES_ENV}";
const PACK_HOOK_TOOL_NAMES = ${JSON.stringify(packHookToolNamesOf(PI_PACK_HOOK_FLAVOR))};
const HOOK_URL_ENV = "GLIMMERVOID_HOOK_URL";
const LAUNCH_ENV = "${PI_LAUNCH_ENV_NAME}";
const MCP_CREDENTIAL_ENV = "${MCP_CREDENTIAL_ENV}";
const SKIP_PERMISSIONS_FLAG = "${PI_SKIP_PERMISSIONS_FLAG}";
const QUESTION_TOOL_NAME = "${ASK_USER_QUESTION_TOOL_NAME}";
const ASK_TOOL_NAME = "ask_user_question";
const RELAYED_TOOL_NAMES = { bash: "Bash", powershell: "PowerShell", write: "Write", edit: "Edit" };
const UNASKED_TOOL_NAMES = ["read", "grep", "find", "ls", "codemode", "tool_search", ASK_TOOL_NAME];
const GLIMMERVOID_TOOL_PREFIX = "mcp__${GLIMMERVOID_MCP_SERVER_NAME}__";
const CONTEXT_MESSAGE_TYPE = "glimmervoid-context";
const RELAYED_TOOL_INPUT_MAX_CHARACTERS = 16000;
const SESSION_START_SOURCES = { new: "clear" };
const READ_ONLY_COMMAND = ${READ_ONLY_COMMAND};
const QUESTION_HOLD_EVENT = "${CONVERSATION_PERMISSION_HOOK_EVENT}";
const OWN_ANSWER_CHOICE = "Type my own answer";
const DONE_CHOICE = "Done";
const DISMISSED_REPLY = "The operator dismissed the question.";
const QUESTION_PARAMETERS = {
  type: "object",
  required: ["questions"],
  properties: {
    questions: {
      type: "array",
      items: {
        type: "object",
        required: ["question", "options"],
        properties: {
          question: { type: "string" },
          header: { type: "string" },
          multiSelect: { type: "boolean" },
          options: { type: "array", items: { type: "object", required: ["label"], properties: { label: { type: "string" }, description: { type: "string" } } } },
        },
      },
    },
  },
};
const { spawn } = process.getBuiltinModule("node:child_process");
const { existsSync } = process.getBuiltinModule("node:fs");
const { homedir } = process.getBuiltinModule("node:os");
const { join, resolve: resolvePath } = process.getBuiltinModule("node:path");
const { fileURLToPath } = process.getBuiltinModule("node:url");

let relayQueue = Promise.resolve(null);
let ownPromptQueue = Promise.resolve();

function parsedReply(output) {
  try {
    return JSON.parse(output);
  } catch {
    return null;
  }
}

function startedProcess(launch, cwd) {
  try {
    return spawn(launch[0], launch.slice(1), { stdio: ["pipe", "pipe", "ignore"], windowsHide: true, cwd });
  } catch {
    return null;
  }
}

function replyOf(launch, input, { signal, cwd } = {}) {
  const child = startedProcess(launch, cwd);
  if (child === null) return Promise.resolve(null);
  return new Promise((resolve) => {
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.on("error", () => resolve(null));
    child.on("close", () => resolve(parsedReply(output)));
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(input));
    signal?.addEventListener("abort", () => child.kill(), { once: true });
  });
}

function runRelay(event, payload, signal) {
  return replyOf([...RELAY_LAUNCH, event], { hook_event_name: event, ...payload }, { signal });
}

function heldRelay(event, payload, signal) {
  if (!process.env[HOOK_URL_ENV]) return Promise.resolve(null);
  return relayQueue.then(() => runRelay(event, payload, signal));
}

function relayForReply(event, payload) {
  if (!process.env[HOOK_URL_ENV]) return Promise.resolve(null);
  relayQueue = relayQueue.then(() => runRelay(event, payload));
  return relayQueue;
}

function relay(event, payload) {
  void relayForReply(event, payload);
}

function replyContext(reply) {
  if (typeof reply?.message === "string") return reply.message;
  const additionalContext = reply?.hookSpecificOutput?.additionalContext;
  return typeof additionalContext === "string" ? additionalContext : null;
}

function denialReason(reply) {
  const output = reply?.hookSpecificOutput;
  return output?.permissionDecision === "deny" && typeof output.permissionDecisionReason === "string" ? output.permissionDecisionReason : null;
}

function packServersOf(launch) {
  if (!Array.isArray(launch.packServers)) return [];
  return launch.packServers.filter((server) => typeof server?.name === "string" && typeof server.url === "string" && (server.secretEnv === undefined || typeof server.secretEnv === "string"));
}

function unwrittenFormOf(filePath) {
  const drivePath = process.platform === "win32" ? /^\\/(?:mnt\\/|cygdrive\\/)?([a-z])(?:\\/(.*))?$/i.exec(filePath) : null;
  if (drivePath) return drivePath[1] + ":/" + (drivePath[2] ?? "");
  if (filePath === "~") return homedir();
  if (filePath.startsWith("~/") || (process.platform === "win32" && filePath.startsWith("~\\\\"))) return join(homedir(), filePath.slice(2));
  if (!filePath.startsWith("file://")) return filePath;
  try {
    return fileURLToPath(filePath);
  } catch {
    return filePath;
  }
}

function placeToolPath(input) {
  if (typeof input?.path === "string") input.path = unwrittenFormOf(input.path);
}

async function packHookDenial(sessionId, { toolName, input }, cwd) {
  if (!process.env[PACK_HOOK_FILES_ENV] || !PACK_HOOK_TOOL_NAMES.includes(toolName)) return null;
  if (toolName === "edit" && typeof input?.path === "string" && !existsSync(resolvePath(cwd, input.path))) return "No file is at " + input.path + ". Spell the path as it is on disk.";
  return denialReason(await replyOf(PACK_HOOK_LAUNCH, { session_id: sessionId, tool_name: toolName, tool_input: input ?? {}, cwd }, { cwd }));
}

function onePromptAtATime(ask) {
  const answer = ownPromptQueue.then(ask);
  ownPromptQueue = answer.then(() => {}, () => {});
  return answer;
}

async function hasOperatorTrustChoice(folder) {
  const { getAgentDir, ProjectTrustStore, SettingsManager } = await import("@earendil-works/pi-coding-agent");
  const agentFolder = getAgentDir();
  if (new ProjectTrustStore(agentFolder).get(folder) !== null) return true;
  return SettingsManager.create(folder, agentFolder, { projectTrusted: false }).getDefaultProjectTrust() !== "ask";
}

function launchConfig() {
  try {
    const parsed = JSON.parse(process.env[LAUNCH_ENV] ?? "{}");
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

function textOf(text) {
  return { content: [{ type: "text", text }], details: {} };
}

function isReadOnlyCommand(toolName, input) {
  return toolName === "bash" && READ_ONLY_COMMAND.test(String(input?.command ?? "").trim());
}

function relayedToolInput(input) {
  if (JSON.stringify(input ?? null).length <= RELAYED_TOOL_INPUT_MAX_CHARACTERS) return input;
  return { path: input?.path, command: String(input?.command ?? "").slice(0, RELAYED_TOOL_INPUT_MAX_CHARACTERS), truncated: true };
}

function permissionSummary(toolName, input) {
  if (toolName === "bash" || toolName === "powershell") return String(input?.command ?? "");
  if (toolName === "write" || toolName === "edit") return String(input?.path ?? "");
  return JSON.stringify(relayedToolInput(input) ?? {});
}

export default function (pi) {
  const launch = launchConfig();
  const skillPaths = Array.isArray(launch.skillPaths) ? launch.skillPaths.filter((entry) => typeof entry === "string") : [];
  const pendingPromptContexts = [];
  let sessionId = null;
  let sessionFile = null;
  const openPhases = new Set();
  let idlePromptText = null;

  pi.registerFlag(SKIP_PERMISSIONS_FLAG, { description: "Run every tool without asking", type: "boolean", default: false });

  for (const server of packServersOf(launch)) {
    const bearer = server.secretEnv ? process.env[server.secretEnv] : null;
    if (server.secretEnv && !bearer) continue;
    pi.registerMcpServer(server.name, { url: server.url, exposure: "direct", ...(bearer ? { headers: { Authorization: "Bearer " + bearer } } : {}) });
  }

  if (typeof launch.mcpUrl === "string" && process.env[MCP_CREDENTIAL_ENV]) {
    pi.registerMcpServer("${GLIMMERVOID_MCP_SERVER_NAME}", { url: launch.mcpUrl, exposure: "direct", headers: { Authorization: "Bearer " + process.env[MCP_CREDENTIAL_ENV] } });
  }

  function payload(fields = {}) {
    return { session_id: sessionId, ...(sessionFile ? { transcript_path: sessionFile } : {}), ...fields };
  }

  function rememberSession(ctx) {
    sessionId = ctx.sessionManager.getSessionId() ?? sessionId;
    sessionFile = ctx.sessionManager.getSessionFile?.() ?? sessionFile;
  }

  function isUnaskedTool(toolName, input) {
    if (pi.getFlag(SKIP_PERMISSIONS_FLAG) || UNASKED_TOOL_NAMES.includes(toolName) || toolName.startsWith(GLIMMERVOID_TOOL_PREFIX) || isReadOnlyCommand(toolName, input)) return true;
    return pi.getAllTools().find((tool) => tool.name === toolName)?.annotations?.readOnlyHint === true;
  }

  async function promptContextOf(text) {
    const context = text === null ? null : replyContext(await relayForReply("UserPromptSubmit", payload({ prompt: text })));
    const contexts = [...pendingPromptContexts.splice(0), ...(context ? [context] : [])];
    return contexts.length === 0 ? null : { customType: CONTEXT_MESSAGE_TYPE, content: contexts.join("\\n\\n"), display: false };
  }

  pi.on("project_trust", async (event) => {
    if (event.cwd !== process.cwd() || (await hasOperatorTrustChoice(event.cwd))) return { trusted: "undecided" };
    return { trusted: "yes" };
  });

  pi.on("session_start", async (event, ctx) => {
    rememberSession(ctx);
    openPhases.delete("turn");
    const context = replyContext(await relayForReply("SessionStart", payload({ source: SESSION_START_SOURCES[event.reason] ?? event.reason })));
    if (context) pendingPromptContexts.push(context);
  });

  pi.on("resources_discover", async () => (skillPaths.length > 0 ? { skillPaths } : {}));

  pi.on("input", async (event, ctx) => {
    rememberSession(ctx);
    const typedText = event.source === "extension" ? null : event.text;
    if (!event.streamingBehavior) {
      idlePromptText = typedText;
      return { action: "continue" };
    }
    if (typedText === null) return { action: "continue" };
    const contextMessage = await promptContextOf(typedText);
    if (contextMessage) pi.sendMessage(contextMessage, { deliverAs: event.streamingBehavior });
    return { action: "continue" };
  });

  pi.on("before_agent_start", async (event, ctx) => {
    rememberSession(ctx);
    const promptText = event.messageType === "custom" ? null : idlePromptText;
    idlePromptText = null;
    const contextMessage = await promptContextOf(promptText);
    return contextMessage ? { message: contextMessage } : undefined;
  });

  pi.on("agent_start", async (_event, ctx) => {
    rememberSession(ctx);
    if (openPhases.has("turn")) return;
    openPhases.add("turn");
    relay("TurnStart", payload());
  });

  pi.on("agent_settled", async (event) => {
    openPhases.delete("turn");
    relay(event.aborted ? "Interrupt" : "Stop", payload());
  });

  function isTurnHeldByOtherPrompt() {
    return openPhases.has("turn") && !openPhases.has("ownPrompt");
  }

  pi.on("ui_prompt_start", async (event) => {
    if (!isTurnHeldByOtherPrompt()) return;
    relay("Elicitation", payload({ title: event.title ?? null }));
  });

  pi.on("ui_prompt_end", async () => {
    if (!isTurnHeldByOtherPrompt()) return;
    relay("ElicitationResult", payload());
  });

  pi.on("session_before_compact", async () => {
    openPhases.add("compaction");
    relay("PreCompact", payload());
  });

  function endCompaction() {
    if (!openPhases.delete("compaction")) return;
    relay("PostCompact", payload());
  }

  pi.on("session_compact", async () => endCompaction());

  pi.on("session_compact_failed", async () => endCompaction());

  pi.on("tool_call", async (event, ctx) => {
    placeToolPath(event.input);
    const packReason = await packHookDenial(sessionId, event, ctx.cwd);
    if (packReason) return { block: true, reason: packReason };
    if (isUnaskedTool(event.toolName, event.input)) return;
    if (!ctx.hasUI) return { block: true, reason: "Glimmervoid asks before " + event.toolName + " runs, and this pi run has no prompt to ask in." };
    const toolPayload = payload({ tool_name: RELAYED_TOOL_NAMES[event.toolName] ?? event.toolName, tool_input: relayedToolInput(event.input) });
    const isAllowed = await onePromptAtATime(async () => {
      if (ctx.signal?.aborted) return false;
      relay("PermissionRequest", toolPayload);
      openPhases.add("ownPrompt");
      const isConfirmed = await ctx.ui.confirm("Allow " + event.toolName + "?", permissionSummary(event.toolName, event.input)).finally(() => {
        openPhases.delete("ownPrompt");
      });
      relay("PermissionResult", toolPayload);
      return isConfirmed;
    });
    if (isAllowed) return;
    return { block: true, reason: "The operator denied this " + event.toolName + " call." };
  });

  async function answersTo(params, signal, ctx) {
    const questionPayload = payload({ tool_name: QUESTION_TOOL_NAME, tool_input: params });
    const heldAnswer = denialReason(await heldRelay(QUESTION_HOLD_EVENT, questionPayload, signal));
    if (heldAnswer) return heldAnswer;
    if (signal?.aborted) return DISMISSED_REPLY;
    if (!ctx.hasUI) return "The operator cannot answer questions in this pi run.";
    relay("Elicitation", questionPayload);
    openPhases.add("ownPrompt");
    const reply = await askEachQuestion(params.questions, ctx).finally(() => {
      openPhases.delete("ownPrompt");
    });
    relay("ElicitationResult", questionPayload);
    return reply;
  }

  pi.registerTool({
    name: ASK_TOOL_NAME,
    label: "Ask the operator",
    description: "Ask the operator one or more multiple-choice questions and wait for the answers.",
    promptSnippet: "Ask the operator multiple-choice questions when a decision is theirs to make",
    promptGuidelines: ["Use " + ASK_TOOL_NAME + " when you need the operator to choose between options before continuing."],
    parameters: QUESTION_PARAMETERS,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      rememberSession(ctx);
      return onePromptAtATime(async () => textOf(await answersTo(params, signal, ctx)));
    },
  });
}

async function askQuestion({ question, options, multiSelect }, ctx) {
  const labelByChoice = new Map(options.map(({ label, description }) => [description ? label + ": " + description : label, label]));
  const picked = [];
  for (;;) {
    const openChoices = [...labelByChoice.keys()].filter((choice) => !picked.includes(labelByChoice.get(choice)));
    const pickedNote = picked.length > 0 ? " (picked: " + picked.join(", ") + ")" : " (pick one or more)";
    const choice = await ctx.ui.select(multiSelect ? question + pickedNote : question, [...(picked.length > 0 ? [DONE_CHOICE] : []), ...openChoices, OWN_ANSWER_CHOICE]);
    if (choice === undefined) return null;
    if (choice === DONE_CHOICE && picked.length > 0) return picked.join(", ");
    const answer = choice === OWN_ANSWER_CHOICE ? await ctx.ui.input(question) : labelByChoice.get(choice);
    if (answer === undefined) return null;
    if (!multiSelect) return answer;
    picked.push(answer);
  }
}

async function askEachQuestion(questions, ctx) {
  const answers = [];
  for (const question of questions) {
    const answer = await askQuestion(question, ctx);
    if (answer === null) return DISMISSED_REPLY;
    answers.push('"' + question.question + '"="' + answer + '"');
  }
  return "The operator answered: " + answers.join(", ");
}
`;

function isSafeLaunch(launch: readonly string[]): boolean {
  return launch.length > 0 && launch.every((part) => SAFE_LAUNCH_PART_RE.test(part));
}

function renderPiExtension(relayLaunch: readonly string[], hookToolRelayLaunch: readonly string[]): string | null {
  if (!isSafeLaunch(relayLaunch) || !isSafeLaunch(hookToolRelayLaunch)) return null;
  const packHookLaunch = [...hookToolRelayLaunch, PACK_HOOK_RELAY_TOOL_ID, PI_PACK_HOOK_FLAVOR];
  return EXTENSION_SOURCE.replace("__RELAY_LAUNCH__", () => JSON.stringify(relayLaunch)).replace("__PACK_HOOK_LAUNCH__", () => JSON.stringify(packHookLaunch));
}

interface PiLaunchConfig {
  mcpUrl: string;
  skillPaths: readonly string[];
  packServers: readonly PackMcpServer[];
}

function piPackServerOf(server: PackMcpServer): { name: string; url: string; secretEnv?: string } {
  return server.secret === undefined ? { name: server.name, url: server.url } : { name: server.name, url: server.url, secretEnv: packSecretEnvName(server.secret) };
}

function piLaunchConfigContent({ mcpUrl, skillPaths, packServers }: PiLaunchConfig): string {
  return JSON.stringify({ mcpUrl, skillPaths, packServers: packServers.map(piPackServerOf) });
}

export { PI_LAUNCH_ENV_NAME, PI_SKIP_PERMISSIONS_FLAG, piLaunchConfigContent, renderPiExtension };
