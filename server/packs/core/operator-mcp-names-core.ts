type OperatorMcpServerNames = Readonly<Record<'claude-code' | 'codex' | 'pi', ReadonlySet<string>>>;
const NO_OPERATOR_MCP_SERVER_NAMES: OperatorMcpServerNames = Object.freeze({ 'claude-code': new Set<string>(), codex: new Set<string>(), pi: new Set<string>() });

function isKeptByOperator(agentId: string, serverName: string, operatorNames: OperatorMcpServerNames): boolean {
  if (agentId === 'codex') return operatorNames.codex.has(serverName);
  return agentId === 'pi' && [...operatorNames.pi].some((operatorName) => operatorName.replaceAll('-', '_') === serverName.replaceAll('-', '_'));
}

function serverClashNotes(serverName: string, operatorNames: OperatorMcpServerNames): string[] {
  const replacedNote = operatorNames['claude-code'].has(serverName) ? [`Replaces your own ${serverName} server in Claude Code sessions`] : [];
  const codexNote = isKeptByOperator('codex', serverName, operatorNames) ? [`Codex sessions keep your own ${serverName} server, so they leave this one out`] : [];
  const piNote = isKeptByOperator('pi', serverName, operatorNames) ? [`pi sessions keep your own ${serverName} server, so they leave this one out`] : [];
  return [...replacedNote, ...codexNote, ...piNote];
}

export { NO_OPERATOR_MCP_SERVER_NAMES, isKeptByOperator, serverClashNotes };
export type { OperatorMcpServerNames };
