import './settings-panel.css';
import { renderFlyingAnimalsGallery } from '../flying-animals-gallery.ts';
import { isPhoneLayout, onLayoutChange } from '../form-factor.ts';
import { REPO_SLUG } from '#shared/repo.ts';
import { loadCustomSounds, resolveSoundId } from '../alert-sound.ts';
import { el, markAsNotCredential } from '../dom-helpers.ts';
import { button } from '../ui/button.ts';
import { tag } from '../ui/tag.ts';
import { copyButton } from '../ui/copy-button.ts';
import { createPressable } from '../ui/pressable.ts';
import { disclosure } from '../ui/disclosure.ts';
import { BACK_ICON_PATH, createLineIcon } from '../svg-dom.ts';
import { UPDATES_SECTION_ID } from '../feature-surfaces-core.ts';
import type { SettingsSection, SettingsSetting } from '#shared/settings/registry.ts';
import { isExperimentalSection, SETTINGS_MOVED_SETTINGS, SETTINGS_REGISTRY, SETTINGS_SECTION_ALIASES } from '#shared/settings/registry.ts';
import { MACHINE_HOME } from '#shared/settings/machine-sections.ts';
import type { SettingsSearchMatch, SettingsSearchResult } from '#shared/settings/registry-core.ts';
import { parseSettingsHash, scoreSettingsSearch } from '#shared/settings/registry-core.ts';
import { SCOPE_LABELS, rowChipsOf, childSectionsOf, fileOnlySearchCard, gatesOnPath, isSettingShown, pageScopeOf, pageSectionOf, phoneSettingsScreenOf, settingsNavigationGroupsOf, settingsSearchBreadcrumb, topLevelSectionsOf } from './settings-view-core.ts';
import { createSettingsLink, parseSettingsSearchHash, settingsSearchHash } from '../settings-link.ts';
import { FEATURE_SURFACE_RULES, OPTIONAL_FEATURE_SURFACES } from '../feature-surfaces-core.ts';
import type { FeatureSurfaceRule } from '../feature-surfaces-core.ts';
import type { ViewModule, ViewRefreshReason } from '../view-registry-core.ts';
import { currentNextAttentionKeyCode, SHORTCUT_PLATFORM } from '../shortcuts.ts';
import { keyChord } from '../ui/keycap.ts';
import { shortcutGroupsFor } from '../shortcuts-core.ts';
import { renderPrStatusLegend, renderStatusLegend } from '../status-legend.ts';
import { getSoundId } from '../ui-prefs.ts';
import { onSettingsPayloadChanged, settingsPayloadSnapshot } from '../state/collections/settings.ts';
import { checkUpdatesIfStale, isAwaitingUpdateStatusForAutoCheck, notifyPhoneSettingsScreenChanged, onSettingsUiEvent, returnToSettingsList, setPhoneSettingsScreenProbe, settingsFeatureTabViews, takePendingSettingsActivation } from './settings-panel-bridge.ts';
import type { SettingsUiEvent } from './settings-panel-bridge.ts';
import { onSoundEnabledChange } from '../mute-button.ts';
import { onAgentAccountsChanged, refreshAgentAccounts } from '../agent-logins.ts';
import { buildHostReadyRows } from '../host-ready/host-ready-rows.ts';
import { ABOUT_PAGE_ID, availableSettingsSections, contentEl, FEATURES_PAGE_ID, GITHUB_PAGE_ID, HOOKS_PAGE_ID, PACKS_PAGE_ID, VAULT_PAGE_ID, hydrate, rebuildSettingsViewMap, replaceSettingsHash, selectedPage, setContentEl, setPanelRefresher, setSelectedPage, setSettingsPayload, settingById, settingsPayload, SHORTCUTS_PAGE_ID, STATUS_KEY_PAGE_ID, storedValue, storedValues, viewMap, websiteUrl, refreshReadout, refreshRow, refreshRowFoot, refreshSettingsStatus, refreshVisibleRows } from './settings-panel-state.ts';

import { renderPacksTabLink } from '../packs/packs-catalog.ts';
import { renderGithubPage, renderSecretsPage } from '../secrets/secrets-settings.ts';
import { refreshHooksPage, renderHooksPage } from '../hooks-panel.ts';
import { renderRow } from './SettingsRow.tsx';

type SectionSearchResult = SettingsSearchResult & { section: SettingsSection };

const APPEARANCE_PAGE_ID = 'browser-appearance';
const FLYING_ANIMALS_SETTING_ID = 'flying-animals';
let isAdvancedSettingsExpanded = false;
let isAnimalGalleryExpanded = false;
let rootEl: HTMLElement | null = null;
let settingsViewVisibilityObserver: IntersectionObserver | null = null;
let shellEl: HTMLDivElement | null = null;
let navigationEl: HTMLElement | null = null;
let searchEl: HTMLInputElement | null = null;
let phoneSectionId: string | null = null;
let backButtonEl: HTMLButtonElement | null = null;
let searchQuery = '';


function externalLink(label: string, href: string) {
  const link = el('a', 'settings-about-link', label);
  link.href = href;
  link.target = '_blank';
  link.rel = 'noopener';
  return link;
}

function buildExperimentalTag() {
  const element = tag({ text: 'Experimental', tone: 'warning' });
  element.classList.add('settings-view-experimental-tag');
  return element;
}

function renderChips(setting: SettingsSetting, pageScope: SettingsSetting['scope'] | null) {
  const chips = el('div', 'settings-view-chips');
  for (const chip of rowChipsOf(setting, pageScope)) chips.appendChild(tag({ text: chip.text, tone: chip.kind === 'scope' ? 'neutral' : 'muted' }));
  return chips;
}

function focusControl(row: HTMLElement) {
  const control = row.querySelector<HTMLElement>('.settings-view-setting-control');
  if (!control) return;
  const target = control.querySelector<HTMLElement>('[data-restores-focus="true"]:not([disabled])')
    ?? control.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')
    ?? control.querySelector<HTMLElement>('input:not([disabled]), textarea:not([disabled]), select:not([disabled]), button:not([disabled])');
  target?.focus();
}

function flashSetting(settingId: string) {
  requestAnimationFrame(() => {
    const heading = document.getElementById(settingId);
    const panel = heading?.closest<HTMLElement>('.settings-view-advanced-panel');
    if (panel) {
      isAdvancedSettingsExpanded = true;
      panel.hidden = false;
      contentEl?.querySelector('.settings-view-advanced-toggle')?.setAttribute('aria-expanded', 'true');
    }
    const row = heading?.closest('.settings-view-setting');
    if (!row) return;
    row.scrollIntoView({ block: 'center' });
    row.classList.remove('settings-view-setting-flash');
    requestAnimationFrame(() => row.classList.add('settings-view-setting-flash'));
  });
}

function renderShortcutGroups(container: HTMLElement) {
  container.replaceChildren();
  for (const group of shortcutGroupsFor(SHORTCUT_PLATFORM, currentNextAttentionKeyCode())) {
    const groupEl = el('div', 'shortcut-group');
    groupEl.appendChild(el('h2', 'settings-view-subsection-title', group.title));
    const rows = el('dl', 'shortcut-rows');
    for (const item of group.items) {
      const keys = el('dd', 'shortcut-keys');
      item.combos.forEach((chord, chordIndex) => {
        if (chordIndex > 0) keys.appendChild(el('span', 'shortcut-sep', '/'));
        keys.appendChild(keyChord(chord));
      });
      rows.append(el('dt', 'shortcut-label', item.label), keys);
    }
    groupEl.appendChild(rows);
    container.appendChild(groupEl);
  }
}

function featureTabLabel(rule: FeatureSurfaceRule) {
  return settingsFeatureTabViews().find((view) => view.gate !== undefined && 'fromSettings' in view.gate && view.gate.fromSettings === rule)?.label;
}

function renderFeatureList(container: HTMLElement) {
  const list = el('ul', 'settings-view-stack settings-features');
  for (const surface of OPTIONAL_FEATURE_SURFACES) {
    const section = viewMap.find((entry) => entry.id === surface.sectionId);
    const enableSetting = settingById(surface.settingId);
    const tabLabel = featureTabLabel(FEATURE_SURFACE_RULES[surface.rule]);
    if (!section || !enableSetting || !tabLabel) continue;
    const isOn = storedValue(enableSetting) === true;
    const item = el('li', 'settings-feature');
    const head = el('div', 'settings-feature-head');
    head.append(el('span', 'settings-feature-name', tabLabel), tag({ text: isOn ? 'On' : 'Off', tone: 'neutral' }));
    item.append(head, el('p', 'settings-view-section-description', section.description), createSettingsLink(surface.sectionId, surface.settingId, enableSetting.title));
    list.appendChild(item);
  }
  container.appendChild(list);
}

function renderAbout(container: HTMLElement) {
  const about = el('div', 'settings-about');
  const version = typeof __APP_VERSION__ === 'string' && __APP_VERSION__ ? `v${__APP_VERSION__}` : 'version unknown';
  const versionEl = el('span', 'settings-about-version', 'GLIMMERVOID ');
  versionEl.appendChild(el('span', 'settings-about-v', version));
  const links = el('span', 'settings-about-links');
  links.append(
    externalLink('GitHub', `https://github.com/${REPO_SLUG}`),
    externalLink('Changelog', `https://github.com/${REPO_SLUG}/blob/main/CHANGELOG.md`),
    externalLink('Website', websiteUrl('/')),
  );
  about.append(versionEl, links);
  container.appendChild(about);
}

function syncSoundEnabledValue(enabled: boolean) {
  if (storedValues['pref:soundEnabled'] === enabled) return;
  storedValues['pref:soundEnabled'] = enabled;
  const setting = settingById('alert-sounds-enabled');
  if (setting) refreshRow(setting);
}

function renderAdvancedSettings(advancedSettings: SettingsSetting[]) {
  const advanced = el('div', 'settings-view-advanced');
  const toggle = createPressable('dialog-advanced-toggle settings-view-advanced-toggle', 'Advanced');
  toggle.setAttribute('aria-expanded', String(isAdvancedSettingsExpanded));
  toggle.setAttribute('aria-controls', 'settings-view-advanced-panel');
  const panel = el('div', 'dialog-advanced-panel settings-view-advanced-panel');
  panel.id = 'settings-view-advanced-panel';
  panel.hidden = !isAdvancedSettingsExpanded;
  toggle.addEventListener('click', () => {
    isAdvancedSettingsExpanded = !isAdvancedSettingsExpanded;
    panel.hidden = !isAdvancedSettingsExpanded;
    toggle.setAttribute('aria-expanded', String(isAdvancedSettingsExpanded));
  });
  for (const setting of advancedSettings) panel.append(renderRow(setting));
  advanced.append(toggle, panel);
  return advanced;
}

function renderAnimalGalleryToggle() {
  const disclosure = el('div', 'settings-view-advanced settings-view-animal-gallery');
  const toggle = createPressable('dialog-advanced-toggle', 'Animal gallery');
  toggle.setAttribute('aria-controls', 'settings-view-animal-gallery-panel');
  const panel = el('div', 'dialog-advanced-panel settings-view-advanced-panel');
  panel.id = 'settings-view-animal-gallery-panel';
  const showExpandedState = () => {
    toggle.setAttribute('aria-expanded', String(isAnimalGalleryExpanded));
    panel.hidden = !isAnimalGalleryExpanded;
    if (isAnimalGalleryExpanded && panel.childElementCount === 0) panel.append(renderFlyingAnimalsGallery());
  };
  toggle.addEventListener('click', () => {
    isAnimalGalleryExpanded = !isAnimalGalleryExpanded;
    showExpandedState();
  });
  showExpandedState();
  disclosure.append(toggle, panel);
  return disclosure;
}

function visibleSettingsOf(part: SettingsSection): SettingsSetting[] {
  return part.settings.filter((entry) => isSettingShown(entry, storedValues, settingsPayload));
}

function renderPart(stack: HTMLElement, part: SettingsSection) {
  const visible = visibleSettingsOf(part);
  for (const setting of visible.filter((entry) => entry.access !== 'advanced')) {
    stack.appendChild(renderRow(setting));
    if (setting.id === FLYING_ANIMALS_SETTING_ID) stack.appendChild(renderAnimalGalleryToggle());
  }
  const advancedSettings = visible.filter((entry) => entry.access === 'advanced');
  if (advancedSettings.length > 0) stack.append(renderAdvancedSettings(advancedSettings));
}

function renderFileOnlyCard(setting: (typeof SETTINGS_REGISTRY.fileOnly)[number]) {
  const card = el('div', 'settings-view-search-result settings-view-search-file-only');
  card.append(
    el('span', 'settings-view-setting-title', setting.title),
    el('p', 'settings-view-setting-description', setting.description),
    el('code', 'settings-view-key-path', setting.path),
  );
  appendFileOnlyDetails(card, setting);
  return card;
}

function isFileOnlyDisclosureOpenFor(pageId: string) {
  const shownDisclosure = contentEl?.querySelector<HTMLDetailsElement>('details.settings-view-file-only');
  return shownDisclosure?.dataset.settingsPage === pageId && shownDisclosure.open;
}

function renderFileOnlyDisclosure(groupId: string, isOpen: boolean) {
  const fileOnlySettings = SETTINGS_REGISTRY.fileOnly.filter((entry) => entry.group === groupId);
  if (fileOnlySettings.length === 0) return null;
  const fileOnly = disclosure({
    summary: 'Settings in config.json only',
    body: () => fileOnlySettings.map(renderFileOnlyCard),
    open: isOpen,
  });
  fileOnly.element.classList.add('settings-view-file-only');
  fileOnly.element.dataset.settingsPage = groupId;
  return fileOnly.element;
}

function renderContent() {
  syncPhoneSettingsScreen();
  if (searchQuery) {
    renderSearchContent();
    return;
  }
  if (!contentEl) return;
  const isFileOnlyOpen = isFileOnlyDisclosureOpenFor(selectedPage.id);
  contentEl.textContent = '';
  const header = el('header', 'settings-view-section-header');
  const title = el('h1', 'settings-view-section-title', selectedPage.title);
  title.tabIndex = -1;
  title.addEventListener('click', () => replaceSettingsHash(selectedPage.id));
  const titleRow = el('div', 'settings-view-section-title-row');
  titleRow.appendChild(title);
  const isExperimentalPage = isExperimentalSection(selectedPage);
  if (isExperimentalPage) title.append(' ', buildExperimentalTag());
  const pageScope = pageScopeOf(selectedPage.settings);
  if (pageScope) titleRow.appendChild(tag({ text: SCOPE_LABELS[pageScope], tone: 'neutral' }));
  header.append(titleRow, el('p', 'settings-view-section-description', selectedPage.description));
  if (isExperimentalPage) header.appendChild(el('p', 'settings-view-warning settings-view-experimental-caution', 'Experimental: this may change or break between releases.'));
  contentEl.appendChild(header);
  if (selectedPage.id === MACHINE_HOME.id) contentEl.appendChild(buildHostReadyRows().element);

  if (selectedPage.id === SHORTCUTS_PAGE_ID) {
    const stack = el('div', 'settings-view-stack');
    renderPart(stack, selectedPage);
    contentEl.appendChild(stack);
    const groups = el('div', 'shortcut-groups settings-view-shortcuts');
    renderShortcutGroups(groups);
    contentEl.appendChild(groups);
    return;
  }

  if (selectedPage.id === ABOUT_PAGE_ID) {
    renderAbout(contentEl);
    return;
  }

  if (selectedPage.id === STATUS_KEY_PAGE_ID) {
    contentEl.appendChild(renderStatusLegend());
    contentEl.appendChild(renderPrStatusLegend());
    return;
  }

  if (selectedPage.id === FEATURES_PAGE_ID) {
    renderFeatureList(contentEl);
    return;
  }

  if (selectedPage.id === HOOKS_PAGE_ID) {
    renderHooksPage(contentEl);
    return;
  }

  if (selectedPage.id === PACKS_PAGE_ID) renderPacksTabLink(contentEl);
  if (selectedPage.id === VAULT_PAGE_ID) renderSecretsPage(contentEl);
  if (selectedPage.id === GITHUB_PAGE_ID) renderGithubPage(contentEl);

  const stack = el('div', 'settings-view-stack');
  renderPart(stack, selectedPage);
  contentEl.appendChild(stack);
  const fileOnlyDisclosure = renderFileOnlyDisclosure(selectedPage.id, isFileOnlyOpen);
  if (fileOnlyDisclosure) contentEl.appendChild(fileOnlyDisclosure);
}

function selectSection(
  sectionId: string,
  { focusContent = false, settingId = null, updateHash = true, openPhoneSection = true }: { focusContent?: boolean; settingId?: string | null; updateHash?: boolean; openPhoneSection?: boolean } = {}
) {
  if (updateHash && searchQuery) {
    searchQuery = '';
    if (searchEl) searchEl.value = '';
  }
  const page = pageSectionOf(viewMap, sectionId) ?? selectedPage;
  const isPageChange = selectedPage.id !== page.id;
  if (isPageChange) isAdvancedSettingsExpanded = false;
  setSelectedPage(page);
  markCurrentSection(navigationEl);
  if (openPhoneSection && isPhoneLayout()) phoneSectionId = page.id;
  renderContent();
  if (isPageChange && contentEl) contentEl.scrollTop = 0;
  if (isAlertSoundPage(selectedPage)) reloadCustomSounds();
  if (selectedPage.id === UPDATES_SECTION_ID) checkUpdatesIfStale(settingsPayload.checkForUpdates);
  if (updateHash) replaceSettingsHash(page.id, settingId);
  if (settingId) flashSetting(settingId);
  if (focusContent) contentEl?.querySelector('h1')?.focus();
}

function markCurrentSection(container: Element | null) {
  for (const navItem of container?.querySelectorAll<HTMLElement>('[data-settings-section]') || []) {
    const selected = navItem.dataset.settingsSection === selectedPage.id;
    navItem.setAttribute('aria-current', selected ? 'page' : 'false');
  }
}

function hasSection(result: SettingsSearchResult): result is SectionSearchResult {
  return result.section !== null;
}

function chooseSearchResult(searchResult: SectionSearchResult) {
  if (!searchEl) return;
  searchEl.value = '';
  searchQuery = '';
  renderNavigation();
  selectSection(searchResult.section.id, { settingId: searchResult.setting.id });
}

function searchSettings(query: string) {
  const visibleSections = availableSettingsSections().map((section) => ({
    ...section,
    settings: visibleSettingsOf(section),
  }));
  return scoreSettingsSearch(visibleSections, query, SETTINGS_REGISTRY.fileOnly);
}

function highlightedSearchText(
  tag: 'span' | 'p' | 'code', className: string, text: string, result: SettingsSearchResult, field: SettingsSearchMatch['field'],
) {
  const element = el(tag, className);
  const match = result.matches.find((entry) => entry.field === field);
  const offset = match ? text.indexOf(match.text) : -1;
  if (!match || offset < 0) {
    element.textContent = text;
    return element;
  }
  let cursor = 0;
  for (const span of match.spans) {
    element.append(text.slice(cursor, offset + span.start), el('mark', 'settings-view-search-highlight', text.slice(offset + span.start, offset + span.end)));
    cursor = offset + span.end;
  }
  element.append(text.slice(cursor));
  return element;
}

function appendFileOnlyDetails(row: HTMLElement, setting: SettingsSetting) {
  const { currentText, defaultText, jsonFragment } = fileOnlySearchCard(setting, settingsPayload);
  if (currentText !== null) row.appendChild(el('span', 'settings-view-search-current', currentText));
  row.append(
    el('span', 'settings-view-search-default', defaultText),
    renderChips(setting, null),
    el('p', 'settings-view-list-hint', 'Edit in config.json or with glimmervoid settings set.'),
  );
  if (jsonFragment === null) return;
  const actions = el('div', 'settings-view-control-foot');
  actions.appendChild(copyButton({ variant: 'quiet', size: 'small', label: 'Copy as JSON', action: 'copy-json', text: () => jsonFragment }).element);
  row.appendChild(actions);
}

function renderSearchContent() {
  if (!contentEl) return;
  contentEl.textContent = '';
  const results = searchSettings(searchQuery);
  const header = el('div', 'settings-view-section-header');
  header.append(el('h1', 'settings-view-section-title', 'Settings search'), el('p', 'settings-view-section-description', `${results.length} ${results.length === 1 ? 'result' : 'results'} for "${searchQuery}"`));
  contentEl.appendChild(header);
  if (results.length === 0) {
    contentEl.appendChild(el('p', 'settings-empty settings-view-search-empty', 'No settings found.'));
    return;
  }
  const list = el('ol', 'settings-view-search-results');
  list.setAttribute('aria-label', 'Settings search results');
  for (const result of results) {
    const row = el('li', 'settings-view-search-result');
    row.tabIndex = -1;
    const breadcrumb = settingsSearchBreadcrumb(viewMap, result.section, result.setting);
    row.appendChild(highlightedSearchText('p', 'settings-view-search-breadcrumb', breadcrumb, result, 'section'));
    const title = highlightedSearchText('span', 'settings-view-setting-title', result.setting.title, result, 'title');
    if (hasSection(result)) {
      const open = createPressable('settings-view-search-open');
      open.appendChild(title);
      open.addEventListener('click', () => chooseSearchResult(result));
      row.appendChild(open);
    }
    if (!hasSection(result)) {
      row.classList.add('settings-view-search-file-only');
      row.appendChild(title);
    }
    row.append(
      highlightedSearchText('p', 'settings-view-setting-description', result.setting.description, result, 'description'),
      highlightedSearchText('code', 'settings-view-key-path', result.setting.path, result, 'path'),
    );
    const visibleFields = new Set(['title', 'description', 'path', 'section']);
    if (!result.matches.some((match) => visibleFields.has(match.field))) {
      const match = result.matches.find((entry) => entry.field === 'options') ?? result.matches.find((entry) => entry.field === 'keywords');
      if (match) row.appendChild(highlightedSearchText('p', 'settings-view-list-hint', match.text, result, match.field));
    }
    if (!hasSection(result)) appendFileOnlyDetails(row, result.setting);
    list.appendChild(row);
  }
  contentEl.appendChild(list);
}

function currentPhoneSettingsScreen() {
  return phoneSettingsScreenOf(viewMap, phoneSectionId, searchQuery);
}

function syncPhoneSettingsScreen() {
  if (!shellEl) return;
  const screen = currentPhoneSettingsScreen();
  const hasScreenChanged = shellEl.dataset.settingsScreen !== screen;
  shellEl.dataset.settingsScreen = screen;
  if (backButtonEl) backButtonEl.hidden = screen !== 'section';
  if (!hasScreenChanged) return;
  notifyPhoneSettingsScreenChanged();
}

function returnToList() {
  const previousPageId = selectedPage.id;
  setSearchQuery('');
  navigationEl?.querySelector<HTMLElement>(`[data-settings-section="${previousPageId}"]`)?.focus();
}

function renderNavigationItem(section: SettingsSection, className: string) {
  const navItem = createPressable(className, section.title);
  if (isExperimentalSection(section)) navItem.append(' ', buildExperimentalTag());
  navItem.dataset.settingsSection = section.id;
  navItem.addEventListener('click', () => selectSection(section.id, { focusContent: isPhoneLayout() }));
  return navItem;
}

function renderNavigation() {
  if (!navigationEl || !shellEl) return;
  navigationEl.textContent = '';
  for (const navigationGroup of settingsNavigationGroupsOf(topLevelSectionsOf(viewMap))) {
    const group = el('div', 'settings-view-nav-group');
    if (navigationGroup.heading) group.appendChild(el('div', 'settings-view-nav-heading', navigationGroup.heading));
    for (const section of navigationGroup.sections) {
      group.appendChild(renderNavigationItem(section, 'settings-view-nav-item'));
      for (const childSection of childSectionsOf(viewMap, section.id)) group.appendChild(renderNavigationItem(childSection, 'settings-view-nav-item settings-view-nav-subitem'));
    }
    navigationEl.appendChild(group);
  }
  if (searchQuery) {
    syncPhoneSettingsScreen();
    renderSearchContent();
    return;
  }
  selectSection(selectedPage.id, { updateHash: false, openPhoneSection: false });
}

function setSearchQuery(query: string, { updateHash = true } = {}) {
  searchQuery = query.trim();
  if (searchEl) searchEl.value = query;
  phoneSectionId = null;
  if (updateHash) history.replaceState(history.state, '', settingsSearchHash(searchQuery));
  renderNavigation();
}

function handleNavigationKeydown(event: KeyboardEvent) {
  if (searchQuery && event.key === 'Enter' && event.target === searchEl) {
    const first = searchSettings(searchQuery).find(hasSection);
    if (!first) return;
    event.preventDefault();
    chooseSearchResult(first);
    return;
  }
  if (event.key === 'Escape' && searchQuery) {
    if (!searchEl) return;
    event.preventDefault();
    setSearchQuery('');
    searchEl.focus();
    return;
  }
  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
  if (!navigationEl) return;
  const buttons = [...navigationEl.querySelectorAll('[data-settings-section]')]
    .filter((navItem): navItem is HTMLElement => navItem instanceof HTMLElement);
  const activeElement = document.activeElement;
  if (!(activeElement instanceof HTMLElement)) return;
  const currentIndex = buttons.indexOf(activeElement);
  if (currentIndex < 0) return;
  event.preventDefault();
  const direction = event.key === 'ArrowDown' ? 1 : -1;
  buttons[(currentIndex + direction + buttons.length) % buttons.length].focus();
}

function mountSettingsView(container: HTMLElement) {
  onSoundEnabledChange(syncSoundEnabledValue);
  rootEl = container;
  rootEl.textContent = '';
  shellEl = el('div', 'settings-view-shell');
  const sidebar = el('div', 'settings-view-sidebar');
  searchEl = markAsNotCredential(el('input', 'settings-view-search'));
  searchEl.type = 'search';
  searchEl.placeholder = 'Search settings';
  searchEl.setAttribute('aria-label', 'Search settings');
  navigationEl = el('nav', 'settings-view-nav');
  navigationEl.setAttribute('role', 'navigation');
  navigationEl.setAttribute('aria-label', 'Settings sections');
  backButtonEl = button({
    variant: 'secondary',
    label: 'Settings',
    icon: createLineIcon(BACK_ICON_PATH),
    action: 'back-to-settings-list',
    hidden: true,
    onClick: returnToSettingsList,
  });
  backButtonEl.setAttribute('aria-label', 'Back to settings sections');
  const content = el('div', 'settings-view-content');
  content.setAttribute('aria-live', 'polite');
  setContentEl(content);
  searchEl.addEventListener('input', () => {
    const currentSearchEl = searchEl;
    if (!currentSearchEl) return;
    setSearchQuery(currentSearchEl.value);
  });
  searchEl.addEventListener('keydown', handleNavigationKeydown);
  navigationEl.addEventListener('keydown', handleNavigationKeydown);
  sidebar.append(searchEl, backButtonEl, navigationEl);
  shellEl.append(sidebar, content);
  rootEl.appendChild(shellEl);
  setSettingsPayload(settingsPayloadSnapshot());
  hydrate(settingsPayload);
  setPhoneSettingsScreenProbe(currentPhoneSettingsScreen);
  onSettingsPayloadChanged(showBroadcastSettings);
  onSettingsUiEvent(applySettingsUiEvent);
  renderNavigation();
  reloadCustomSounds();
  settingsViewVisibilityObserver?.disconnect();
  settingsViewVisibilityObserver = new IntersectionObserver((entries) => {
    if (entries.some((entry) => entry.isIntersecting)) reloadCustomSounds();
  });
  settingsViewVisibilityObserver.observe(rootEl);
  activatePendingSection();
}

function reloadCustomSounds() {
  void loadCustomSounds().then(refreshSoundOptions);
}

function isAlertSoundPage(page: SettingsSection) {
  return page.settings.some((setting) => setting.path === 'pref:soundId');
}

function refreshSoundOptions() {
  rebuildSettingsViewMap();
  storedValues['pref:soundId'] = resolveSoundId(getSoundId());
  if (searchQuery) {
    renderSearchContent();
    return;
  }
  const setting = settingById('alert-sound');
  if (setting && isAlertSoundPage(selectedPage)) refreshRow(setting);
}

function activateSection(sectionId: string | null, settingId: string | null, hashAtRequest: string) {
  const search = parseSettingsSearchHash(sectionId ?? hashAtRequest);
  if (search) {
    setSearchQuery(search.query);
    return;
  }
  setSearchQuery('', { updateHash: false });
  if (isPhoneLayout() && !sectionId) {
    history.replaceState(history.state, '', settingsSearchHash(''));
    return;
  }
  selectSection(sectionId || selectedPage.id, { settingId });
}

function activateLinkedSection(linkHash: string) {
  const target = parseSettingsHash(linkHash, viewMap, SETTINGS_SECTION_ALIASES, SETTINGS_MOVED_SETTINGS);
  activateSection(target?.sectionId ?? null, target?.settingId ?? null, linkHash);
}

function activatePendingSection() {
  const activation = takePendingSettingsActivation();
  if (!activation) return;
  if (activation.isLink) {
    activateLinkedSection(activation.hashAtRequest);
    return;
  }
  activateSection(activation.sectionId, activation.settingId, activation.hashAtRequest);
}

function shownSettingIdsOf(part: SettingsSection): string[] {
  return visibleSettingsOf(part).map((setting) => setting.id);
}

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

function rerenderKeepingRowFocus() {
  const activeSettingId = document.activeElement?.closest<HTMLElement>('[data-setting-id]')?.dataset.settingId ?? null;
  renderContent();
  if (!activeSettingId) return;
  const row = contentEl?.querySelector<HTMLElement>(`[data-setting-id="${activeSettingId}"]`);
  if (row) focusControl(row);
}

function showBroadcastSettings() {
  const previousIds = shownSettingIdsOf(selectedPage);
  setSettingsPayload(settingsPayloadSnapshot());
  hydrate(settingsPayload);
  if (searchQuery) {
    renderSearchContent();
    return;
  }
  if (!sameStringList(previousIds, shownSettingIdsOf(selectedPage))) {
    rerenderKeepingRowFocus();
    return;
  }
  refreshVisibleRows();
}

function refreshUpdateRows() {
  if (selectedPage.id !== UPDATES_SECTION_ID) return;
  const setting = settingById('update-actions');
  if (setting) refreshReadout(setting);
}

function applySettingsUiEvent(change: SettingsUiEvent) {
  switch (change.kind) {
    case 'status':
      refreshSettingsStatus();
      return;
    case 'update':
      refreshUpdateRows();
      if (change.frame === 'status' && isAwaitingUpdateStatusForAutoCheck() && selectedPage.id === UPDATES_SECTION_ID) checkUpdatesIfStale(settingsPayload.checkForUpdates);
      return;
    case 'activate':
      activatePendingSection();
      return;
    case 'return-to-list':
      returnToList();
  }
}

function refreshFlyingAnimalsAvailability() {
  if (selectedPage.id !== APPEARANCE_PAGE_ID) return;
  renderContent();
}

window.matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', refreshFlyingAnimalsAvailability);
onLayoutChange(() => {
  phoneSectionId = null;
  syncPhoneSettingsScreen();
  refreshFlyingAnimalsAvailability();
});

onAgentAccountsChanged(refreshSettingsStatus);
refreshAgentAccounts();

function refreshShortcutGroups() {
  const shortcutGroups = contentEl?.querySelector<HTMLElement>('.settings-view-shortcuts');
  if (shortcutGroups) renderShortcutGroups(shortcutGroups);
}

function refreshRowOrSection(setting: SettingsSetting, options?: { force?: boolean }) {
  if (gatesOnPath(selectedPage.settings, setting.path)) {
    rerenderKeepingRowFocus();
    return;
  }
  refreshRow(setting, options);
}

setPanelRefresher({ refreshRow: refreshRowOrSection, refreshRowFoot, refreshSettingsStatus, refreshShortcutGroups });

function refreshSettingsView(reason: ViewRefreshReason) {
  if (selectedPage.id === HOOKS_PAGE_ID) refreshHooksPage(reason);
}

const view: ViewModule<HTMLElement> = { mount: mountSettingsView, refresh: refreshSettingsView };

export { view };
