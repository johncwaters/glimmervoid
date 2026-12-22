import { For, Show } from 'solid-js';
import type { Accessor } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { mountIsland } from '../ui/island.ts';
import { PageHeader } from '../ui/PageHeader.tsx';
import { TextInput } from '../ui/TextInput.tsx';
import { PackPage } from './PackPage.tsx';
import type { PackPageProps } from './PackPage.tsx';
import { PacksCatalogSection } from './PacksCatalogSection.tsx';
import { PacksCatalogSources } from './PacksCatalogSources.tsx';
import { PACKS_TRUST_LINE, LOADING_PACKS_TEXT } from './packs-catalog-core.ts';
import type { CatalogActionHandlers, CatalogCard, PacksCatalogView } from './packs-catalog-core.ts';
import { Message } from '../ui/Message.tsx';
import { EmptyState } from '../ui/EmptyState.tsx';

interface PacksCatalogProps {
  view: Accessor<PacksCatalogView | null>;
  searchText: Accessor<string>;
  draftSourceUrl: Accessor<string>;
  isSourcesOpen: Accessor<boolean>;
  handlers: CatalogActionHandlers;
  isPageOpen: Accessor<boolean>;
  page: PackPageProps;
  onOpenPack: (card: CatalogCard) => void;
  onSearchInput: (text: string) => void;
  onSourcesToggle: (isOpen: boolean) => void;
  onDraftSourceUrlInput: (url: string) => void;
  onDraftSourceUrlKeyDown: (key: string) => void;
  onAddSource: () => void;
}

function PacksCatalog(props: PacksCatalogProps): JSX.Element {
  return (
    <>
      <div class="packs-list" hidden={props.isPageOpen()}>
        <PageHeader
          title="Packs"
          description={PACKS_TRUST_LINE}
          actions={
            <TextInput
              type="search"
              class="packs-search"
              placeholder="Search packs"
              label="Search packs"
              value={props.searchText()}
              onInput={(text) => props.onSearchInput(text)}
            />
          }
        />
        <div class="packs-body">
          <Show when={props.view()} fallback={<EmptyState text={LOADING_PACKS_TEXT} />}>
            {(view) => (
              <>
                <For each={view().warnings} keyed={false}>
                  {(warning) => <Message tone="warning" text={warning()} />}
                </For>
                <PacksCatalogSection title="Installed" section={view().installed} onOpen={props.onOpenPack} />
                <PacksCatalogSection title="Discover" section={view().discover} onOpen={props.onOpenPack} />
                <PacksCatalogSources
                  sources={view().sources}
                  isOpen={props.isSourcesOpen()}
                  draftSourceUrl={props.draftSourceUrl()}
                  handlers={props.handlers}
                  onToggle={props.onSourcesToggle}
                  onDraftSourceUrlInput={props.onDraftSourceUrlInput}
                  onDraftSourceUrlKeyDown={props.onDraftSourceUrlKeyDown}
                  onAddSource={props.onAddSource}
                />
              </>
            )}
          </Show>
        </div>
      </div>
      <Show when={props.isPageOpen()}><PackPage {...props.page} /></Show>
    </>
  );
}

export function mountPacksCatalog(props: PacksCatalogProps): HTMLElement {
  const host = (<div class="packs-content" />) as HTMLDivElement;
  mountIsland(host, () => <PacksCatalog {...props} />);
  return host;
}
