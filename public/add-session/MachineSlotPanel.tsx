import { Match, Show, Switch } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { WakeButton, WakeStatusLine } from '../machines/WakeControl.tsx';
import { ActionStatusLine } from '../ui/ActionStatusLine.tsx';
import { Listbox } from '../ui/Listbox.tsx';
import { CONNECTING_TEXT } from './machine-slot-core.ts';
import type { MachineSlotOption, MachineSlotPanelView } from './machine-slot-core.ts';

interface MachineSlotPanelProps {
  panel: MachineSlotPanelView | null;
  onPick: (machineId: string | null) => void;
  onEscape?: () => void;
  listRef: (element: HTMLElement) => void;
}

export function MachineSlotPanel(props: MachineSlotPanelProps): JSX.Element {
  const listPanel = () => (props.panel?.kind === 'list' ? props.panel : undefined);
  const awayPanel = () => (props.panel?.kind === 'away' ? props.panel : undefined);
  return (
    <Switch>
      <Match when={listPanel()}>
        {(panel) => (
          <div class="add-session-pick" data-slot="machine">
            <div class="add-session-top">
              <p class="add-session-slot-title">Machines</p>
              <input class="dialog-input add-session-find" type="text" tabindex={-1} aria-label="Find a machine" readonly />
            </div>
            <Listbox<MachineSlotOption>
              ref={props.listRef}
              class="add-session-list"
              label="Machines"
              options={panel().options}
              optionKey={(option) => option.key}
              optionText={(option) => option.label}
              optionClass={() => 'add-session-row'}
              renderOption={(option) => (
                <>
                  <span class="add-session-row-name">{option.label}</span>
                  <span class="add-session-row-meta" hidden={option.noteText === null}>{option.noteText}</span>
                </>
              )}
              pickedKeys={[panel().pickedKey]}
              onPick={(option) => props.onPick(option.machineId)}
              onEscape={props.onEscape}
            />
          </div>
        )}
      </Match>
      <Match when={awayPanel()}>
        {(panel) => (
          <div class="add-session-pick" data-slot="machine">
            <div class="add-session-list gap-2 p-3">
              <ActionStatusLine tone={panel().tone} text={panel().stateText} class="dialog-hint text-meta text-text-muted" />
              <Show when={panel().reasonText}>{(reasonText) => <p class="dialog-hint">{reasonText()}</p>}</Show>
              <Show when={panel().wakeable}>
                {(machine) => (
                  <>
                    <WakeStatusLine machine={machine()} class="dialog-hint" />
                    <p class="dialog-hint">{CONNECTING_TEXT}</p>
                    <div><WakeButton machine={machine()} /></div>
                  </>
                )}
              </Show>
            </div>
          </div>
        )}
      </Match>
    </Switch>
  );
}
