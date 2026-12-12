import { For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { capitalized } from '#shared/pack-approval.ts';
import type { PackGrantSection } from '#shared/pack-approval.ts';
import { Disclosure } from '../ui/Disclosure.tsx';

interface PackGrantsProps {
  sections: readonly PackGrantSection[];
}

export function PackGrants(props: PackGrantsProps): JSX.Element {
  return (
    <For each={props.sections} keyed={(section) => section.title}>
      {(section) => (
        <section class="pack-page-group">
          <h3 class="pack-page-group-title">{section().title}</h3>
          <ul class="pack-page-rows">
            <For each={section().items} keyed={false}>
              {(item) => (
                <li class="pack-page-row">
                  <p class="pack-page-row-title">{item().text}</p>
                  <Show when={item().detail}>{(detail) => <p class="pack-page-row-detail">{capitalized(detail())}</p>}</Show>
                  <For each={item().folds} keyed={false}>
                    {(fold) => (
                      <Disclosure
                        marker="chevron"
                        class="pack-page-fold"
                        summary={fold().label}
                        body={<pre class="pack-page-code">{fold().text}</pre>}
                      />
                    )}
                  </For>
                </li>
              )}
            </For>
          </ul>
        </section>
      )}
    </For>
  );
}
