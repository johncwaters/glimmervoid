import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { SETTINGS_REGISTRY } from '../shared/settings/registry.ts';
import {
  decideDraftKeydown,
} from '../public/settings/settings-view-core.ts';
import {
  aboutVersionTextOf,
  clearPhoneSectionTransition,
  createInitialSettingsPanelState,
  decideNavigationKeydown,
  expandAdvancedTransition,
  featureListRowsOf,
  highlightedSearchPartsOf,
  isAlertSoundPage,
  pageKindOf,
  searchResultsDisplayOf,
  selectSectionTransition,
  setFileOnlyOpenTransition,
  setSearchQueryTransition,
  toggleAdvancedTransition,
  toggleAnimalGalleryTransition,
  visibleSettingsSplitOf,
} from '../public/settings/settings-panel-core.ts';

test('decideDraftKeydown guards IME composition on Enter and distinguishes multiline Shift+Enter', () => {
  assert.equal(decideDraftKeydown('Enter', false, true, 13, false), 'ignore');
  assert.equal(decideDraftKeydown('Enter', false, false, 229, false), 'ignore');
  assert.equal(decideDraftKeydown('Process', false, false, 229, false), 'ignore');
  assert.equal(decideDraftKeydown('Enter', false, false, 13, false), 'commit');
  assert.equal(decideDraftKeydown('Enter', true, false, 13, true), 'ignore');
  assert.equal(decideDraftKeydown('Enter', false, false, 13, true), 'commit');
  assert.equal(decideDraftKeydown('Escape', false, false, 27, false), 'restore');
});

test('settings-panel-core transitions navigation, search highlights, and page classification', () => {
  const sections = SETTINGS_REGISTRY.sections;
  let state = createInitialSettingsPanelState(sections[0].id);
  const selected = selectSectionTransition(state, sections, sections[1].id, {
    updateHash: true,
    openPhoneSection: true,
    isPhone: true,
  });
  state = selected.state;
  assert.equal(selected.isPageChange, true);
  assert.equal(state.phoneSectionId, sections[1].id);

  state = setSearchQueryTransition(state, '  theme ');
  assert.equal(state.searchQuery, 'theme');
  assert.equal(state.phoneSectionId, null);

  state = toggleAdvancedTransition(state);
  assert.equal(state.isAdvancedExpanded, true);
  state = expandAdvancedTransition(state);
  assert.equal(state.isAdvancedExpanded, true);
  state = toggleAnimalGalleryTransition(state);
  assert.equal(state.isAnimalGalleryExpanded, true);
  state = setFileOnlyOpenTransition(state, sections[0].id, true);
  assert.equal(state.fileOnlyOpenPageId, sections[0].id);
  state = clearPhoneSectionTransition(state);
  assert.equal(state.phoneSectionId, null);

  assert.equal(decideNavigationKeydown('Enter', true, 'theme', -1, 3, true).kind, 'ignore');
  assert.equal(decideNavigationKeydown('Enter', true, 'theme', -1, 3, false).kind, 'choose-first-search');
  assert.equal(decideNavigationKeydown('Escape', true, 'theme', -1, 3, false).kind, 'clear-search');
  assert.deepEqual(decideNavigationKeydown('ArrowUp', false, '', 0, 3, false), { kind: 'move-nav', nextIndex: 2 });

  const nonEmptySection = sections.find((entry) => entry.settings.length > 0);
  assert.ok(nonEmptySection);
  const searchResult = {
    section: nonEmptySection,
    setting: nonEmptySection.settings[0],
    score: 10,
    matches: [{ field: 'title' as const, text: nonEmptySection.settings[0].title, spans: [{ start: 0, end: 2 }] }],
  };
  const parts = highlightedSearchPartsOf(nonEmptySection.settings[0].title, searchResult, 'title');
  assert.equal(parts[0]?.isMatch, true);
  assert.equal(searchResultsDisplayOf(sections, [searchResult], {}).length, 1);
  assert.deepEqual(featureListRowsOf([], sections, () => null, () => false, {}, () => undefined), []);
  assert.equal(aboutVersionTextOf('0.66.0'), 'v0.66.0');
  assert.equal(aboutVersionTextOf(''), 'version unknown');
  assert.equal(
    pageKindOf('about', { shortcuts: 's', about: 'about', statusKey: 'k', features: 'f', hooks: 'h' }),
    'about',
  );
  assert.equal(visibleSettingsSplitOf(sections[0], {}, {}).regular.length >= 0, true);
  assert.equal(typeof isAlertSoundPage(sections[0]), 'boolean');
});
