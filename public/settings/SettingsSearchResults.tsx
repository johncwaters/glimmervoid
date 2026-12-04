import { For, Show, untrack } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { CopyButton } from '../ui/CopyButton.tsx';
import { Pressable } from '../ui/Pressable.tsx';
import { Tag } from '../ui/Tag.tsx';
import { searchResultsDisplayOf } from './settings-panel-core.ts';
import type { HighlightedTextPart } from './settings-panel-core.ts';
import { chooseSearchResult, searchResultsOf } from './settings-panel-navigation.ts';
import { settingsPayload, viewMap } from './settings-panel-state.ts';
import type { SettingsRowChip } from './settings-view-core.ts';

function HighlightedParts(props: { parts: HighlightedTextPart[] }): JSX.Element {
  return (
    <For each={props.parts}>
      {(part) => (part.isMatch ? <mark class="settings-view-search-highlight">{part.text}</mark> : part.text)}
    </For>
  );
}

export function SettingsFileOnlyDetails(props: { currentText: string | null; defaultText: string; chips: SettingsRowChip[]; jsonFragment: string | null }): JSX.Element {
  return (
    <>
      <Show when={props.currentText !== null}><span class="settings-view-search-current">{props.currentText}</span></Show>
      <span class="settings-view-search-default">{props.defaultText}</span>
      <div class="settings-view-chips">
        <For each={props.chips}>{(chip) => <Tag text={chip.text} tone={chip.kind === 'scope' ? 'neutral' : 'muted'} />}</For>
      </div>
      <p class="settings-view-list-hint">Edit in config.json or with glimmervoid settings set.</p>
      <Show when={props.jsonFragment}>
        {(jsonFragment) => (
          <div class="settings-view-control-foot">
            <CopyButton variant="quiet" size="small" label="Copy as JSON" action="copy-json" text={jsonFragment} />
          </div>
        )}
      </Show>
    </>
  );
}

export function SettingsSearchResults(props: { query: string }): JSX.Element {
  const query = untrack(() => props.query);
  const rows = searchResultsDisplayOf(viewMap, searchResultsOf(query), settingsPayload);
  return (
    <>
      <div class="settings-view-section-header">
        <h1 class="settings-view-section-title">Settings search</h1>
        <p class="settings-view-section-description">{`${rows.length} ${rows.length === 1 ? 'result' : 'results'} for "${query}"`}</p>
      </div>
      <Show when={rows.length > 0} fallback={<p class="settings-empty settings-view-search-empty">No settings found.</p>}>
        <ol class="settings-view-search-results" aria-label="Settings search results">
          <For each={rows}>
            {(row) => {
              const title = <span class="settings-view-setting-title"><HighlightedParts parts={row.titleParts} /></span>;
              return (
                <li class={row.isFileOnly ? 'settings-view-search-result settings-view-search-file-only' : 'settings-view-search-result'} data-setting-id={row.searchResult.setting.id} tabindex="-1">
                  <p class="settings-view-search-breadcrumb"><HighlightedParts parts={row.breadcrumbParts} /></p>
                  <Show when={!row.isFileOnly} fallback={title}>
                    <Pressable class="settings-view-search-open" onClick={() => chooseSearchResult(row.searchResult)}>{title}</Pressable>
                  </Show>
                  <p class="settings-view-setting-description"><HighlightedParts parts={row.descriptionParts} /></p>
                  <code class="settings-view-key-path"><HighlightedParts parts={row.pathParts} /></code>
                  <Show when={row.extraHintParts}>{(extraHintParts) => <p class="settings-view-list-hint"><HighlightedParts parts={extraHintParts()} /></p>}</Show>
                  <Show when={row.isFileOnly}>
                    <SettingsFileOnlyDetails currentText={row.fileOnlyCurrentText} defaultText={row.fileOnlyDefaultText ?? ''} chips={row.fileOnlyChips} jsonFragment={row.fileOnlyJsonFragment} />
                  </Show>
                </li>
              );
            }}
          </For>
        </ol>
      </Show>
    </>
  );
}
