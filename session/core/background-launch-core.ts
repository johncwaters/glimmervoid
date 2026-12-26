import { isRecord } from '../../shared/coerce.ts';
import type { HookPayload } from '../../shared/contracts/index.ts';
import { isServiceShellLaunch } from './agent-tracker.ts';

interface LaunchedBackgroundTask {
  taskId: string;
  isService: boolean;
}

function isNotifiedToSubagentOnly(payload: HookPayload): boolean {
  return typeof payload.agent_id === 'string' && payload.agent_id !== '';
}

function launchedBackgroundTask(payload: HookPayload): LaunchedBackgroundTask | null {
  if (isNotifiedToSubagentOnly(payload)) return null;
  const toolResponse = payload.tool_response;
  if (!isRecord(toolResponse)) return null;
  const backgroundTaskId = toolResponse.backgroundTaskId;
  if (typeof backgroundTaskId !== 'string' || !backgroundTaskId) return null;
  const toolInput = isRecord(payload.tool_input) ? payload.tool_input : null;
  return { taskId: backgroundTaskId, isService: isServiceShellLaunch({ command: toolInput?.command, description: toolInput?.description }) };
}

export { launchedBackgroundTask };
export type { LaunchedBackgroundTask };
