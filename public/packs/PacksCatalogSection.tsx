import { For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { EmptyState } from '../ui/EmptyState.tsx';
import { SectionHeading } from '../ui/SectionHeading.tsx';
import { PacksCatalogCard } from './PacksCatalogCard.tsx';
import type { CatalogActionHandlers, CatalogSection } from './packs-catalog-core.ts';

interface PacksCatalogSectionProps {
  title: string;
  section: CatalogSection;
  handlers: CatalogActionHandlers;
}

export function PacksCatalogSection(props: PacksCatalogSectionProps): JSX.Element {
  return (
    <>
      <div class="packs-section-heading">
        <SectionHeading title={props.title} level={2} count={props.section.cards.length} />
      </div>
      <Show when={props.section.cards.length > 0} fallback={<EmptyState text={props.section.emptyText} />}>
        <div class="packs-grid">
          <For each={props.section.cards} keyed={(card) => card.key}>
            {(card) => <PacksCatalogCard card={card()} handlers={props.handlers} />}
          </For>
        </div>
      </Show>
    </>
  );
}
