import { For, Match, Show, Switch, createMemo, onSettled } from 'solid-js';
import type { Accessor } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { REPO_SLUG } from '#shared/repo.ts';
import type { SettingsSection, SettingsSetting } from '#shared/settings/registry.ts';
import { isExperimentalSection, SETTINGS_REGISTRY } from '#shared/settings/registry.ts';
import { renderFlyingAnimalsGallery } from '../flying-animals-gallery.ts';
import { GESTURE_GUIDE } from '../gestures/gesture-bar-core.ts';
import { HostReadyRows } from '../host-ready/HostReadyRows.tsx';
import { CommitSigningControls, CommitSigningExtra } from '../secrets/CommitSigning.tsx';
import { createCommitSigningSection } from '../secrets/commit-signing.ts';
import { GithubConnectControls, GithubConnectDeviceCode } from '../secrets/GithubConnect.tsx';
import { createGithubConnectSection } from '../secrets/github-connect.ts';
import { SecretsPage } from '../secrets/SecretsPage.tsx';
import { currentNextAttentionKeyCode, SHORTCUT_PLATFORM } from '../shortcuts.ts';
import { shortcutGroupsFor } from '../shortcuts-core.ts';
import { StatusLegend } from '../StatusLegend.tsx';
import { Disclosure } from '../ui/Disclosure.tsx';
import { KeyChord, Keycap } from '../ui/Keycap.tsx';
import { Message } from '../ui/Message.tsx';
import { PageHeader } from '../ui/PageHeader.tsx';
import { SectionHeading } from '../ui/SectionHeading.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { Tag } from '../ui/Tag.tsx';
import { HooksPage } from './HooksPage.tsx';
import { DirectorPanel } from './DirectorPanel.tsx';
import { SettingsFileOnlyDetails } from './SettingsSearchResults.tsx';
import { SettingsRowArticle } from './SettingsRow.tsx';
import { ExperimentalTag } from './SettingsRowHeading.tsx';
import { aboutVersionTextOf, pageKindOf, visibleSettingsSplitOf } from './settings-panel-core.ts';
import type { SettingsPanelState } from './settings-panel-core.ts';
import { setAdvancedExpanded, setAnimalGalleryExpanded, setFileOnlyOpen } from './settings-panel-navigation.ts';
import {
  ABOUT_PAGE_ID,
  GITHUB_PAGE_ID,
  HOOKS_PAGE_ID,
  SHORTCUTS_PAGE_ID,
  VAULT_PAGE_ID,
  onPanelChanged,
  replaceSettingsHash,
  settingsPayload,
  storedValues,
  viewMap,
  websiteUrl,
} from './settings-panel-state.ts';
import { SCOPE_LABELS, childSectionsOf, fileOnlySearchCard, pageScopeOf, pageSectionsOf, rowChipsOf } from './settings-view-core.ts';

type PanelStateAccessor = Accessor<SettingsPanelState>;

const FLYING_ANIMALS_SETTING_ID = 'flying-animals';
const SPECIAL_PAGE_IDS = { shortcuts: SHORTCUTS_PAGE_ID, about: ABOUT_PAGE_ID, hooks: HOOKS_PAGE_ID };
const PAGE_LEADS: Readonly<Record<string, () => JSX.Element>> = {
  [GITHUB_PAGE_ID]: GithubLead,
};
const PAGE_TAILS: Readonly<Record<string, () => JSX.Element>> = {
  [VAULT_PAGE_ID]: SecretsPage,
  'machine-sessions': DirectorPanel,
};

function GithubLead(): JSX.Element {
  let hostElement: HTMLDivElement | undefined;
  const githubSection = createGithubConnectSection({ isShown: () => hostElement?.isConnected === true });
  const signingSection = createCommitSigningSection({ isShown: () => hostElement?.isConnected === true });
  onSettled(() => {
    githubSection.start();
    signingSection.start();
    return () => {
      githubSection.dispose();
      signingSection.dispose();
    };
  });
  return (
    <div ref={(element) => { hostElement = element; }}>
      <HostReadyRows
        rowSlots={{
          github: {
            controls: () => <GithubConnectControls section={githubSection} reservesConnect />,
            extra: () => <GithubConnectDeviceCode section={githubSection} />,
          },
          'commit-signing': {
            controls: () => <CommitSigningControls section={signingSection} />,
            extra: () => <CommitSigningExtra section={signingSection} />,
          },
        }}
      />
    </div>
  );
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
  return (
    <Disclosure
      class="settings-view-animal-gallery"
      summary="Animal gallery"
      open={props.panelState().isAnimalGalleryExpanded}
      onToggle={setAnimalGalleryExpanded}
      body={renderFlyingAnimalsGallery}
    />
  );
}

function SettingsAdvanced(props: { settings: SettingsSetting[]; panelState: PanelStateAccessor }): JSX.Element {
  return (
    <Disclosure class="settings-view-advanced" summary="Advanced" open={props.panelState().isAdvancedExpanded} onToggle={setAdvancedExpanded}>
      <For each={props.settings}>{(setting) => <SettingsRowArticle setting={setting} />}</For>
    </Disclosure>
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

function SettingsFileOnly(props: { page: SettingsSection; panelState: PanelStateAccessor }): JSX.Element {
  const sectionIds = pageSectionsOf(viewMap, props.page).map((section) => section.id);
  const fileOnlySettings = SETTINGS_REGISTRY.fileOnly.filter((entry) => sectionIds.includes(entry.group ?? ''));
  return (
    <Show when={fileOnlySettings.length > 0}>
      <Disclosure
        summary="Settings in config.json only"
        class="settings-view-file-only"
        open={props.panelState().fileOnlyOpenPageId === props.page.id}
        onToggle={(isOpen) => setFileOnlyOpen(props.page.id, isOpen)}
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
  const isExperimental = isExperimentalSection(props.page);
  return (
    <>
      <PageHeader
        title={props.page.title}
        titleRef={(title) => title.addEventListener('click', () => replaceSettingsHash(props.page.id))}
        badge={isExperimental ? <ExperimentalTag /> : undefined}
        description={props.page.description}
        actions={<Tag text={SCOPE_LABELS[pageScopeOf(props.page)]} tone="neutral" />}
      />
      <Show when={isExperimental}>
        <Message tone="warning" text="Experimental: this may change or break between releases." />
      </Show>
    </>
  );
}

function SettingsSectionBody(props: { section: SettingsSection; panelState: PanelStateAccessor }): JSX.Element {
  const kind = pageKindOf(props.section.id, SPECIAL_PAGE_IDS);
  const SectionLead = PAGE_LEADS[props.section.id];
  return (
    <Switch>
      <Match when={kind === 'shortcuts'}>
        <SettingsShortcutGroups />
        <StatusLegend />
      </Match>
      <Match when={kind === 'about'}><SettingsAbout /></Match>
      <Match when={kind === 'hooks'}><HooksPage /></Match>
      <Match when={kind === 'standard'}>
        {SectionLead ? <SectionLead /> : null}
        <SettingsStack page={props.section} panelState={props.panelState} />
      </Match>
    </Switch>
  );
}

function SettingsGroup(props: { group: SettingsSection; page: SettingsSection; panelState: PanelStateAccessor }): JSX.Element {
  const groupScope = pageScopeOf(props.group);
  return (
    <section class="settings-view-group" data-settings-group={props.group.id}>
      <SectionHeading
        level={2}
        tone="strong"
        title={props.group.title}
        hint={props.group.description}
        actions={groupScope === pageScopeOf(props.page) ? undefined : <Tag text={SCOPE_LABELS[groupScope]} tone="neutral" />}
      />
      <SettingsSectionBody section={props.group} panelState={props.panelState} />
    </section>
  );
}

export function SettingsPage(props: { page: SettingsSection; panelState: PanelStateAccessor }): JSX.Element {
  const PageTail = PAGE_TAILS[props.page.id];
  return (
    <>
      <SettingsPageHeader page={props.page} />
      <SettingsSectionBody section={props.page} panelState={props.panelState} />
      <For each={childSectionsOf(viewMap, props.page.id)}>
        {(group) => <SettingsGroup group={group} page={props.page} panelState={props.panelState} />}
      </For>
      {PageTail ? <PageTail /> : null}
      <SettingsFileOnly page={props.page} panelState={props.panelState} />
    </>
  );
}
