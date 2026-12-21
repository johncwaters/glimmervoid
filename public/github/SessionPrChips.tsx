import { For, Show, createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { SessionPrLinks } from '#shared/contracts/my-prs.ts';
import type { LinkedPr } from '#shared/contracts/my-prs.ts';
import { openExternalUrl } from '../external-link.ts';
import { runSessionAction } from '../session-card/card-actions.ts';
import { openConfirmDialog } from '../session-card/modal.ts';
import { notifySessionRowSignals } from '../session-row/session-row-signals.ts';
import type { ActivatableSignal } from '../Signal.tsx';
import { rankSignals } from '../signal-core.ts';
import unlinkSessionPrAction from '../state/actions/unlink-session-pr.ts';
import { CLOSE_ICON_PATH } from '../svg-dom.ts';
import { Pressable } from '../ui/Pressable.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { githubPrByKey, watchGithubPrs } from './github-prs-store.ts';
import { setMyPrsSessionLinks } from './my-prs-store.ts';
import { PrStatusIcon } from './PrStatusIcon.tsx';
import { sessionPrSignals } from './session-pr-chips-core.ts';
import type { SessionPrChip } from './session-pr-chips-core.ts';

type SessionPrSignal = SessionPrChip & ActivatableSignal;

const linksBySessionId = new Map<string, readonly LinkedPr[]>();
const linksVersion = createSyncedSignal(0);

function bumpLinksVersion(): void {
  linksVersion.update((count) => count + 1);
}

function requestUnlink(sessionId: string, key: string): void {
  openConfirmDialog({
    title: 'Unlink pull request',
    message: `Unlink ${key} from this session? Its checks and reviews stop showing here until you link it again.`,
    confirmLabel: 'Unlink',
    danger: true,
    onConfirm: () => { void runSessionAction(sessionId, unlinkSessionPrAction({ id: sessionId, key })); },
  });
}

export function sessionRowPrSignals(sessionId: string): SessionPrSignal[] {
  return sessionPrSignals(linksBySessionId.get(sessionId) ?? [], githubPrByKey).map((chip) => ({
    ...chip,
    className: 'session-pr-chip',
    linkUrl: chip.url,
    ariaLabel: `Open pull request ${chip.key} on GitHub`,
    onActivate: () => {
      openExternalUrl(chip.url);
    },
  }));
}

export function setSessionLinkedPrs(sessionId: string, linkedPrs: unknown): void {
  const parsedLinks = SessionPrLinks.shape.links.safeParse(linkedPrs ?? []);
  linksBySessionId.set(sessionId, parsedLinks.success ? parsedLinks.data : []);
  bumpLinksVersion();
  notifySessionRowSignals();
  setMyPrsSessionLinks(linksBySessionId);
}

export function forgetSessionLinkedPrs(sessionId: string): void {
  linksBySessionId.delete(sessionId);
  bumpLinksVersion();
  notifySessionRowSignals();
  setMyPrsSessionLinks(linksBySessionId);
}

watchGithubPrs(() => {
  bumpLinksVersion();
  notifySessionRowSignals();
});

export function SessionPrChips(props: { sessionId: string }): JSX.Element {
  const chips = createMemo(() => {
    linksVersion.read();
    const signals = sessionPrSignals(linksBySessionId.get(props.sessionId) ?? [], githubPrByKey);
    return rankSignals(signals, signals.length).visible;
  });

  return (
    <ul
      class="linked-pr-rows"
      aria-label="Linked pull requests"
      data-pr-rows-for={props.sessionId}
      hidden={chips().length === 0}
    >
      <For each={chips()} keyed={(chip) => chip.key}>
        {(chip) => (
          <li class="linked-pr-row">
            <a
              class="signal linked-pr-row-link"
              href={chip().url}
              target="_blank"
              rel="noopener"
              aria-label={`Open pull request ${chip().key} on GitHub`}
              data-tone={chip().look?.tone}
            >
              <Show when={chip().look}>
                {(look) => <PrStatusIcon icon={look().icon} tone={look().tone} />}
              </Show>
              <span class="signal-text">{chip().key}</span>
              <Show when={chip().prTitle}>
                {(prTitle) => <span class="linked-pr-row-title">{prTitle()}</span>}
              </Show>
              <Show when={chip().stateText}>
                {(stateText) => <span class="linked-pr-row-stage">{stateText()}</span>}
              </Show>
            </a>
            <Pressable
              class="session-pr-chip-unlink"
              aria-label={`Unlink pull request ${chip().key}`}
              onClick={(event) => {
                event.stopPropagation();
                event.preventDefault();
                requestUnlink(props.sessionId, chip().key);
              }}
            >
              <svg class="line-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                <path
                  d={CLOSE_ICON_PATH}
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                />
              </svg>
            </Pressable>
          </li>
        )}
      </For>
    </ul>
  );
}
