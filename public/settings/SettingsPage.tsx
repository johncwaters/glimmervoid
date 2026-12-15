import { For, Match, Show, Switch, createMemo, onSettled } from 'solid-js';
import type { Accessor } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { REPO_SLUG } from '#shared/repo.ts';
import type { SettingsSection, SettingsSetting } from '#shared/settings/registry.ts';
import { isExperimentalSection, SETTINGS_REGISTRY } from '#shared/settings/registry.ts';
import { MACHINE_HOME } from '#shared/settings/machine-sections.ts';
import { FEATURE_SURFACE_RULES, OPTIONAL_FEATURE_SURFACES } from '../feature-surfaces-core.ts';
import type { FeatureSurfaceRule } from '../feature-surfaces-core.ts';
import { renderFlyingAnimalsGallery } from '../flying-animals-gallery.ts';
import { GESTURE_GUIDE } from '../gestures/gesture-bar-core.ts';
import { buildHostReadyRows } from '../host-ready/host-ready-rows.ts';
import { CommitSigning } from '../secrets/CommitSigning.tsx';
import { GithubConnect } from '../secrets/GithubConnect.tsx';
import { SecretsPage } from '../secrets/SecretsPage.tsx';
import { PACKS_TAB_HASH } from '../state/packs-core.ts';
import { createSettingsLink } from '../settings-link.ts';
import { currentNextAttentionKeyCode, SHORTCUT_PLATFORM } from '../shortcuts.ts';
import { shortcutGroupsFor } from '../shortcuts-core.ts';
import { renderPrStatusLegend, renderStatusLegend } from '../status-legend.ts';
import { Disclosure } from '../ui/Disclosure.tsx';
import { KeyChord, Keycap } from '../ui/Keycap.tsx';
import { Pressable } from '../ui/Pressable.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { Tag } from '../ui/Tag.tsx';
import { HooksPage } from './HooksPage.tsx';
import { SettingsFileOnlyDetails } from './SettingsSearchResults.tsx';
import { SettingsRowArticle } from './SettingsRow.tsx';
import { ExperimentalTag } from './SettingsRowHeading.tsx';
import { settingsFeatureTabViews } from './settings-panel-bridge.ts';
import { aboutVersionTextOf, featureListRowsOf, pageKindOf, visibleSettingsSplitOf } from './settings-panel-core.ts';
import type { SettingsPanelState } from './settings-panel-core.ts';
import { setFileOnlyOpen, toggleAdvancedSettings, toggleAnimalGallery } from './settings-panel-navigation.ts';
import {
  ABOUT_PAGE_ID,
  FEATURES_PAGE_ID,
  GITHUB_PAGE_ID,
  HOOKS_PAGE_ID,
  PACKS_PAGE_ID,
  SHORTCUTS_PAGE_ID,
  VAULT_PAGE_ID,
  onPanelChanged,
  replaceSettingsHash,
  settingById,
  settingsPayload,
  storedValue,
  storedValues,
  viewMap,
  websiteUrl,
} from './settings-panel-state.ts';
import { SCOPE_LABELS, fileOnlySearchCard, pageScopeOf, rowChipsOf } from './settings-view-core.ts';

type PanelStateAccessor = Accessor<SettingsPanelState>;

const FLYING_ANIMALS_SETTING_ID = 'flying-animals';
const SPECIAL_PAGE_IDS = { shortcuts: SHORTCUTS_PAGE_ID, about: ABOUT_PAGE_ID, features: FEATURES_PAGE_ID, hooks: HOOKS_PAGE_ID };
const LEAD_AFTER_STACK_PAGE_IDS: ReadonlySet<string> = new Set([VAULT_PAGE_ID]);
const PAGE_LEADS: Readonly<Record<string, () => JSX.Element>> = {
  [PACKS_PAGE_ID]: SettingsPacksLead,
  [VAULT_PAGE_ID]: SecretsPage,
  [GITHUB_PAGE_ID]: GithubPage,
};

function SettingsPacksLead(): JSX.Element {
  return (
    <p class="settings-view-section-description">
      Install, approve and remove packs in the <a href={PACKS_TAB_HASH}>Packs tab</a>. Below are the extra folders Glimmervoid loads packs from.
    </p>
  );
}

function GithubPage(): JSX.Element {
  return (
    <div class="settings-view-stack">
      <GithubConnect />
      <CommitSigning />
    </div>
  );
}

function featureTabLabel(rule: FeatureSurfaceRule): string | undefined {
  return settingsFeatureTabViews().find((view) => view.gate !== undefined && 'fromSettings' in view.gate && view.gate.fromSettings === rule)?.label;
}

function ExternalLink(props: { label: string; href: string }): JSX.Element {
  return <a class="settings-about-link" href={props.href} target="_blank" rel="noopener">{props.label}</a>;
}

function SettingsAbout(): JSX.Element {
  return (
    <div class="settings-about">
      <span class="settings-about-version">GLIMMERVOID <span class="settings-about-v">{aboutVersionTextOf(__APP_VERSION__)}</span></span>
      <span class="settings-about-links">
        <ExternalLink label="GitHub" href={`https://github.com/${REPO_SLUG}`} />
        <ExternalLink label="Changelog" href={`https://github.com/${REPO_SLUG}/blob/main/CHANGELOG.md`} />
        <ExternalLink label="Website" href={websiteUrl('/')} />
      </span>
    </div>
  );
}

function SettingsFeatureList(): JSX.Element {
  const surfaces = featureListRowsOf(OPTIONAL_FEATURE_SURFACES, viewMap, settingById, storedValue, FEATURE_SURFACE_RULES, featureTabLabel);
  return (
    <ul class="settings-view-stack settings-features">
      <For each={surfaces}>
        {(surface) => (
          <li class="settings-feature">
            <div class="settings-feature-head">
              <span class="settings-feature-name">{surface.tabLabel}</span>
              <Tag text={surface.stateText} tone="neutral" />
            </div>
            <p class="settings-view-section-description">{surface.description}</p>
            {createSettingsLink(surface.sectionId, surface.settingId, surface.settingTitle)}
          </li>
        )}
      </For>
    </ul>
  );
}

function SettingsShortcutGroups(): JSX.Element {
  const shortcutsVersion = createSyncedSignal(0);
  onSettled(() => onPanelChanged((change) => {
    if (change === 'shortcuts') shortcutsVersion.update((count) => count + 1);
  }));
  const groups = createMemo(() => {
    shortcutsVersion.read();
    return shortcutGroupsFor(SHORTCUT_PLATFORM, currentNextAttentionKeyCode());
  });
  return (
    <div class="shortcut-groups settings-view-shortcuts">
      <For each={groups()}>
        {(group) => (
          <div class="shortcut-group">
            <h2 class="settings-view-subsection-title">{group.title}</h2>
            <dl class="shortcut-rows">
              <For each={group.items}>
                {(item) => (
                  <>
                    <dt class="shortcut-label">{item.label}</dt>
                    <dd class="shortcut-keys">
                      <For each={item.combos}>
                        {(chord, chordIndex) => (
                          <>
                            <Show when={chordIndex() > 0}><span class="shortcut-sep">/</span></Show>
                            <KeyChord keys={chord} />
                          </>
                        )}
                      </For>
                    </dd>
                  </>
                )}
              </For>
            </dl>
          </div>
        )}
      </For>
      <GestureGuideGroups />
    </div>
  );
}

function GestureGuideGroups(): JSX.Element {
  return (
    <For each={GESTURE_GUIDE}>
      {(group) => (
        <div class="shortcut-group">
          <h2 class="settings-view-subsection-title">{group.title}</h2>
          <dl class="shortcut-rows">
            <For each={group.rows}>
              {(row) => (
                <>
                  <dt class="shortcut-label">{row.action}</dt>
                  <dd class="shortcut-keys"><Keycap text={row.pose} /></dd>
                </>
              )}
            </For>
          </dl>
        </div>
      )}
    </For>
  );
}

function SettingsAnimalGallery(props: { panelState: PanelStateAccessor }): JSX.Element {
  let gallery: HTMLElement | null = null;
  const shownGallery = createMemo(() => {
    if (props.panelState().isAnimalGalleryExpanded) gallery ??= renderFlyingAnimalsGallery();
    return gallery;
  });
  return (
    <div class="settings-view-advanced settings-view-animal-gallery">
      <Pressable class="dialog-advanced-toggle" text="Animal gallery" aria-controls="settings-view-animal-gallery-panel" aria-expanded={props.panelState().isAnimalGalleryExpanded ? 'true' : 'false'} onClick={toggleAnimalGallery} />
      <div class="dialog-advanced-panel settings-view-advanced-panel" id="settings-view-animal-gallery-panel" hidden={!props.panelState().isAnimalGalleryExpanded}>{shownGallery()}</div>
    </div>
  );
}

function SettingsAdvanced(props: { settings: SettingsSetting[]; panelState: PanelStateAccessor }): JSX.Element {
  return (
    <div class="settings-view-advanced">
      <Pressable class="dialog-advanced-toggle settings-view-advanced-toggle" text="Advanced" aria-expanded={props.panelState().isAdvancedExpanded ? 'true' : 'false'} aria-controls="settings-view-advanced-panel" onClick={toggleAdvancedSettings} />
      <div class="dialog-advanced-panel settings-view-advanced-panel" id="settings-view-advanced-panel" hidden={!props.panelState().isAdvancedExpanded}>
        <For each={props.settings}>{(setting) => <SettingsRowArticle setting={setting} />}</For>
      </div>
    </div>
  );
}

function SettingsStack(props: { page: SettingsSection; panelState: PanelStateAccessor }): JSX.Element {
  const split = visibleSettingsSplitOf(props.page, storedValues, settingsPayload);
  return (
    <div class="settings-view-stack">
      <For each={split.regular}>
        {(setting) => (
          <>
            <SettingsRowArticle setting={setting} />
            <Show when={setting.id === FLYING_ANIMALS_SETTING_ID}><SettingsAnimalGallery panelState={props.panelState} /></Show>
          </>
        )}
      </For>
      <Show when={split.advanced.length > 0}><SettingsAdvanced settings={split.advanced} panelState={props.panelState} /></Show>
    </div>
  );
}

function SettingsFileOnly(props: { pageId: string; panelState: PanelStateAccessor }): JSX.Element {
  const fileOnlySettings = SETTINGS_REGISTRY.fileOnly.filter((entry) => entry.group === props.pageId);
  return (
    <Show when={fileOnlySettings.length > 0}>
      <Disclosure
        summary="Settings in config.json only"
        class="settings-view-file-only"
        open={props.panelState().fileOnlyOpenPageId === props.pageId}
        onToggle={(isOpen) => setFileOnlyOpen(props.pageId, isOpen)}
        body={() => (
          <For each={fileOnlySettings}>
            {(setting) => {
              const card = fileOnlySearchCard(setting, settingsPayload);
              return (
                <div class="settings-view-search-result settings-view-search-file-only">
                  <span class="settings-view-setting-title">{setting.title}</span>
                  <p class="settings-view-setting-description">{setting.description}</p>
                  <code class="settings-view-key-path">{setting.path}</code>
                  <SettingsFileOnlyDetails currentText={card.currentText} defaultText={card.defaultText} chips={rowChipsOf(setting, null)} jsonFragment={card.jsonFragment} />
                </div>
              );
            }}
          </For>
        )}
      />
    </Show>
  );
}

function SettingsPageHeader(props: { page: SettingsSection }): JSX.Element {
  const pageScope = pageScopeOf(props.page.settings);
  const isExperimental = isExperimentalSection(props.page);
  return (
    <header class="settings-view-section-header">
      <div class="settings-view-section-title-row">
        <h1 class="settings-view-section-title" tabindex="-1" ref={(title) => title.addEventListener('click', () => replaceSettingsHash(props.page.id))}>
          {props.page.title}
          <Show when={isExperimental}>{' '}<ExperimentalTag /></Show>
        </h1>
        <Show when={pageScope}>{(scope) => <Tag text={SCOPE_LABELS[scope()]} tone="neutral" />}</Show>
      </div>
      <p class="settings-view-section-description">{props.page.description}</p>
      <Show when={isExperimental}>
        <p class="settings-view-warning settings-view-experimental-caution">Experimental: this may change or break between releases.</p>
      </Show>
    </header>
  );
}

export function SettingsPage(props: { page: SettingsSection; panelState: PanelStateAccessor }): JSX.Element {
  const kind = pageKindOf(props.page.id, SPECIAL_PAGE_IDS);
  const PageLead = PAGE_LEADS[props.page.id];
  const isLeadAfterStack = LEAD_AFTER_STACK_PAGE_IDS.has(props.page.id);
  return (
    <>
      <SettingsPageHeader page={props.page} />
      <Show when={props.page.id === MACHINE_HOME.id}>{buildHostReadyRows().element}</Show>
      <Switch>
        <Match when={kind === 'shortcuts'}>
          <SettingsStack page={props.page} panelState={props.panelState} />
          <SettingsShortcutGroups />
          {[renderStatusLegend(), renderPrStatusLegend()]}
        </Match>
        <Match when={kind === 'about'}><SettingsAbout /></Match>
        <Match when={kind === 'features'}><SettingsFeatureList /></Match>
        <Match when={kind === 'hooks'}><HooksPage /></Match>
        <Match when={kind === 'standard'}>
          {!isLeadAfterStack && PageLead ? <PageLead /> : null}
          <SettingsStack page={props.page} panelState={props.panelState} />
          {isLeadAfterStack && PageLead ? <PageLead /> : null}
          <SettingsFileOnly pageId={props.page.id} panelState={props.panelState} />
        </Match>
      </Switch>
    </>
  );
}
