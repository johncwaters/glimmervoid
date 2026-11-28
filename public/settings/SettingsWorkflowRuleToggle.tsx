import type { JSX } from '@solidjs/web';
import { createActionStatus } from '../action-status.ts';
import { Checkbox } from '../ui/Checkbox.tsx';
import { readWorkflowRulesUiState, saveWorkflowRuleToggle } from './settings-panel-bridge.ts';
import { workflowRuleStatusOf } from './settings-view-core.ts';
import type { WorkflowRuleToggleRow } from './settings-view-core.ts';

export function SettingsWorkflowRuleToggle(props: { rule: WorkflowRuleToggleRow }): JSX.Element {
  const ruleStatus = workflowRuleStatusOf(readWorkflowRulesUiState(), props.rule.id);
  const status = createActionStatus('settings-workflow-rule-status');
  if (ruleStatus.tone) status.show(ruleStatus.tone, ruleStatus.text);
  return (
    <div class="settings-view-toggle-wrap">
      <Checkbox
        label={<><span class="settings-view-toggle-state">{props.rule.stateText}</span><span class="settings-readonly">{props.rule.lineText}</span></>}
        checked={props.rule.isEnabled}
        disabled={ruleStatus.isPending}
        accessibleName={props.rule.accessibleName}
        onChange={(checked) => { void saveWorkflowRuleToggle(props.rule, checked); }}
      />
      {status.element}
    </div>
  );
}
