import { z } from 'zod';

export const AGENT_ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
export const AGENT_ID_SHAPE_MESSAGE = 'an agent id of 2 to 32 characters of lowercase letters, digits and dashes, starting with a letter';

const AGENT_COMMAND_BASENAME_RE = /^[A-Za-z0-9._+-]+$/;
const AGENT_COMMAND_ABSOLUTE_RE = /^(?:\/|[A-Za-z]:[\\/])[A-Za-z0-9._+\-\\/]*[A-Za-z0-9._+-]$/;
const AGENT_COMMAND_SHAPE_MESSAGE = 'a bare command name or an absolute path, built only from letters, digits, dot, underscore, plus, dash and path separators';

function isSpawnableCommand(command: string): boolean {
  if (command === '.' || command === '..' || command.startsWith('-')) return false;
  if (AGENT_COMMAND_BASENAME_RE.test(command)) return true;
  return AGENT_COMMAND_ABSOLUTE_RE.test(command);
}

export const AgentCliDeclaration = z.object({
  id: z.string().regex(AGENT_ID_RE, { error: `id must be ${AGENT_ID_SHAPE_MESSAGE}` }).describe('The agent id sessions and pickers use; an id a built-in agent holds is ignored'),
  label: z.string().min(1).max(60).describe('The agent name shown in the add-session picker'),
  command: z.string().min(1).refine(isSpawnableCommand, { error: `command must be ${AGENT_COMMAND_SHAPE_MESSAGE}` }).describe('The agent CLI, a bare command found on PATH or an absolute path'),
  args: z.array(z.string()).default([]).describe('Arguments passed before the first prompt, which goes last'),
  idleTitle: z.string().optional().describe('The terminal title the CLI shows while it waits for input'),
  busyTitle: z.string().optional().describe('The terminal title the CLI shows while it works'),
  homeEnvName: z.string().regex(/^[A-Z_][A-Z0-9_]*$/, { error: 'homeEnvName must be an environment variable name in capital letters, digits and underscores' }).optional()
    .describe('The environment variable that points the CLI at a login folder, so it can run under an agent account'),
});
export type AgentCliDeclaration = z.infer<typeof AgentCliDeclaration>;

export const AgentCliDeclarations = z.array(AgentCliDeclaration).superRefine((declarations, context) => {
  const claimedIds = new Set<string>();
  declarations.forEach((declaration, index) => {
    if (claimedIds.has(declaration.id)) context.addIssue({ code: 'custom', path: [index, 'id'], message: `the id '${declaration.id}' is declared more than once` });
    claimedIds.add(declaration.id);
  });
});
