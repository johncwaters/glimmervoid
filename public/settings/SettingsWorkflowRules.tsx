import { For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { SettingsReadoutLines } from './SettingsReadoutLines.tsx';
import { SettingsWorkflowRuleToggle } from './SettingsWorkflowRuleToggle.tsx';
import { settingsPayload } from './settings-panel-state.ts';
import { workflowRuleSummaryLines, workflowRuleToggleRows } from './settings-view-core.ts';

export function SettingsWorkflowRules(): JSX.Element {
  const rules = workflowRuleToggleRows(settingsPayload.workflows);
  return (
    <Show when={rules.length > 0} fallback={<SettingsReadoutLines title="Rules" lines={workflowRuleSummaryLines(settingsPayload.workflows)} />}>
      <div class="settings-section-title">Rules</div>
      <For each={rules}>{(rule) => <SettingsWorkflowRuleToggle rule={rule} />}</For>
    </Show>
  );
}
