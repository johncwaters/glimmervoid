import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { Tag } from '../ui/Tag.tsx';
import { CatalogActions } from './CatalogActions.tsx';
import { PackCardPreview } from './PackCardPreview.tsx';
import type { CatalogActionHandlers, CatalogCard } from './packs-catalog-core.ts';

interface PacksCatalogCardProps {
  card: CatalogCard;
  handlers: CatalogActionHandlers;
}

export function PacksCatalogCard(props: PacksCatalogCardProps): JSX.Element {
  return (
    <article class="packs-card" data-pack-state={props.card.packState}>
      <PackCardPreview preview={props.card.preview} />
      <div class="packs-card-titles">
        <div class="packs-card-name-line">
          <h3 class="packs-card-name">{props.card.title}</h3>
          <Show when={props.card.chip}>
            {(chip) => <Tag text={chip().text} tone={chip().tone} shape="pill" />}
          </Show>
        </div>
        <p class="packs-card-meta">{props.card.metaText}</p>
      </div>
      <div class="packs-card-body">
        <Show when={props.card.problemText}>
          {(problemText) => <p class="packs-card-problem">{problemText()}</p>}
        </Show>
        <Show when={props.card.descriptionText}>
          {(descriptionText) => <p class="packs-card-description">{descriptionText()}</p>}
        </Show>
      </div>
      <div class="packs-card-actions">
        <CatalogActions buttons={props.card.buttons} statusKey={props.card.statusKey} handlers={props.handlers} />
      </div>
    </article>
  );
}
