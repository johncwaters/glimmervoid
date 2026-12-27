import { For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { capitalized } from '#shared/pack-approval.ts';
import type { PackGrantSection } from '#shared/pack-approval.ts';
import { Disclosure } from '../ui/Disclosure.tsx';
import { SectionHeading } from '../ui/SectionHeading.tsx';

interface PackGrantsProps {
  sections: readonly PackGrantSection[];
}

export function PackGrants(props: PackGrantsProps): JSX.Element {
  return (
    <For each={props.sections} keyed={(section) => section.title}>
      {(section) => (
        <section class="pack-page-group">
          <div class="pack-page-group-head">
            <SectionHeading title={section().title} level={3} tone="muted" count={section().items.length} />
          </div>
          <ul class="pack-page-rows">
            <For each={section().items} keyed={false}>
              {(item) => (
                <li class="pack-page-row">
                  <div class="pack-page-row-text">
                    <p class="pack-page-row-title">{item().text}</p>
                    <Show when={item().detail}>{(detail) => <p class="pack-page-row-detail">{capitalized(detail())}</p>}</Show>
                  </div>
                  <For each={item().folds} keyed={false}>
                    {(fold) => (
                      <Disclosure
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
