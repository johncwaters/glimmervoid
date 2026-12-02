import { For, Show, createSignal } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { ConnectableAgent } from '#shared/contracts/control-messages.ts';
import { ActionStatusLine } from '../ui/ActionStatusLine.tsx';
import { Button } from '../ui/Button.tsx';
import { Radio } from '../ui/Checkbox.tsx';
import { Field } from '../ui/Field.tsx';
import { mountIsland } from '../ui/island.ts';
import type { createSyncedSignal } from '../ui/store-signal.ts';

type SyncedSignal<Value> = ReturnType<typeof createSyncedSignal<Value>>;

export interface InstalledAgent {
  id: ConnectableAgent;
  label: string;
}

export type InstalledAgentList =
  | { kind: 'loading' }
  | { kind: 'failed'; text: string }
  | { kind: 'loaded'; agents: readonly InstalledAgent[] };

interface RemoteSetupDialogProps {
  titleId: string;
  agentList: SyncedSignal<InstalledAgentList>;
  start: (agent: ConnectableAgent) => Promise<string | null>;
  close: () => void;
}

const CHECKING_AGENTS_TEXT = 'Checking which agents are installed.';
const STARTING_SETUP_TEXT = 'Starting the setup session.';

function RemoteSetupDialog(props: RemoteSetupDialogProps): JSX.Element {
  const [pickedAgent, setPickedAgent] = createSignal<ConnectableAgent | null>(null);
  const [isStarting, setIsStarting] = createSignal(false);
  const [startFailureText, setStartFailureText] = createSignal('');
  const agentList = () => props.agentList.read();
  const installedAgents = (): readonly InstalledAgent[] => {
    const list = agentList();
    return list.kind === 'loaded' ? list.agents : [];
  };
  const chosenAgent = (): ConnectableAgent | null => {
    const agents = installedAgents();
    const picked = pickedAgent();
    return agents.some((agent) => agent.id === picked) ? picked : agents[0]?.id ?? null;
  };
  const hasNoInstalledAgent = () => agentList().kind === 'loaded' && installedAgents().length === 0;
  const statusText = (): string => {
    if (isStarting()) return STARTING_SETUP_TEXT;
    if (startFailureText()) return startFailureText();
    const list = agentList();
    if (list.kind === 'loading') return CHECKING_AGENTS_TEXT;
    return list.kind === 'failed' ? list.text : '';
  };
  const statusTone = () => (isStarting() || agentList().kind === 'loading' ? 'busy' : (statusText() ? 'error' : null));

  const startSetup = async (): Promise<void> => {
    const agent = chosenAgent();
    if (agent === null || isStarting()) return;
    setIsStarting(true);
    setStartFailureText('');
    const failureText = await props.start(agent);
    setIsStarting(false);
    if (failureText === null) {
      props.close();
      return;
    }
    setStartFailureText(failureText);
  };

  return (
    <>
      <h3 class="dialog-title" id={props.titleId}>Set up a remote host</h3>
      <p class="dialog-hint">The setup session uses your ssh keys. It runs commands on the remote host over ssh and asks before each one. Glimmervoid deletes its working folder when the session ends.</p>
      <Field label="Agent">
        <div class="hooks-type-row remote-setup-agents" role="radiogroup">
          <For each={installedAgents()} keyed={(agent) => agent.id}>
            {(agent) => (
              <Radio
                name="remote-setup-agent"
                value={agent().id}
                label={agent().label}
                checked={agent().id === chosenAgent()}
                onSelect={() => setPickedAgent(agent().id)}
              />
            )}
          </For>
          <Show when={hasNoInstalledAgent()}>
            <span>Install Claude Code or Codex on this machine first.</span>
          </Show>
        </div>
      </Field>
      <div class="dialog-actions">
        <div class="dialog-action-status-slot">
          <ActionStatusLine tone={statusTone()} text={statusText()} class="dialog-action-status" />
        </div>
        <Button variant="secondary" label="Cancel" action="cancel-remote-setup" onClick={() => props.close()} />
        <Button variant="primary" label="Start setup" action="start-remote-setup" disabled={isStarting() || chosenAgent() === null} onClick={() => { void startSetup(); }} />
      </div>
    </>
  );
}

export function mountRemoteSetupDialog(host: HTMLElement, props: RemoteSetupDialogProps): void {
  mountIsland(host, () => <RemoteSetupDialog {...props} />);
}
