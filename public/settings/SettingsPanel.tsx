import './settings-panel.css';
import { For, Show, createEffect, createMemo, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { SettingsSection } from '#shared/settings/registry.ts';
import { isExperimentalSection } from '#shared/settings/registry.ts';
import { markAsNotCredential } from '../dom-helpers.ts';
import { isPhoneLayout } from '../form-factor.ts';
import { BACK_ICON_PATH, createLineIcon } from '../svg-dom.ts';
import { Button } from '../ui/Button.tsx';
import { mountIsland } from '../ui/island.ts';
import { Pressable } from '../ui/Pressable.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';
import type { ViewModule } from '../view-registry-core.ts';
import { SettingsPage } from './SettingsPage.tsx';
import { ExperimentalTag } from './SettingsRowHeading.tsx';
import { SettingsSearchResults } from './SettingsSearchResults.tsx';
import { returnToSettingsList } from './settings-panel-bridge.ts';
import { changeSearchQuery, handleNavigationKeydown, refreshSettingsView, selectSection, showMountedSettingsPanel, startSettingsPanel } from './settings-panel-navigation.ts';
import { currentPanelState, onPanelChanged, selectedPage, viewMap } from './settings-panel-state.ts';
import { childSectionsOf, phoneSettingsScreenOf, settingsNavigationGroupsOf, topLevelSectionsOf } from './settings-view-core.ts';

function SettingsNavigationItem(props: { section: SettingsSection; class: string; currentPageId: string | null }): JSX.Element {
  return (
    <Pressable
      class={props.class}
      data-settings-section={props.section.id}
      aria-current={props.currentPageId === null ? undefined : (props.currentPageId === props.section.id ? 'page' : 'false')}
      onClick={() => selectSection(props.section.id, { focusContent: isPhoneLayout() })}
    >
      {props.section.title}
      <Show when={isExperimentalSection(props.section)}>{' '}<ExperimentalTag /></Show>
    </Pressable>
  );
}

function SettingsPanel(): JSX.Element {
  const stateVersion = createSyncedSignal(0);
  const pageGeneration = createSyncedSignal(0);
  const searchGeneration = createSyncedSignal(0);
  const versionByChange = { state: stateVersion, page: pageGeneration, search: searchGeneration };
  onSettled(() => onPanelChanged((change) => {
    if (change !== 'shortcuts') versionByChange[change].update((count) => count + 1);
  }));
  const panelState = createMemo(() => {
    stateVersion.read();
    return currentPanelState();
  });
  const navigationGroups = settingsNavigationGroupsOf(topLevelSectionsOf(viewMap));
  const currentNavigationPageId = createMemo(() => (panelState().searchQuery ? null : panelState().selectedPageId));
  const phoneScreen = createMemo(() => phoneSettingsScreenOf(viewMap, panelState().phoneSectionId, panelState().searchQuery));
  const pageKey = createMemo(() => `${panelState().selectedPageId}:${pageGeneration.read()}`);
  const searchKey = createMemo(() => `${panelState().searchQuery}:${searchGeneration.read()}`);
  let searchInput: HTMLInputElement | undefined;
  createEffect(() => panelState().searchQuery, (searchQuery) => {
    if (searchInput && searchInput.value.trim() !== searchQuery) searchInput.value = searchQuery;
  });
  const bindSearchInput = (input: HTMLInputElement): void => {
    searchInput = markAsNotCredential(input);
    input.addEventListener('input', () => changeSearchQuery(input.value));
    input.addEventListener('keydown', (event) => handleNavigationKeydown(event, true, input));
  };
  const bindNavigation = (navigation: HTMLElement): void => {
    navigation.addEventListener('keydown', (event) => {
      if (searchInput) handleNavigationKeydown(event, false, searchInput);
    });
  };
  return (
    <div class="settings-view-shell" data-settings-screen={phoneScreen()}>
      <div class="settings-view-sidebar">
        <input class="settings-view-search" type="search" placeholder="Search settings" aria-label="Search settings" ref={bindSearchInput} />
        <Button
          variant="secondary"
          label="Settings"
          icon={createLineIcon(BACK_ICON_PATH)}
          action="back-to-settings-list"
          hidden={phoneScreen() !== 'section'}
          ariaLabel="Back to settings sections"
          onClick={returnToSettingsList}
        />
        <nav class="settings-view-nav" aria-label="Settings sections" ref={bindNavigation}>
          <For each={navigationGroups}>
            {(navigationGroup) => (
              <div class="settings-view-nav-group">
                <Show when={navigationGroup.heading}>{(heading) => <div class="settings-view-nav-heading">{heading()}</div>}</Show>
                <For each={navigationGroup.sections}>
                  {(section) => (
                    <>
                      <SettingsNavigationItem section={section} class="settings-view-nav-item" currentPageId={currentNavigationPageId()} />
                      <For each={childSectionsOf(viewMap, section.id)}>
                        {(childSection) => <SettingsNavigationItem section={childSection} class="settings-view-nav-item settings-view-nav-subitem" currentPageId={currentNavigationPageId()} />}
                      </For>
                    </>
                  )}
                </For>
              </div>
            )}
          </For>
        </nav>
      </div>
      <div class="settings-view-content" aria-live="polite">
        <Show
          when={panelState().searchQuery}
          fallback={<For each={[pageKey()]}>{() => <SettingsPage page={selectedPage()} panelState={panelState} />}</For>}
        >
          <For each={[searchKey()]}>{() => <SettingsSearchResults query={panelState().searchQuery} />}</For>
        </Show>
      </div>
    </div>
  );
}

function mountSettingsView(container: HTMLElement) {
  startSettingsPanel();
  container.textContent = '';
  mountIsland(container, () => <SettingsPanel />, { lifecycleHost: document.body });
  showMountedSettingsPanel(container);
}

export const view: ViewModule<HTMLElement> = { mount: mountSettingsView, refresh: refreshSettingsView };
