import type { BUILTIN_AGENT_IDS } from '../../shared/contracts/config.ts';
import { GLIMMERVOID_MCP_SERVER_NAME } from '../../shared/contracts/pack.ts';
import type { PackMcpServer } from '../../shared/contracts/pack.ts';
import { MCP_CREDENTIAL_ENV, packSecretEnvName } from '../../server/core/mcp-env-core.ts';
import { mcpCredentialFor } from './credentials.ts';

const MCP_URL_ENV = 'GLIMMERVOID_MCP_URL';
const MCP_SERVER_NAME = GLIMMERVOID_MCP_SERVER_NAME;
const MCP_TOOL_TIMEOUT_SECONDS = 600;
const CODEX_TOOL_INPUT_SCHEMA_MAX_BYTES = 16384;

interface McpLaunchInput {
  agentId: string;
  listenerPort: number | null;
  sessionId: string;
  agentToken: string | null;
  packServers: readonly PackMcpServer[];
}

interface McpLaunch {
  args: string[];
  env: Record<string, string>;
}

const NO_MCP_LAUNCH: McpLaunch = Object.freeze({ args: [], env: {} });

function mcpUrl(listenerPort: number): string {
  return `http://127.0.0.1:${listenerPort}/mcp`;
}

function claudeMcpArgs(glimmervoidUrl: string | null, packServers: readonly PackMcpServer[]): string[] {
  const packEntries = Object.fromEntries(packServers.map((server) => [server.name, { type: 'http', url: server.url, ...packHeaders(server) }]));
  if (glimmervoidUrl === null) return ['--mcp-config', JSON.stringify({ mcpServers: packEntries })];
  const glimmervoidEntry = { type: 'http', url: glimmervoidUrl, headers: bearerHeaders(MCP_CREDENTIAL_ENV), timeout: MCP_TOOL_TIMEOUT_SECONDS * 1000 };
  return ['--mcp-config', JSON.stringify({ mcpServers: { ...packEntries, [MCP_SERVER_NAME]: glimmervoidEntry } }), '--allowedTools', `mcp__${MCP_SERVER_NAME}`];
}

function codexPackServerArgs(server: PackMcpServer): string[] {
  const urlArgs = ['-c', `mcp_servers.${server.name}.url=${JSON.stringify(server.url)}`];
  if (server.secret === undefined) return urlArgs;
  return [...urlArgs, '-c', `mcp_servers.${server.name}.bearer_token_env_var=${JSON.stringify(packSecretEnvName(server.secret))}`];
}

function codexMcpArgs(glimmervoidUrl: string | null, packServers: readonly PackMcpServer[]): string[] {
  const packArgs = packServers.flatMap(codexPackServerArgs);
  if (glimmervoidUrl === null) return packArgs;
  const settings = [
    `url=${JSON.stringify(glimmervoidUrl)}`,
    `bearer_token_env_var=${JSON.stringify(MCP_CREDENTIAL_ENV)}`,
    'default_tools_approval_mode="approve"',
    `tool_timeout_sec=${MCP_TOOL_TIMEOUT_SECONDS}`,
    `tool_input_schema_max_bytes=${CODEX_TOOL_INPUT_SCHEMA_MAX_BYTES}`,
  ];
  return [...packArgs, ...settings.flatMap((setting) => ['-c', `mcp_servers.${MCP_SERVER_NAME}.${setting}`])];
}

function credentialOnly(): string[] {
  return [];
}

type BuiltinAgentId = (typeof BUILTIN_AGENT_IDS)[number];

const ARGS_BY_AGENT: Readonly<Partial<Record<BuiltinAgentId, (glimmervoidUrl: string | null, packServers: readonly PackMcpServer[]) => string[]>>> = Object.freeze({
  'claude-code': claudeMcpArgs,
  codex: codexMcpArgs,
  antigravity: credentialOnly,
  pi: credentialOnly,
});

function bearerHeaders(envName: string): Record<string, string> {
  return { Authorization: `Bearer \${${envName}}` };
}

function packHeaders(server: PackMcpServer): { headers?: Record<string, string> } {
  return server.secret === undefined ? {} : { headers: bearerHeaders(packSecretEnvName(server.secret)) };
}

const PACK_SERVER_AGENT_IDS: ReadonlySet<string> = new Set(['claude-code', 'codex', 'antigravity', 'pi']);

function rendersPackServers(agentId: string): boolean {
  return PACK_SERVER_AGENT_IDS.has(agentId);
}

function isBuiltinWithMcpArgs(agentId: string): agentId is keyof typeof ARGS_BY_AGENT {
  return Object.hasOwn(ARGS_BY_AGENT, agentId);
}

function mcpLaunchFor({ agentId, listenerPort, sessionId, agentToken, packServers }: McpLaunchInput): McpLaunch {
  const buildArgs = isBuiltinWithMcpArgs(agentId) ? ARGS_BY_AGENT[agentId] : undefined;
  if (!buildArgs) return NO_MCP_LAUNCH;
  const hasGlimmervoidServer = listenerPort !== null && listenerPort > 0 && agentToken !== null && agentToken !== '';
  if (!hasGlimmervoidServer && packServers.length === 0) return NO_MCP_LAUNCH;
  return {
    args: buildArgs(hasGlimmervoidServer ? mcpUrl(listenerPort) : null, packServers),
    env: hasGlimmervoidServer ? { [MCP_CREDENTIAL_ENV]: mcpCredentialFor(sessionId, agentToken) } : {},
  };
}

export { MCP_CREDENTIAL_ENV, MCP_TOOL_TIMEOUT_SECONDS, MCP_URL_ENV, mcpLaunchFor, packSecretEnvName, rendersPackServers };
