import { For } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { openAgentAccountDialog } from '../dialogs.ts';
import { paintAgentMark } from '../session-card/agent-mark.ts';
import { Button } from '../ui/Button.tsx';
import { SettingsAccountRow } from './SettingsAccountRow.tsx';
import type { agentAccountCardsOf } from './settings-accounts-core.ts';

interface SettingsAccountCardProps {
  card: ReturnType<typeof agentAccountCardsOf>[number];
}

export function SettingsAccountCard(props: SettingsAccountCardProps): JSX.Element {
  return (
    <section class="settings-accounts-card">
      <div class="settings-accounts-card-head">
        <h3 class="settings-accounts-card-title">
          <span class="agent-mark" aria-hidden="true" ref={(element) => paintAgentMark(element, props.card.agent, props.card.agentLabel)} />
          {props.card.agentLabel}
        </h3>
        <Button variant="primary" size="small" label="Add account" action="add-agent-account" onClick={() => openAgentAccountDialog(props.card.agent)} />
      </div>
      <For each={props.card.rows}>{(row) => <SettingsAccountRow agent={props.card.agent} agentLabel={props.card.agentLabel} row={row} />}</For>
    </section>
  );
}
