import type { SettingsSetting, SettingsSection, SettingsGroup, SettingsRegistry } from './registry-fields.ts';
import { BROWSER_APPEARANCE, BROWSER_CAMERA, BROWSER_NOTIFICATIONS, BROWSER_SHORTCUTS } from './browser-sections.ts';
import { MACHINE_TELEGRAM, MACHINE_SLACK, MACHINE_SESSIONS, MACHINE_ACCOUNTS, MACHINE_GITHUB, MACHINE_SAFETY, MACHINE_VAULT, MACHINE_UPDATES, MACHINE_DICTATION, MACHINE_SERVER, MACHINE_USAGE, MACHINE_PRIVACY } from './machine-sections.ts';
import { LANES_POSTHOG, LANES_MY_PRS } from './lanes-sections.ts';
import { FILE_ONLY_SETTINGS } from './file-only-settings.ts';

export type { SettingsEffect, SettingsChoicePresentation, SettingsSetting, SettingsSection, SettingsGroup, SettingsRegistry } from './registry-fields.ts';

export const FILE_ONLY_GROUPS: Readonly<Record<string, SettingsGroup>> = Object.freeze({
  'machine-detection-sessions': { title: 'Detection and sessions', description: 'Config-file-only detection, timing and process settings.' },
});

const SECTIONS: readonly SettingsSection[] = Object.freeze([
  BROWSER_APPEARANCE,
  BROWSER_NOTIFICATIONS,
  MACHINE_TELEGRAM,
  MACHINE_SLACK,
  BROWSER_CAMERA,
  MACHINE_DICTATION,
  BROWSER_SHORTCUTS,
  MACHINE_SESSIONS,
  MACHINE_ACCOUNTS,
  MACHINE_SAFETY,
  MACHINE_VAULT,
  MACHINE_GITHUB,
  LANES_MY_PRS,
  LANES_POSTHOG,
  MACHINE_USAGE,
  MACHINE_SERVER,
  MACHINE_UPDATES,
  MACHINE_PRIVACY,
]);

export const SETTINGS_REGISTRY: SettingsRegistry = Object.freeze({ sections: SECTIONS, fileOnly: FILE_ONLY_SETTINGS });

const EXPERIMENTAL_KEYWORD = 'experimental';

export function isExperimentalSetting(setting: Pick<SettingsSetting, 'keywords'>): boolean {
  return setting.keywords.includes(EXPERIMENTAL_KEYWORD);
}

export function isExperimentalSection(section: Pick<SettingsSection, 'settings'>): boolean {
  const enableSetting = section.settings[0];
  return enableSetting !== undefined && isExperimentalSetting(enableSetting);
}

export const SETTINGS_SECTION_ALIASES: Readonly<Record<string, string>> = Object.freeze(Object.fromEntries(
  SECTIONS.flatMap((section) => (section.legacyIds ?? []).map((legacyId) => [legacyId, section.id])),
));

export const SETTINGS_MOVED_SETTINGS: Readonly<Record<string, Readonly<Record<string, string>>>> = Object.freeze(
  SECTIONS.reduce<Record<string, Record<string, string>>>((moved, section) => {
    for (const setting of section.settings) {
      for (const legacy of setting.legacyIds ?? []) {
        moved[legacy.sectionId] = { ...moved[legacy.sectionId], [legacy.settingId]: section.id };
      }
    }
    return moved;
  }, {}),
);
