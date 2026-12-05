import { For, Show, createEffect, createMemo, createUniqueId } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { StatusIcon } from '#shared/state-icons.ts';
import { createChatActivity } from '../chat/chat-activity.ts';
import type { ActivityBeat, ChatPhase } from '../chat/chat-activity-core.ts';
import { paintStatusIcon } from '../status-icon.ts';
import { CLOSE_ICON_PATH, createLineIcon } from '../svg-dom.ts';
import { ActionMenu } from '../ui/ActionMenu.tsx';
import { Button } from '../ui/Button.tsx';
import { Pressable } from '../ui/Pressable.tsx';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import {
  CLOSE_INSPECTOR_TEXT,
  FLAG_ICON_PATH,
  MENU_TEXT,
  MESSAGE_TEXT,
  PICK_AGENT_TEXT,
  SET_AGENT_TEXT,
  inspectorDisplayOf,
  messageLineOf,
  parseChatCardAnswer,
  stringDetailOf,
} from './inspector-core.ts';
import type { AgentRef, InspectorFacts, InspectorMenuKind, InspectorRefusal, InspectorView } from './inspector-core.ts';

export interface InspectorModel {
  view: InspectorView;
  facts: InspectorFacts;
  waitsElement: HTMLElement | null;
}

interface InspectorActions {
  select(agentId: string): void;
  close(): void;
  message(sessionId: string, name: string): void;
  restart(sessionId: string): void;
  switchAccount(sessionId: string): void;
  pickAgent(sessionId: string): void;
  closeBranch(sessionId: string): Promise<string | null>;
  openRepo(repoDir: string | null): void;
  answer(sessionId: string, cardId: string, action: string, value: string): void;
}

export interface InspectorHandle {
  element: HTMLElement;
  paint(model: InspectorModel | null): void;
  closeMenu(): void;
}

interface InspectorProps {
  model: InspectorModel | null;
  isMenuOpen: boolean;
  refusal: InspectorRefusal | null;
  actions: InspectorActions;
  onMenuOpenChange: (isOpen: boolean) => void;
  onRefusalChange: (refusal: InspectorRefusal | null) => void;
}

function StatusGlyph(props: { icon: StatusIcon }): JSX.Element {
  let glyphNode: HTMLElement | null = null;
  createEffect(() => props.icon, (icon) => {
    if (glyphNode !== null) paintStatusIcon(glyphNode, icon);
  });
  return <span class="bs-inspector-glyph" aria-hidden="true" ref={(node) => { glyphNode = node; paintStatusIcon(node, props.icon); }} />;
}

function AgentRefButton(props: { agent: AgentRef; onSelect: (agentId: string) => void }): JSX.Element {
  return (
    <Pressable class="bs-inspector-ref" data-agent-id={props.agent.agentId} onClick={() => props.onSelect(props.agent.agentId)}>
      <StatusGlyph icon={props.agent.icon} />
      <span class="bs-inspector-ref-name">{props.agent.name}</span>
    </Pressable>
  );
}

function createBoundActivity(readActivity: () => { phase: ChatPhase; beat: ActivityBeat | null }): HTMLElement {
  const activity = createChatActivity();
  const shownBeatSignal = createSyncedSignal<ActivityBeat | null>(null);
  createEffect(readActivity, ({ phase, beat }) => {
    activity.setPhase(phase);
    if (beat !== null && beat !== shownBeatSignal.peek()) activity.beat([beat]);
    shownBeatSignal.update(beat);
  });
  return activity.element;
}

function answerOf(readSessionId: () => string, onAnswer: InspectorActions['answer']): (event: Event) => void {
  return (event) => {
    const detail = parseChatCardAnswer(stringDetailOf(event, 'cardId'), stringDetailOf(event, 'action'), stringDetailOf(event, 'value'));
    if (detail !== null) onAnswer(readSessionId(), detail.cardId, detail.action, detail.value);
  };
}

function InspectorPanel(props: InspectorProps & { model: InspectorModel; titleId: string }): JSX.Element {
  const view = () => props.model.view;
  const facts = () => props.model.facts;
  const display = createMemo(() => inspectorDisplayOf(view(), facts(), props.refusal));
  const activityElement = createBoundActivity(() => ({ phase: facts().phase, beat: facts().beat }));
  const closeBranch = (sessionId: string) => {
    props.onRefusalChange(null);
    void props.actions.closeBranch(sessionId).then((errorText) => props.onRefusalChange(errorText === null ? null : { agentId: sessionId, text: errorText }));
  };
  const runnerByKind: Record<InspectorMenuKind, (sessionId: string) => void> = {
    'open-repo': () => props.actions.openRepo(null),
    restart: (sessionId) => props.actions.restart(sessionId),
    account: (sessionId) => props.actions.switchAccount(sessionId),
    close: closeBranch,
  };
  const menuItems = createMemo(() => display().menu.map((entry) => ({ label: entry.label, action: entry.action, onSelect: () => runnerByKind[entry.kind](view().agentId) })));
  return (
    <>
      <div class="bs-inspector-head">
        <StatusGlyph icon={view().icon} />
        <h2 class="bs-inspector-name" id={props.titleId}>{view().name}</h2>
        <ActionMenu
          label={MENU_TEXT}
          action="board-session-agent-menu"
          hidden={display().menu.length === 0}
          menuClass="bs-menu bs-inspector-menu"
          itemClass="bs-menu-item"
          itemTextClass="bs-menu-name"
          items={menuItems()}
          open={props.isMenuOpen}
          onOpenChange={props.onMenuOpenChange}
        />
        <Pressable class="btn btn-icon bs-inspector-close" data-action="board-session-inspector-close" aria-label={CLOSE_INSPECTOR_TEXT} onClick={() => props.actions.close()}>
          {createLineIcon(CLOSE_ICON_PATH, '1.5')}
        </Pressable>
      </div>
      <p class="bs-inspector-state">{view().stateText}</p>
      <div hidden={display().isActivityHidden}>{activityElement}</div>
      <p class="bs-inspector-line bs-inspector-misfit" role="status" hidden={!display().isFlagged}>
        {createLineIcon(FLAG_ICON_PATH, '1.5')}
        <span class="bs-inspector-misfit-text">{facts().misfit ?? ''}</span>
      </p>
      <p class="bs-inspector-line bs-inspector-failure" role="status" hidden={!display().isFailed}>{facts().failure ?? ''}</p>
      <p class="bs-inspector-line bs-inspector-digest" hidden={facts().digest === null}>{facts().digest ?? ''}</p>
      <div class="bs-inspector-actions" hidden={!display().isSession}>
        <Button variant="secondary" size="small" label={MESSAGE_TEXT} action="board-session-message" onClick={() => props.actions.message(view().agentId, view().name)} />
        <Button variant="primary" size="small" label={PICK_AGENT_TEXT} action="board-session-pick-agent" hidden={display().isPickAgentHidden} onClick={() => props.actions.pickAgent(view().agentId)} />
      </div>
      <div class="bs-inspector-waits" onChat-card={answerOf(() => view().agentId, props.actions.answer)}>{props.model.waitsElement}</div>
      <section class="bs-inspector-group" hidden={view().parent === null}>
        <h3 class="bs-inspector-label">Parent</h3>
        <Show when={view().parent}>{(parent) => <AgentRefButton agent={parent()} onSelect={props.actions.select} />}</Show>
      </section>
      <section class="bs-inspector-group" hidden={view().children.length === 0}>
        <h3 class="bs-inspector-label">Children</h3>
        <For each={view().children} keyed={(child) => child.agentId}>{(child) => <AgentRefButton agent={child()} onSelect={props.actions.select} />}</For>
      </section>
      <section class="bs-inspector-group" hidden={display().repos.length === 0}>
        <h3 class="bs-inspector-label">Repos</h3>
        <For each={display().repos} keyed={(repo) => repo.repoDir}>
          {(repo) => (
            <div class="bs-inspector-repo" data-repo-dir={repo().repoDir}>
              <span class="bs-inspector-path">{repo().repoName}</span>
              <Button variant="quiet" size="small" label={SET_AGENT_TEXT} action="board-session-set-agent" onClick={() => props.actions.openRepo(repo().repoDir)} />
            </div>
          )}
        </For>
      </section>
      <section class="bs-inspector-group" hidden={view().recentPaths.length === 0}>
        <h3 class="bs-inspector-label">Files</h3>
        <For each={view().recentPaths} keyed={false}>{(recentPath) => <span class="bs-inspector-path">{recentPath()}</span>}</For>
      </section>
      <section class="bs-inspector-group" hidden={view().messages.length === 0}>
        <h3 class="bs-inspector-label">Messages</h3>
        <For each={view().messages} keyed={false}>{(message) => <span class="bs-inspector-path">{messageLineOf(message())}</span>}</For>
      </section>
      <p class="bs-inspector-line bs-inspector-refusal" role="status" hidden={display().refusalText === null}>{display().refusalText ?? ''}</p>
    </>
  );
}

function Inspector(props: InspectorProps): JSX.Element {
  const titleId = createUniqueId();
  const closeOnEscape = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || props.isMenuOpen || event.defaultPrevented) return;
    event.preventDefault();
    props.actions.close();
  };
  return (
    <Show when={props.model}>
      {(model) => (
        <section
          role="dialog"
          aria-modal="false"
          aria-labelledby={titleId}
          class="bs-inspector"
          data-agent-id={model().view.agentId}
          data-kind={model().view.kind}
          data-state={model().view.state}
          data-phase={model().facts.phase}
          data-flagged={model().facts.misfit ? '' : undefined}
          data-failed={model().facts.failure ? '' : undefined}
          data-asking={model().view.hasWait ? '' : undefined}
          onPointerDown={(event) => event.stopPropagation()}
          onWheel={(event) => event.stopPropagation()}
          onKeyDown={closeOnEscape}
        >
          <Show when={model().view.agentId} keyed>
            <InspectorPanel {...props} model={model()} titleId={titleId} />
          </Show>
        </section>
      )}
    </Show>
  );
}

export function mountInspectorIsland(host: HTMLElement, lifecycleHost: HTMLElement, actions: InspectorActions): InspectorHandle {
  const modelSignal = createSyncedSignal<InspectorModel | null>(null);
  const isMenuOpenSignal = createSyncedSignal(false);
  const refusalSignal = createSyncedSignal<InspectorRefusal | null>(null);
  mountIsland(
    host,
    () => (
      <Inspector
        model={modelSignal.read()}
        isMenuOpen={isMenuOpenSignal.read()}
        refusal={refusalSignal.read()}
        actions={actions}
        onMenuOpenChange={isMenuOpenSignal.update}
        onRefusalChange={refusalSignal.update}
      />
    ),
    { lifecycleHost },
  );
  return {
    element: host,
    paint: (model) => modelSignal.update(model),
    closeMenu: () => isMenuOpenSignal.update(false),
  };
}
