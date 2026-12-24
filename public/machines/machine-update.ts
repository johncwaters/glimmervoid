import { loadInstalledAgents, remoteSetupFailureText } from '../dialogs.ts';
import startRemoteSetupAction from '../state/actions/start-remote-setup.ts';
import type { ActionStatusTone } from '../ui/ActionStatusLine.tsx';

export interface UpdateStatus {
  tone: ActionStatusTone;
  text: string;
}

export async function startMachineUpdate(machineId: string): Promise<UpdateStatus> {
  const list = await loadInstalledAgents();
  if (list.kind === 'failed') return { tone: 'error', text: list.text };
  const agent = list.kind === 'loaded' ? list.agents[0] : undefined;
  if (agent === undefined) return { tone: 'error', text: 'Install Claude Code or Codex on this machine first.' };
  const outcome = await startRemoteSetupAction({ agent: agent.id, machineId, describeFailure: remoteSetupFailureText });
  if (!outcome.ok) return { tone: 'error', text: remoteSetupFailureText(outcome) };
  return { tone: 'ok', text: 'The update session is in the sidebar.' };
}
