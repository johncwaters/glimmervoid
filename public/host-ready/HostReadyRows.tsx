import './host-ready.css';

import { For, Show, createEffect, createMemo, createSignal, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { HostReady, HostReadyFix, HostReadyItem, HostReadyRowId } from '#shared/contracts/host-ready.ts';
import type { StatusIcon } from '#shared/state-icons.ts';
import { requestFailureText } from '../action-status.ts';
import { paintStatusIcon } from '../status-icon.ts';
import { ActionStatusLine } from '../ui/ActionStatusLine.tsx';
import { Button } from '../ui/Button.tsx';
import { Message } from '../ui/Message.tsx';
import { SectionHeading } from '../ui/SectionHeading.tsx';
import { Tag } from '../ui/Tag.tsx';
import { mountIsland } from '../ui/island.ts';
import {
  HOST_READY_READ_TIMEOUT_MS,
  HOST_READY_SIGNING_TIMEOUT_MS,
  onHostReadyChanged,
  requestCommitSigningFix,
  requestHostReady,
} from './host-ready-changes.ts';
import { FIX_LABELS, HOST_READY_BUSY_TEXT_BY_FIX, hostReadyRowViewsOf, hostReadyStatusClassOf } from './host-ready-core.ts';
import type { HostReadyRowView, HostReadyStatusTone } from './host-ready-core.ts';

type StatusLineState = { tone: HostReadyStatusTone | null; text: string };
type HostReadyRowSlot = { controls?: () => JSX.Element; extra?: () => JSX.Element };
type HostReadyRowsProps = {
  openGithubConnection?: () => void;
  rowSlots?: Partial<Record<HostReadyRowId, HostReadyRowSlot>>;
};
type HostReadyRowsHandle = { element: HTMLElement; refresh: () => Promise<void> };

const EMPTY_STATUS: StatusLineState = { tone: null, text: '' };
const READING_STATUS: StatusLineState = { tone: 'busy', text: 'Checking this host.' };
const MISSING_HOST_READY_STATUS: StatusLineState = { tone: 'error', text: 'This host did not answer about its git setup.' };

function HostReadyMark(props: { icon: StatusIcon; label: string }): JSX.Element {
  let markElement!: HTMLSpanElement;
  createEffect(() => props.icon, (icon) => { paintStatusIcon(markElement, icon); });
  return <span ref={(element) => { markElement = element; }} class="host-ready-mark" role="img" aria-label={props.label} />;
}

function HostReadyItemLine(props: { item: HostReadyItem }): JSX.Element {
  return (
    <div class="host-ready-item" data-muted={props.item.muted ? 'true' : undefined}>
      <Show when={props.item.primary}>
        {(primary) => <span class="host-ready-item-primary">{primary()}</span>}
      </Show>
      <Show when={props.item.meta}>
        {(meta) => <span class="host-ready-item-meta">{meta()}</span>}
      </Show>
      <For each={props.item.tags ?? []}>
        {(tag) => <Tag text={tag.text} tone={tag.tone} />}
      </For>
    </div>
  );
}

function HostReadyRowElement(props: {
  view: HostReadyRowView;
  slot?: HostReadyRowSlot;
  rowStatus: StatusLineState;
  isRequesting: boolean;
  onFix: (fix: HostReadyFix, rowId: HostReadyRowId) => void;
}): JSX.Element {
  return (
    <div class="host-ready-row" data-host-ready-state={props.view.state}>
      <div class="host-ready-body">
        <span class="host-ready-name">
          <HostReadyMark icon={props.view.stateIcon} label={props.view.stateWord} />
          {props.view.title}
        </span>
        <div class="host-ready-detail">
          <Show when={props.view.text}>
            {(text) => <p class="host-ready-text">{text()}</p>}
          </Show>
          <For each={props.view.items}>
            {(item) => <HostReadyItemLine item={item} />}
          </For>
          <Show when={props.view.warning}>
            {(warning) => <Message tone="warning" text={warning()} />}
          </Show>
          <Show when={props.slot?.extra}>
            {(renderExtra) => renderExtra()()}
          </Show>
        </div>
      </div>
      <div class="host-ready-controls">
        <Show
          when={props.slot?.controls}
          fallback={(
            <>
              <Show when={props.view.fix}>
                {(fix) => (
                  <Button
                    variant={fix() === 'connect-github' ? 'primary' : 'secondary'}
                    label={FIX_LABELS[fix()]}
                    action={`host-ready-${fix()}`}
                    disabled={props.isRequesting}
                    onClick={() => { props.onFix(fix(), props.view.id); }}
                  />
                )}
              </Show>
              <ActionStatusLine class={hostReadyStatusClassOf(props.rowStatus.tone)} tone={props.rowStatus.tone} text={props.rowStatus.text} />
            </>
          )}
        >
          {(renderControls) => renderControls()()}
        </Show>
      </div>
    </div>
  );
}

function HostReadyRowsBody(props: HostReadyRowsProps & {
  sectionRef: () => HTMLElement | undefined;
  registerRefresh?: (refresh: () => Promise<void>) => void;
}): JSX.Element {
  const [hostReady, setHostReady] = createSignal<HostReady | null>(null);
  const [isRequesting, setIsRequesting] = createSignal(false);
  const [readStatus, setReadStatus] = createSignal<StatusLineState>(READING_STATUS);
  const [rowStatusById, setRowStatusById] = createSignal<Partial<Record<HostReadyRowId, StatusLineState>>>({});

  const rows = createMemo(() => hostReadyRowViewsOf(hostReady()));
  const setRowStatus = (rowId: HostReadyRowId, status: StatusLineState): void => {
    setRowStatusById((previous) => ({ ...previous, [rowId]: status }));
  };

  const refresh = async (): Promise<void> => {
    setReadStatus(READING_STATUS);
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

  const runFix = (fix: HostReadyFix, rowId: HostReadyRowId): void => {
    if (fix === 'connect-github') { props.openGithubConnection?.(); return; }
    setIsRequesting(true);
    setRowStatus(rowId, { tone: 'busy', text: HOST_READY_BUSY_TEXT_BY_FIX[fix] });
    requestCommitSigningFix(fix)
      .then(() => refresh())
      .catch((reason: unknown) => {
        setRowStatus(rowId, { tone: 'error', text: requestFailureText(reason, HOST_READY_SIGNING_TIMEOUT_MS) });
      })
      .finally(() => { setIsRequesting(false); });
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
      <SectionHeading level={2} title="Ready to commit as you" hint={hostReady() === null && readStatus().tone === 'busy' ? readStatus().text : null} actions={(
          <Button
            variant="quiet"
            size="small"
            label="Recheck"
            action="host-ready-recheck"
            disabled={isRequesting() || readStatus().tone === 'busy'}
            onClick={() => { void refresh(); }}
          />
        )}
      />
      <div class="host-ready-rows">
        <For each={rows()} keyed={(row) => row.id}>
          {(view) => (
            <HostReadyRowElement
              view={view()}
              slot={props.rowSlots?.[view().id]}
              rowStatus={rowStatusById()[view().id] ?? EMPTY_STATUS}
              isRequesting={isRequesting()}
              onFix={runFix}
            />
          )}
        </For>
      </div>
      <ActionStatusLine class={hostReadyStatusClassOf(readStatus().tone)} tone={readStatus().tone === 'error' ? 'error' : null} text={readStatus().tone === 'error' ? readStatus().text : ''} />
    </>
  );
}

export function HostReadyRows(props: Pick<HostReadyRowsProps, 'rowSlots'>): JSX.Element {
  let sectionElement: HTMLElement | undefined;
  return (
    <section ref={(element) => { sectionElement = element; }} class="host-ready">
      <HostReadyRowsBody rowSlots={props.rowSlots} sectionRef={() => sectionElement} />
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
      rowSlots={options.rowSlots}
      sectionRef={() => section}
      registerRefresh={(refresh) => { refreshRows = refresh; }}
    />
  ));
  return { element: section, refresh: () => refreshRows() };
}
