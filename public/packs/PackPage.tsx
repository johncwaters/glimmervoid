import { For, Show, createMemo } from 'solid-js';
import type { Accessor } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { SettingsRequest } from './pack-settings-view.ts';
import { BACK_ICON_PATH, createLineIcon } from '../svg-dom.ts';
import { ActionStatusLine } from '../ui/ActionStatusLine.tsx';
import { Button } from '../ui/Button.tsx';
import { Disclosure } from '../ui/Disclosure.tsx';
import { EmptyState } from '../ui/EmptyState.tsx';
import { Message } from '../ui/Message.tsx';
import { PageHeader } from '../ui/PageHeader.tsx';
import { SectionHeading } from '../ui/SectionHeading.tsx';
import { Tag } from '../ui/Tag.tsx';
import { PackCover } from './PackCover.tsx';
import { PackGrants } from './PackGrants.tsx';
import { PackSetup } from './PackSetup.tsx';
import { packMarkdown } from './pack-markdown.ts';
import { PACK_TRUST_LINE } from './pack-page-core.ts';
import { LOADING_PACKS_TEXT } from './packs-catalog-core.ts';
import type { PackPageView } from './pack-page-core.ts';

const READING_PACK_TEXT = 'Loading pack files.';
const PANEL_ACTION_TITLE = 'Dashboard panel';
const PANEL_ACTION_COPY = "Open this pack's view or pin it from More.";

export interface PackPageActions {
  back: () => void;
  install: () => void;
  approve: () => void;
  readAgain: () => void;
  dismiss: () => void;
  openPanel: () => void;
  remove: () => void;
  chooseTheme: (themeId: string) => void;
  launch: (launcherId: string) => void;
}

export interface PackPageProps {
  view: Accessor<PackPageView | null>;
  isWaiting: Accessor<boolean>;
  status: Accessor<{ tone: 'busy' | 'error' | null; text: string }>;
  shownThemeId: Accessor<string | null>;
  requestSettings: SettingsRequest;
  actions: PackPageActions;
}

function PackPageActionBar(props: {
  view: PackPageView;
  status: { tone: 'busy' | 'error' | null; text: string };
  isBusy: boolean;
  actions: PackPageActions;
}): JSX.Element {
  const showButtons = createMemo(() => props.view.hasHeaderActions && (props.view.readState !== 'reading' || props.view.step !== 'install'));
  const showBar = createMemo(() => showButtons() || props.view.readState === 'failed' || props.status.text !== '');
  const isApprovalCopy = createMemo(() => (props.view.readState !== 'reading' || props.view.step !== 'install') && (props.view.step === 'install' || props.view.step === 'approve'));
  const isActionDisabled = createMemo(() => props.view.readState !== 'read' || props.view.fingerprint === null || props.isBusy);
  return (
    <Show when={showBar()}>
      <div class="pack-page-action-bar">
        <Show when={isApprovalCopy()}>
          <div class="pack-page-action-copy">
            <Show when={props.view.grantSummary}>{(summary) => <p class="pack-page-action-summary">{summary()}</p>}</Show>
            <p>{PACK_TRUST_LINE}</p>
          </div>
        </Show>
        <Show when={props.view.step === 'use' && props.view.hasPanel}>
          <div class="pack-page-action-copy">
            <p class="pack-page-action-summary">{PANEL_ACTION_TITLE}</p>
            <p>{PANEL_ACTION_COPY}</p>
          </div>
        </Show>
        <Show when={showButtons()}>
          <div class="pack-page-actions">
            <Show when={props.view.step === 'install'}>
              <Button variant="primary" label="Install" action="pack-install" disabled={isActionDisabled()} onClick={() => props.actions.install()} />
            </Show>
            <Show when={props.view.step === 'approve'}>
              <Button variant="quiet" label="Dismiss" action="pack-dismiss" disabled={props.isBusy} onClick={() => props.actions.dismiss()} />
              <Button variant="primary" label="Approve" action="pack-approve" disabled={isActionDisabled()} onClick={() => props.actions.approve()} />
            </Show>
            <Show when={props.view.step === 'use' && props.view.hasPanel}>
              <Button variant="primary" label="Open panel" action="pack-open-panel" onClick={() => props.actions.openPanel()} />
            </Show>
          </div>
        </Show>
        <div class="pack-page-status">
          <ActionStatusLine class="pack-page-status-text" tone={props.status.tone} text={props.status.text} />
          <Show when={props.view.readState === 'failed'}>
            <Button variant="secondary" size="small" label="Read files" action="pack-read-files" onClick={() => props.actions.readAgain()} />
          </Show>
        </div>
      </div>
    </Show>
  );
}

function PackPageDetailsSection(props: { view: PackPageView; isBusy: boolean; onRemove: () => void }): JSX.Element {
  return (
    <section class="pack-page-section" aria-label="Details">
      <SectionHeading title="Details" level={2} tone="strong" />
      <Show when={props.view.facts.length > 0}>
        <dl class="pack-page-facts">
          <For each={props.view.facts} keyed={(fact) => fact.label}>
            {(fact) => (
              <div class="pack-page-fact">
                <dt>{fact().label}</dt>
                <dd>{fact().text}</dd>
              </div>
            )}
          </For>
        </dl>
      </Show>
      <Show when={props.view.files.length > 0}>
        <div class="pack-page-files-row">
          <Disclosure
            class="pack-page-fold"
            summary="Files"
            body={<ul class="pack-page-files"><For each={props.view.files}>{(file) => <li>{file}</li>}</For></ul>}
          />
        </div>
      </Show>
      <Show when={props.view.removal}>
        {(removal) => (
          <div class="pack-page-row pack-page-row-action">
            <div class="pack-page-row-text">
              <p class="pack-page-row-title">Remove pack</p>
              <p class="pack-page-row-detail">{removal().description}</p>
            </div>
            <div class="pack-page-row-control">
              <Button variant={removal().isDanger ? 'danger' : 'secondary'} label="Remove" action="pack-remove" disabled={props.isBusy} onClick={() => props.onRemove()} />
            </div>
          </div>
        )}
      </Show>
    </section>
  );
}

function PackPageAlerts(props: { view: PackPageView }): JSX.Element {
  const showPreWarnings = createMemo(() => props.view.step === 'install' || props.view.step === 'approve');
  const hasAlerts = createMemo(() => (props.view.readState !== 'reading' || props.view.step !== 'install')
    && (props.view.problems.length > 0 || (showPreWarnings() && props.view.warnings.length > 0)));
  return (
    <Show when={hasAlerts()}>
      <div class="pack-page-alerts">
        <For each={props.view.problems} keyed={false}>{(problem) => <Message tone="error" text={problem()} />}</For>
        <Show when={showPreWarnings()}>
          <For each={props.view.warnings} keyed={false}>{(warning) => <Message tone="warning" text={warning()} />}</For>
        </Show>
      </div>
    </Show>
  );
}

function PackPageBody(props: { view: PackPageView; isBusy: boolean; onRemove: () => void }): JSX.Element {
  const readmeNode = createMemo(() => (props.view.readme ? packMarkdown(props.view.readme) : null));
  const bodyKey = createMemo(() => (props.view.readState !== 'reading' || props.view.step !== 'install' ? props.view.packName : false));
  const standaloneSessionsNote = createMemo(() => (props.view.setup?.sessionsNote ? null : props.view.sessionsNote));
  return (
    <Show keyed when={bodyKey()} fallback={<div class="pack-page-loading"><EmptyState text={READING_PACK_TEXT} /></div>}>
      <Show when={props.view.grantSections.length > 0}>
        <section class="pack-page-section" aria-label="What it can do">
          <SectionHeading title="What it can do" level={2} tone="strong" />
          <Show when={standaloneSessionsNote()}>{(note) => <p class="pack-page-section-note">{note()}</p>}</Show>
          <PackGrants sections={props.view.grantSections} />
          <Show when={props.view.step === 'use' && props.view.warnings.length > 0}>
            <div class="pack-page-warnings">
              <For each={props.view.warnings} keyed={false}>{(warning) => <Message tone="warning" text={warning()} />}</For>
            </div>
          </Show>
        </section>
      </Show>
      <PackPageDetailsSection view={props.view} isBusy={props.isBusy} onRemove={props.onRemove} />
      <Show when={readmeNode()}>
        {(node) => (
          <section class="pack-page-section pack-page-readme" aria-label="About">
            <SectionHeading title="About" level={2} tone="strong" />
            {node()}
          </section>
        )}
      </Show>
    </Show>
  );
}

export function PackPage(props: PackPageProps): JSX.Element {
  const isBusy = createMemo(() => props.status().tone === 'busy');
  return (
    <div class="pack-page">
      <div class="pack-page-nav">
        <Button variant="secondary" size="small" label="All packs" class="pack-page-back" icon={createLineIcon(BACK_ICON_PATH, '1.5')} action="back-to-packs" onClick={() => props.actions.back()} />
      </div>
      <Show when={props.view()} fallback={<EmptyState text={props.isWaiting() ? LOADING_PACKS_TEXT : 'No pack with this name is installed or offered by your sources.'} />}>
        {(view) => (
          <>
            <PageHeader
              title={view().packName}
              description={view().description ?? undefined}
              actions={view().chip ? <Tag text={view().chip?.text ?? ''} tone={view().chip?.tone} /> : undefined}
            />
            <Show when={view().metaText}>{(meta) => <p class="pack-page-meta-bar">{meta()}</p>}</Show>
            <PackPageAlerts view={view()} />
            <PackPageActionBar view={view()} status={props.status()} isBusy={isBusy()} actions={props.actions} />
            <Show when={view().showCover}>
              <div class="pack-page-cover"><PackCover cover={view().cover} /></div>
            </Show>
            <Show when={view().setup}>
              {(setup) => <PackSetup setup={setup()} shownThemeId={props.shownThemeId()} isBusy={isBusy()} requestSettings={props.requestSettings} onTheme={props.actions.chooseTheme} onLaunch={props.actions.launch} />}
            </Show>
            <PackPageBody view={view()} isBusy={isBusy()} onRemove={props.actions.remove} />
          </>
        )}
      </Show>
    </div>
  );
}
