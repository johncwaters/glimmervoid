import './host-ready.css';

import { For, Show, createEffect, createMemo, createSignal, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { HostReady, HostReadyFix, HostReadyRowId } from '#shared/contracts/host-ready.ts';
import type { StatusIcon } from '#shared/state-icons.ts';
import { requestFailureText } from '../action-status.ts';
import { paintStatusIcon } from '../status-icon.ts';
import { ActionStatusLine } from '../ui/ActionStatusLine.tsx';
import { Button } from '../ui/Button.tsx';
import { SectionHeading } from '../ui/SectionHeading.tsx';
import { mountIsland } from '../ui/island.ts';
import {
  HOST_READY_READ_TIMEOUT_MS,
  HOST_READY_SIGNING_TIMEOUT_MS,
  onHostReadyChanged,
  requestCommitSigningFix,
  requestHostReady,
} from './host-ready-changes.ts';
import { FIX_LABELS, HOST_READY_BUSY_TEXT_BY_FIX, hostReadyRowViewsOf, hostReadyStatusClassOf } from './host-ready-core.ts';
import type { HostReadyStatusTone } from './host-ready-core.ts';

type StatusLineState = { tone: HostReadyStatusTone | null; text: string };
type HostReadyRowsProps = { openGithubConnection?: () => void; shownRowIds?: ReadonlySet<HostReadyRowId>; children?: JSX.Element };
type HostReadyRowsHandle = { element: HTMLElement; refresh: () => Promise<void> };

const EMPTY_STATUS: StatusLineState = { tone: null, text: '' };
const READING_STATUS: StatusLineState = { tone: 'busy', text: 'Checking this host.' };
const MISSING_HOST_READY_STATUS: StatusLineState = { tone: 'error', text: 'This host did not answer about its git setup.' };

function HostReadyMark(props: { icon: StatusIcon; label: string }): JSX.Element {
  let markElement!: HTMLSpanElement;
  createEffect(() => props.icon, (icon) => { paintStatusIcon(markElement, icon); });
  return <span ref={(element) => { markElement = element; }} class="host-ready-mark" role="img" aria-label={props.label} />;
}

function HostReadyRowsBody(props: HostReadyRowsProps & {
  sectionRef: () => HTMLElement | undefined;
  registerRefresh?: (refresh: () => Promise<void>) => void;
}): JSX.Element {
  const [hostReady, setHostReady] = createSignal<HostReady | null>(null);
  const [isRequesting, setIsRequesting] = createSignal(false);
  const [readStatus, setReadStatus] = createSignal<StatusLineState>(READING_STATUS);
  const [rowStatusById, setRowStatusById] = createSignal<Partial<Record<HostReadyRowId, StatusLineState>>>({});

  const rows = createMemo(() => hostReadyRowViewsOf(hostReady()).filter((row) => props.shownRowIds?.has(row.id) ?? true));
  const setRowStatus = (rowId: HostReadyRowId, status: StatusLineState): void => {
    setRowStatusById((previous) => ({ ...previous, [rowId]: status }));
  };

  const refresh = async (): Promise<void> => {
    try {
      const nextHostReady = await requestHostReady();
      setHostReady(nextHostReady);
      setRowStatusById({});
      setReadStatus(nextHostReady === null ? MISSING_HOST_READY_STATUS : EMPTY_STATUS);
    } catch (reason) {
      setRowStatusById({});
      setReadStatus({ tone: 'error', text: requestFailureText(reason, HOST_READY_READ_TIMEOUT_MS) });
    }
  };

  const runFix = async (fix: HostReadyFix, rowId: HostReadyRowId): Promise<void> => {
    if (fix === 'connect-github') return props.openGithubConnection?.();
    setIsRequesting(true);
    setRowStatus(rowId, { tone: 'busy', text: HOST_READY_BUSY_TEXT_BY_FIX[fix] });
    try {
      await requestCommitSigningFix(fix);
      await refresh();
    } catch (reason) {
      setRowStatus(rowId, { tone: 'error', text: requestFailureText(reason, HOST_READY_SIGNING_TIMEOUT_MS) });
    } finally {
      setIsRequesting(false);
    }
  };

  props.registerRefresh?.(refresh);

  onSettled(() => {
    void refresh();
    return onHostReadyChanged(() => {
      if (props.sectionRef()?.isConnected && !isRequesting()) void refresh();
    });
  });

  return (
    <>
      <SectionHeading level={2} title="Ready to commit as you" />
      <div class="host-ready-rows">
        <For each={rows()} keyed={(row) => row.id}>
          {(view) => {
            const rowStatus = () => rowStatusById()[view().id] ?? EMPTY_STATUS;
            return (
              <div class="host-ready-row" data-host-ready-state={view().state}>
                <div class="host-ready-body">
                  <span class="host-ready-name">
                    <HostReadyMark icon={view().stateIcon} label={view().stateWord} />
                    {view().title}
                  </span>
                  <p class="host-ready-text">{view().text}</p>
                </div>
                <div class="host-ready-controls">
                  <Show when={view().fix}>
                    {(fix) => (
                      <Button
                        variant={fix() === 'connect-github' ? 'primary' : 'secondary'}
                        label={FIX_LABELS[fix()]}
                        action={`host-ready-${fix()}`}
                        disabled={isRequesting()}
                        onClick={() => { void runFix(fix(), view().id); }}
                      />
                    )}
                  </Show>
                  <ActionStatusLine class={hostReadyStatusClassOf(rowStatus().tone)} tone={rowStatus().tone} text={rowStatus().text} />
                </div>
              </div>
            );
          }}
        </For>
      </div>
      <ActionStatusLine class={hostReadyStatusClassOf(readStatus().tone)} tone={readStatus().tone} text={readStatus().text} />
      <Show when={readStatus().tone !== 'busy'}>{props.children}</Show>
    </>
  );
}

export function HostReadyRows(props: Pick<HostReadyRowsProps, 'shownRowIds' | 'children'>): JSX.Element {
  let sectionElement: HTMLElement | undefined;
  return (
    <section ref={(element) => { sectionElement = element; }} class="host-ready">
      <HostReadyRowsBody shownRowIds={props.shownRowIds} sectionRef={() => sectionElement}>{props.children}</HostReadyRowsBody>
    </section>
  );
}

export function buildHostReadyRows(options: HostReadyRowsProps = {}): HostReadyRowsHandle {
  const section = document.createElement('section');
  section.className = 'host-ready';
  let refreshRows = async (): Promise<void> => {};
  mountIsland(section, () => (
    <HostReadyRowsBody
      openGithubConnection={options.openGithubConnection}
      sectionRef={() => section}
      registerRefresh={(refresh) => { refreshRows = refresh; }}
    />
  ));
  return { element: section, refresh: () => refreshRows() };
}
