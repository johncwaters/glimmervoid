import { For, Match, Show, Switch, createMemo } from 'solid-js';
import { Dynamic } from '@solidjs/web';
import type { Accessor } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { PackRow } from '#shared/contracts/control/pack-messages.ts';
import type { PackGrantSection } from '#shared/pack-approval.ts';
import { approvalDetailLines } from '../github/pr-flow-approval-details-core.ts';
import { createLineIcon } from '../svg-dom.ts';
import { ActionStatusLine, ErrorLine } from '../ui/ActionStatusLine.tsx';
import { Button } from '../ui/Button.tsx';
import { Disclosure } from '../ui/Disclosure.tsx';
import { mountIsland } from '../ui/island.ts';
import { Message } from '../ui/Message.tsx';
import { Tag } from '../ui/Tag.tsx';
import type { TagTone } from '../ui/tag-core.ts';

export type PackDetailLine = { kind: 'text' | 'warning' | 'prompt'; text: string };

export interface PackApprovalView {
  row: PackRow;
  title: string;
  glyphPath: string;
  stateLabel: string;
  stateTone: TagTone;
  isApproved: boolean;
  isOffHere: boolean;
  isApprovable: boolean;
  hasPanel: boolean;
  grantSections: readonly PackGrantSection[];
  detailLines: readonly PackDetailLine[];
}

export type PackRequestStatus = { tone: 'busy' | 'error'; text: string };

interface PackApprovalProps {
  packName: string;
  view: Accessor<PackApprovalView | null>;
  status: Accessor<PackRequestStatus | undefined>;
  approve: (row: PackRow) => void;
  dismiss: (row: PackRow) => void;
  openPanel: (packName: string) => void;
}

function PackDetailLine(props: { kind: 'text' | 'warning' | 'prompt'; text: string }): JSX.Element {
  return (
    <Switch fallback={<p class="settings-view-setting-description">{props.text}</p>}>
      <Match when={props.kind === 'warning'}><Message tone="warning" text={props.text} /></Match>
      <Match when={props.kind === 'prompt'}><pre class="settings-view-pack-prompt">{props.text}</pre></Match>
    </Switch>
  );
}

function PackApproval(props: PackApprovalProps): JSX.Element {
  const glyphPath = createMemo(() => props.view()?.glyphPath ?? '');
  const isBusy = createMemo(() => props.status()?.tone === 'busy');
  const prFlowLines = createMemo(() => {
    const prFlows = props.view()?.row.prFlows;
    return prFlows ? approvalDetailLines(prFlows) : [];
  });

  return (
    <Show when={props.view()} fallback={<p class="pack-approval-note">No pack named {props.packName} is loaded here.</p>}>
      {(view) => (
        <>
          <div class="pack-approval-heading">
            <span class="pack-approval-glyph" aria-hidden="true">{createLineIcon(glyphPath(), '1.5')}</span>
            <h2 class="pack-approval-title">{view().title}</h2>
            <Tag text={view().stateLabel} tone={view().stateTone} shape="pill" />
          </div>
          <Show when={view().row.description}>
            {(description) => <p class="pack-approval-description">{description()}</p>}
          </Show>
          <Show
            when={view().isApproved}
            fallback={
              <>
                <For each={view().grantSections}>
                  {(section) => (
                    <section class="pack-approval-section">
                      <h3 class="pack-approval-section-title">{section.title}</h3>
                      <ul class="pack-approval-grants">
                        <For each={section.items}>
                          {(item) => (
                            <li class="pack-approval-grant">
                              {item.text}
                              <Show when={item.detail}>
                                {(detail) => <>{' '}<span class="pack-approval-grant-detail">{detail()}</span></>}
                              </Show>
                            </li>
                          )}
                        </For>
                      </ul>
                    </section>
                  )}
                </For>
                <For each={view().row.errors}>{(error) => <ErrorLine text={error} />}</For>
              </>
            }
          >
            <Show when={view().isOffHere} fallback={<p class="pack-approval-note">{props.packName} is approved and in use.</p>}>
              <p class="pack-approval-note pack-approval-off">Off until this machine has {view().row.missingRequires.join(', ')}. Settings still save.</p>
            </Show>
          </Show>
          <Disclosure class="pack-approval-details" summary="Exact commands and files">
            <For each={view().detailLines} keyed={false}>
              {(line) => <PackDetailLine kind={line().kind} text={line().text} />}
            </For>
            <For each={prFlowLines()} keyed={false}>
              {(line) => <Dynamic component={line().tag} class={line().className}>{line().text}</Dynamic>}
            </For>
          </Disclosure>
          <Show
            when={view().isApproved}
            fallback={
              <>
                <ActionStatusLine class="pack-approval-status" tone={props.status()?.tone ?? null} text={props.status()?.text ?? ''} />
                <div class="pack-approval-actions">
                  <span class="pack-approval-trust">Any change to its files asks again.</span>
                  <Button variant="secondary" size="small" label="Dismiss" disabled={isBusy()} onClick={() => props.dismiss(view().row)} />
                  <Button variant="primary" size="small" label="Approve" action="pack-approve" disabled={!view().isApprovable || isBusy()} onClick={() => props.approve(view().row)} />
                </div>
              </>
            }
          >
            <div class="pack-approval-actions">
              <Show when={view().hasPanel}>
                <Button variant="secondary" size="small" label="Open panel" onClick={() => props.openPanel(props.packName)} />
              </Show>
            </div>
          </Show>
        </>
      )}
    </Show>
  );
}

export function mountPackApproval(props: PackApprovalProps): HTMLElement {
  const groupLabel = `Approve the pack ${props.packName}`;
  const host = (<fieldset class="pack-approval" aria-label={groupLabel} />) as HTMLFieldSetElement;
  mountIsland(host, () => <PackApproval {...props} />);
  return host;
}
