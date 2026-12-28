import { For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { SettingsWorkflowRuleToggle } from './SettingsWorkflowRuleToggle.tsx';
import { settingsPayload } from './settings-panel-state.ts';
import { workflowRuleSummaryLines, workflowRuleToggleRows } from './settings-view-core.ts';

export function SettingsWorkflowRules(): JSX.Element {
  const rules = workflowRuleToggleRows(settingsPayload.workflows);
  return (
    <Show
      when={rules.length > 0}
      fallback={<For each={workflowRuleSummaryLines(settingsPayload.workflows)}>{(line) => <div class="settings-readonly">{line}</div>}</For>}
    >
      <For each={rules}>{(rule) => <SettingsWorkflowRuleToggle rule={rule} />}</For>
    </Show>
  );
}
