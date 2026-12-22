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
import { Tag } from '../ui/Tag.tsx';
import { PackCover } from './PackCover.tsx';
import { PackGrants } from './PackGrants.tsx';
import { PackSetup } from './PackSetup.tsx';
import { packMarkdown } from './pack-markdown.ts';
import { PACK_TRUST_LINE } from './pack-page-core.ts';
import { LOADING_PACKS_TEXT } from './packs-catalog-core.ts';
import type { PackPageView } from './pack-page-core.ts';

const READING_PACK_TEXT = 'Loading pack files.';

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

export function PackPage(props: PackPageProps): JSX.Element {
  const isBusy = createMemo(() => props.status().tone === 'busy');
  const readmeNode = createMemo(() => {
    const readme = props.view()?.readme;
    return readme ? packMarkdown(readme) : null;
  });
  return (
    <div class="pack-page">
      <Button variant="quiet" size="small" label="All packs" class="pack-page-back" icon={createLineIcon(BACK_ICON_PATH, '1.5')} action="back-to-packs" onClick={() => props.actions.back()} />
      <Show when={props.view()} fallback={<EmptyState text={props.isWaiting() ? LOADING_PACKS_TEXT : 'No pack with this name is installed or offered by your sources.'} />}>
        {(view) => (
          <>
            <header class="pack-page-head">
              <div class="pack-page-cover"><PackCover cover={view().cover} /></div>
              <div class="pack-page-intro">
                <div class="pack-page-name-line">
                  <h1 class="pack-page-name" tabindex={-1}>{view().packName}</h1>
                  <Show when={view().chip}>{(chip) => <Tag text={chip().text} tone={chip().tone} shape="pill" />}</Show>
                </div>
                <p class="pack-page-meta">{view().metaText}</p>
                <Show when={view().description}>{(description) => <p class="pack-page-description">{description()}</p>}</Show>
                <Show when={view().readState !== 'reading' || view().step !== 'install'}>
                  <For each={view().problems} keyed={false}>{(problem) => <Message tone="error" text={problem()} />}</For>
                  <Show when={view().step === 'install' || view().step === 'approve'}>
                    <For each={view().warnings} keyed={false}>{(warning) => <Message tone="warning" text={warning()} />}</For>
                  </Show>
                </Show>
                <div class="pack-page-act">
                  <div class="pack-page-actions">
                    <Show when={view().readState !== 'reading' || view().step !== 'install'} fallback={<p class="pack-page-note">{READING_PACK_TEXT}</p>}>
                      <Show when={view().step === 'install'}>
                        <Button variant="primary" label="Install" action="pack-install" disabled={view().readState !== 'read' || view().fingerprint === null || isBusy()} onClick={() => props.actions.install()} />
                      </Show>
                      <Show when={view().step === 'approve'}>
                        <Button variant="primary" label="Approve" action="pack-approve" disabled={view().readState !== 'read' || view().fingerprint === null || isBusy()} onClick={() => props.actions.approve()} />
                        <Button variant="quiet" label="Dismiss" action="pack-dismiss" disabled={isBusy()} onClick={() => props.actions.dismiss()} />
                      </Show>
                      <Show when={view().step === 'use' && view().hasPanel}>
                        <Button variant="primary" label="Open panel" action="pack-open-panel" onClick={() => props.actions.openPanel()} />
                      </Show>
                    </Show>
                  </div>
                  <div class="pack-page-status">
                    <ActionStatusLine class="pack-page-status-text" tone={props.status().tone} text={props.status().text} />
                    <Show when={view().readState === 'failed'}>
                      <Button variant="secondary" size="small" label="Read files" action="pack-read-files" onClick={() => props.actions.readAgain()} />
                    </Show>
                  </div>
                </div>
                <Show when={view().readState !== 'reading' && (view().step === 'install' || view().step === 'approve')}>
                  <Show when={view().grantSummary}>{(summary) => <p class="pack-page-note">{summary()}</p>}</Show>
                  <p class="pack-page-trust">{PACK_TRUST_LINE}</p>
                </Show>
              </div>
            </header>
            <Show when={view().setup}>
              {(setup) => <PackSetup setup={setup()} shownThemeId={props.shownThemeId()} isBusy={isBusy()} requestSettings={props.requestSettings} onTheme={props.actions.chooseTheme} onLaunch={props.actions.launch} />}
            </Show>
            <Show keyed when={view().readState !== 'reading' && view().step}>
              <div class="pack-page-body" data-has-readme={view().readme === null ? undefined : ''}>
                <div class="pack-page-side">
                  <Show when={view().grantSections.length > 0}>
                    <section aria-label="What it can do">
                      <h2 class="pack-page-section-title">What it can do</h2>
                      <PackGrants sections={view().grantSections} />
                      <Show when={view().step === 'use'}>
                        <For each={view().warnings} keyed={false}>{(warning) => <Message tone="warning" text={warning()} />}</For>
                      </Show>
                    </section>
                  </Show>
                  <section aria-label="Details">
                    <h2 class="pack-page-section-title">Details</h2>
                    <dl class="pack-page-facts">
                      <For each={view().facts} keyed={(fact) => fact.label}>
                        {(fact) => (
                          <div class="pack-page-fact">
                            <dt>{fact().label}</dt>
                            <dd>{fact().text}</dd>
                          </div>
                        )}
                      </For>
                    </dl>
                    <Show when={view().files.length > 0}>
                      <Disclosure
                        class="pack-page-fold"
                        summary="Files"
                        body={<ul class="pack-page-files"><For each={view().files}>{(file) => <li>{file}</li>}</For></ul>}
                      />
                    </Show>
                    <Show when={view().removal}>
                      <Button variant="secondary" size="small" label="Remove" class="pack-page-remove" action="pack-remove" disabled={isBusy()} onClick={() => props.actions.remove()} />
                    </Show>
                  </section>
                </div>
                <Show when={readmeNode()}>{(node) => <section class="pack-page-readme" aria-label="About">{node()}</section>}</Show>
              </div>
            </Show>
          </>
        )}
      </Show>
    </div>
  );
}
