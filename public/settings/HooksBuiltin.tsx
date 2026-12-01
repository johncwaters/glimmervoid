import { For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { BUILTIN_HINT, BUILTIN_TITLE, agentGroupTitle, builtinCountOf, builtinGroupsOf, builtinLine } from '../hooks-view-core.ts';
import type { HooksReport } from '../hooks-view-core.ts';
import { Disclosure } from '../ui/Disclosure.tsx';
import { HooksSectionDisclosure } from './HooksSectionDisclosure.tsx';

export function HooksBuiltin(props: { report: HooksReport | null }): JSX.Element {
  return (
    <HooksSectionDisclosure title={`${BUILTIN_TITLE} (${builtinCountOf(props.report)})`} hint={BUILTIN_HINT}>
      <div class="hooks-agent-groups">
        <For each={builtinGroupsOf(props.report)} keyed={(group) => group.agentId}>
          {(group) => (
            <Disclosure summary={agentGroupTitle(group())} summaryClass="hooks-agent-group-summary">
              <div class="hooks-list">
                <Show when={group().unavailableReason !== null}>
                  <p class="hooks-row-meta">{group().unavailableReason}</p>
                </Show>
                <For each={group().rows} keyed={false}>
                  {(row) => (
                    <article class="hooks-row hooks-row-builtin">
                      <div class="hooks-row-main">
                        <span class="hooks-row-event">{builtinLine(row())}</span>
                        <p class="hooks-row-meta">{row().purpose}</p>
                      </div>
                    </article>
                  )}
                </For>
              </div>
            </Disclosure>
          )}
        </For>
      </div>
    </HooksSectionDisclosure>
  );
}
