import { For, createMemo, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { SettingsSetting } from '#shared/settings/registry.ts';
import { DEFAULT_AGENT_ID } from '../session-card/agent-core.ts';
import { paintAgentMark } from '../session-card/agent-mark.ts';
import { listAddSessionAgents } from '../state/actions/add-session.ts';
import { Switch } from '../ui/Switch.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { commitSetting } from './settings-save.ts';
import { storedValue } from './settings-panel-state.ts';
import { reassertOnRefresh } from './settings-field-sync.ts';
import { agentVisibilityDisplayOf, listValue, nextHiddenAgentIds } from './settings-view-core.ts';
import type { ListedAgent } from './settings-view-core.ts';

let lastListedAgents: readonly ListedAgent[] = [];

async function requestListedAgents(): Promise<readonly ListedAgent[]> {
  const message = await listAddSessionAgents(false);
  if (message.type !== 'agents-listed') throw new Error('the agent list did not arrive');
  lastListedAgents = message.agents.map(({ id, label, resolvable }) => ({ id, label, resolvable }));
  return lastListedAgents;
}

export function SettingsAgentVisibilityControl(props: { setting: SettingsSetting; version: () => number }): JSX.Element {
  const agentList = createSyncedSignal<{ state: 'loading' | 'loaded' | 'error'; agents: readonly ListedAgent[] }>({ state: 'loading', agents: lastListedAgents });
  onSettled(() => {
    requestListedAgents()
      .then((agents) => agentList.update({ state: 'loaded', agents }))
      .catch(() => agentList.update((previous) => ({ state: 'error', agents: previous.agents })));
  });
  const hiddenIds = createMemo(() => {
    props.version();
    return listValue(storedValue(props.setting));
  });
  const display = createMemo(() => agentVisibilityDisplayOf(props.setting.id, hiddenIds(), agentList.read().state, agentList.read().agents, DEFAULT_AGENT_ID));
  let list: HTMLUListElement | undefined;
  reassertOnRefresh(() => ({ version: props.version(), value: display().items }), (items) => {
    for (const item of items) {
      const input = list?.querySelector<HTMLInputElement>(`input[aria-labelledby="${CSS.escape(item.labelId)}"]`);
      if (input) input.checked = item.isChecked;
    }
  });
  return (
    <div class="settings-view-agent-visibility">
      <ul class="settings-view-agent-visibility-list" aria-labelledby={props.setting.id} ref={(element) => { list = element; }}>
        <For each={display().items} keyed={(item) => item.id}>
          {(item) => (
            <li class="settings-view-agent-visibility-item">
              <span class="agent-mark" aria-hidden="true" ref={(element) => paintAgentMark(element, item().id, item().label)} />
              <span class="settings-view-agent-visibility-label" id={item().labelId}>{item().label}</span>
              <Switch labelledBy={item().labelId} checked={item().isChecked} disabled={item().isDisabled} onChange={(checked) => commitSetting(props.setting, nextHiddenAgentIds(hiddenIds(), item().id, checked))} />
            </li>
          )}
        </For>
      </ul>
      <span class="settings-view-list-hint">{display().noteText}</span>
    </div>
  );
}
