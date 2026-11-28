import type { JSX } from '@solidjs/web';
import { Select } from '../ui/Select.tsx';
import type { laneAccountRowsOf } from './settings-accounts-core.ts';
import { chooseLaneAccount } from './settings-panel-bridge.ts';

interface SettingsLaneAccountRowProps {
  row: ReturnType<typeof laneAccountRowsOf>[number];
}

export function SettingsLaneAccountRow(props: SettingsLaneAccountRowProps): JSX.Element {
  return (
    <div class="settings-background-job">
      <div class="settings-background-job-body">
        <label class="settings-background-job-title" for={props.row.selectId}>{props.row.title}</label>
        <div class="settings-background-job-text">{props.row.description}</div>
      </div>
      <div class="settings-background-job-choice">
        <Select id={props.row.selectId} options={props.row.options} value={props.row.chosenValue} onChange={(value) => { void chooseLaneAccount(props.row.lane, value); }} />
        <div class="settings-background-job-bills">
          <span class="settings-accounts-swatch" ref={(element) => { element.style.background = props.row.swatchColor; }} />
          {props.row.billsText}
        </div>
      </div>
    </div>
  );
}
