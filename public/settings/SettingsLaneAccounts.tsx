import { For } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { LANE_ACCOUNT_AGENT_ID, LaneAccountLane } from '#shared/contracts/agent-accounts.ts';
import { accountColourOf } from '../agent-account-colour.ts';
import { agentAccountsOf } from '../agent-logins.ts';
import { SettingsLaneAccountRow } from './SettingsLaneAccountRow.tsx';
import { laneAccountRowsOf } from './settings-accounts-core.ts';
import { laneAccountsStatus } from './settings-panel-bridge.ts';

export function SettingsLaneAccounts(): JSX.Element {
  const rows = laneAccountRowsOf(LaneAccountLane.options, agentAccountsOf(LANE_ACCOUNT_AGENT_ID), accountColourOf);
  return (
    <>
      <For each={rows}>{(row) => <SettingsLaneAccountRow row={row} />}</For>
      {laneAccountsStatus.element}
    </>
  );
}
