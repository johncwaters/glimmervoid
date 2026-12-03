import { For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { ActionStatusLine } from '../ui/ActionStatusLine.tsx';
import { Button } from '../ui/Button.tsx';
import { Disclosure } from '../ui/Disclosure.tsx';
import { TextInput } from '../ui/TextInput.tsx';
import { CatalogActions } from './CatalogActions.tsx';
import { ADD_SOURCE_STATUS_KEY } from './packs-catalog-core.ts';
import type { CatalogActionHandlers, CatalogSource } from './packs-catalog-core.ts';

interface PacksCatalogSourcesProps {
  sources: readonly CatalogSource[];
  isOpen: boolean;
  draftSourceUrl: string;
  handlers: CatalogActionHandlers;
  onToggle: (isOpen: boolean) => void;
  onDraftSourceUrlInput: (url: string) => void;
  onDraftSourceUrlKeyDown: (key: string) => void;
  onAddSource: () => void;
}

export function PacksCatalogSources(props: PacksCatalogSourcesProps): JSX.Element {
  return (
    <Disclosure
      class="packs-sources"
      summaryClass="packs-sources-summary"
      bodyClass="packs-sources-body"
      marker="chevron"
      open={props.isOpen}
      onToggle={(isOpen) => props.onToggle(isOpen)}
      summary={(
        <>
          <h2 class="packs-section-title">Sources</h2>
          <span class="packs-section-count">{String(props.sources.length)}</span>
        </>
      )}
    >
      <div class="settings-view-pack-source-add">
        <TextInput
          type="url"
          value={props.draftSourceUrl}
          placeholder="https://github.com/owner/packs"
          label="Git URL of a pack source"
          onInput={(url) => props.onDraftSourceUrlInput(url)}
          onKeyDown={(event) => props.onDraftSourceUrlKeyDown(event.key)}
        />
        <Button
          variant="secondary"
          label="Add source"
          action="pack-source-add"
          disabled={props.handlers.isBusy(ADD_SOURCE_STATUS_KEY)}
          onClick={() => props.onAddSource()}
        />
        <ActionStatusLine
          class="settings-view-pack-status"
          tone={props.handlers.statusLineOf(ADD_SOURCE_STATUS_KEY).tone}
          text={props.handlers.statusLineOf(ADD_SOURCE_STATUS_KEY).text}
        />
      </div>
      <For each={props.sources} keyed={(source) => source.key}>
        {(source) => (
          <article class="settings-view-setting settings-view-pack">
            <div class="settings-view-setting-text">
              <div class="settings-view-setting-heading">
                <h2 class="settings-view-setting-title">{source().title}</h2>
              </div>
              <p class="settings-view-setting-description">{source().description}</p>
              <Show when={source().error}>
                {(error) => <p class="settings-view-warning">{error()}</p>}
              </Show>
            </div>
            <div class="settings-view-setting-control">
              <CatalogActions buttons={source().buttons} statusKey={source().statusKey} handlers={props.handlers} />
            </div>
          </article>
        )}
      </For>
    </Disclosure>
  );
}
