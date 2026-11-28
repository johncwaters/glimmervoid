import './settings-accounts.css';

import { For } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { accountColourOf } from '../agent-account-colour.ts';
import { agentAccountsOf, CONNECTABLE_AGENT_NAMES } from '../agent-logins.ts';
import { SettingsAccountCard } from './SettingsAccountCard.tsx';
import { agentAccountCardsOf } from './settings-accounts-core.ts';
import { agentAccountsStatus, readAccountPlanLimits } from './settings-panel-bridge.ts';

export function SettingsAccounts(): JSX.Element {
  const cards = agentAccountCardsOf({ 'claude-code': agentAccountsOf('claude-code'), codex: agentAccountsOf('codex') }, CONNECTABLE_AGENT_NAMES, readAccountPlanLimits, accountColourOf);
  return (
    <>
      <div class="settings-accounts-groups">
        <For each={cards}>{(card) => <SettingsAccountCard card={card} />}</For>
      </div>
      {agentAccountsStatus.element}
    </>
  );
}
