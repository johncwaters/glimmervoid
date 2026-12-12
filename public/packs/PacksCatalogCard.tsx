import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { Pressable } from '../ui/Pressable.tsx';
import { Tag } from '../ui/Tag.tsx';
import { PackCover } from './PackCover.tsx';
import type { CatalogCard } from './packs-catalog-core.ts';

interface PacksCatalogCardProps {
  card: CatalogCard;
  onOpen: (card: CatalogCard) => void;
}

export function PacksCatalogCard(props: PacksCatalogCardProps): JSX.Element {
  return (
    <Pressable class="packs-card" data-action="open-pack-page" data-pack-name={props.card.packName} data-pack-state={props.card.packState} onClick={() => props.onOpen(props.card)}>
      <PackCover cover={props.card.cover} />
      <span class="packs-card-text">
        <span class="packs-card-name-line">
          <span class="packs-card-name">{props.card.title}</span>
          <Show when={props.card.chip}>
            {(chip) => <Tag text={chip().text} tone={chip().tone} shape="pill" />}
          </Show>
        </span>
        <span class="packs-card-meta">{props.card.metaText}</span>
        <Show when={props.card.problemText} fallback={<span class="packs-card-description">{props.card.descriptionText}</span>}>
          {(problemText) => <span class="packs-card-problem">{problemText()}</span>}
        </Show>
      </span>
    </Pressable>
  );
}
