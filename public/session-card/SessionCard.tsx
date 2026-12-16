import type { JSX } from '@solidjs/web';
import { STATES } from '#shared/states.ts';
import { setSelectedId } from '../review/selection.ts';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { openSwitchAccountDialog } from './card-account.ts';
import type { CardOptions } from './card-options-core.ts';
import { findSessionUi } from './card-registry.ts';
import { beginRename, beginTitleEdit } from './card-titles.ts';
import { runSessionMenuAction, sessionMenuEntriesOf } from './session-menu.ts';
import { nextWakeTextOf, openSessionWakes } from './session-wakes.ts';
import { AgentMark } from './AgentMark.tsx';
import { mountSessionAccount } from './SessionAccount.tsx';
import { mountSessionMenu } from './SessionMenu.tsx';
import { mountSessionName } from './SessionName.tsx';
import { mountTaskTitle } from './TaskTitle.tsx';
import { mountWakeChip } from './WakeChip.tsx';

export type { CardOptions };

interface SessionCardRefs {
  header: HTMLDivElement;
  nameHost: HTMLSpanElement;
  titleHost: HTMLSpanElement;
  tags: HTMLDivElement;
  wakeChipSlot: HTMLSpanElement;
  accountSlot: HTMLSpanElement;
  actions: HTMLDivElement;
  termWrap: HTMLDivElement;
}

const headerByCard = new WeakMap<HTMLElement, HTMLElement>();
const ownershipByCard = new WeakMap<HTMLElement, ReturnType<typeof createSyncedSignal<string | null>>>();
const agentByCard = new WeakMap<HTMLElement, ReturnType<typeof createSyncedSignal<string | null>>>();

export function setSessionSaneYolo(sessionId: unknown, saneYolo: boolean): void {
  const ui = findSessionUi(sessionId);
  if (!ui) return;
  if (saneYolo) ui.card.dataset.saneYolo = '';
  if (!saneYolo) delete ui.card.dataset.saneYolo;
}

export function queryCardPart(card: HTMLElement, selector: string): HTMLElement | null {
  return card.querySelector<HTMLElement>(selector) ?? headerByCard.get(card)?.querySelector<HTMLElement>(selector) ?? null;
}

export function paintCardOwnership(card: HTMLElement, ownershipText: string | null): void {
  const ownership = ownershipByCard.get(card);
  if (!ownership || ownership.peek() === ownershipText) return;
  ownership.update(ownershipText);
}

export function paintCardAgentMark(card: HTMLElement, agentId: string | null): void {
  const agent = agentByCard.get(card);
  if (!agent || agent.peek() === agentId) return;
  agent.update(agentId);
}

function SessionCard(props: {
  sessionId: string;
  agentId: string | null;
  ownershipText: string | null;
  refs: Partial<SessionCardRefs>;
}): JSX.Element {
  return (
    <>
      <div class="session-card-header" ref={(element) => { props.refs.header = element; }}>
        <AgentMark class="session-agent-mark" agentId={props.agentId} />
        <span class="session-title-host" ref={(element) => { props.refs.nameHost = element; }} />
        <span class="session-title-host" ref={(element) => { props.refs.titleHost = element; }} />
        <span class="session-ownership" hidden={props.ownershipText === null}>{props.ownershipText ?? ''}</span>
        <div class="session-card-tags" ref={(element) => { props.refs.tags = element; }}>
          <span class="session-wake-chip-slot" data-wake-chip-for={props.sessionId} ref={(element) => { props.refs.wakeChipSlot = element; }} />
          <span class="session-account-slot" ref={(element) => { props.refs.accountSlot = element; }} />
        </div>
        <div class="session-actions" ref={(element) => { props.refs.actions = element; }} />
      </div>
      <div class="terminal-wrap" ref={(element) => { props.refs.termWrap = element; }} />
    </>
  );
}

export function buildCardDOM(sessionId: string, sessionName: string, initialState: string, options: CardOptions = {}) {
  const state = initialState || STATES.INITIALIZING;
  const ownership = createSyncedSignal<string | null>(null);
  const agent = createSyncedSignal<string | null>(null);
  const card = (<div class="session-card" />) as HTMLDivElement;
  card.dataset.id = sessionId;
  card.dataset.session = sessionName;
  card.dataset.state = state;
  if (options.skipPerms) card.dataset.skipPerms = '';
  if (options.saneYolo) card.dataset.saneYolo = '';
  if (options.worktree) card.dataset.worktree = '';
  if (options.workspace) card.dataset.workspace = '';
  if (options.ephemeral) card.dataset.ephemeral = '';
  if (options.accountId) card.dataset.accountId = options.accountId;
  if (options.path) card.dataset.path = String(options.path);

  const refs: Partial<SessionCardRefs> = {};
  const disposeCard = mountIsland(
    card,
    () => <SessionCard sessionId={sessionId} agentId={agent.read()} ownershipText={ownership.read()} refs={refs} />,
    { lifecycleHost: document.body },
  );
  const mounted = refs as SessionCardRefs;
  headerByCard.set(card, mounted.header);
  ownershipByCard.set(card, ownership);
  agentByCard.set(card, agent);

  const nameField = mountSessionName(mounted.nameHost, sessionName, {
    className: 'session-name',
    onSelect: () => setSelectedId(sessionId),
    beginEdit: () => beginRename(sessionId, { returnsFocusToTerminal: true }),
  });
  const titleField = mountTaskTitle(mounted.titleHost, options.taskTitle ?? null, {
    className: 'session-task-title',
    beginEdit: () => beginTitleEdit(sessionId),
  });
  const menu = mountSessionMenu(mounted.actions, {
    readEntries: () => sessionMenuEntriesOf(sessionId),
    run: (action) => runSessionMenuAction(sessionId, action),
  });
  const closeWakeChip = mountWakeChip(mounted.wakeChipSlot, {
    readNextWakeText: () => nextWakeTextOf(sessionId),
    openWakes: () => openSessionWakes(sessionId),
  });
  const account = mountSessionAccount(mounted.accountSlot, () => openSwitchAccountDialog(sessionId));

  const closeHeaderIslands = () => {
    nameField.close();
    titleField.close();
    closeWakeChip();
    account.unmount();
    menu.unmount();
    disposeCard();
  };

  return {
    card,
    nameEl: mounted.nameHost,
    nameField,
    titleField,
    menu,
    account,
    closeHeaderIslands,
    tags: mounted.tags,
    termWrap: mounted.termWrap,
  };
}
