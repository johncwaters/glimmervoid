import type { BrowserConfig } from '#shared/contracts/browser-config.ts';

export type FeatureSurfaceSettings = Partial<Pick<BrowserConfig, 'posthog' | 'usage'>> | null | undefined;

export type FeatureSurfaceRule = (settings: FeatureSurfaceSettings) => boolean;

export const FEATURE_SURFACE_RULES = {
  posthog: (settings) => settings?.posthog?.enabled === true,
  usage: (settings) => settings?.usage?.enabled !== false,
} satisfies Record<string, FeatureSurfaceRule>;

interface OptionalFeatureSurface {
  rule: keyof typeof FEATURE_SURFACE_RULES;
  sectionId: string;
  settingId: string;
}

export const OPTIONAL_FEATURE_SURFACES: readonly OptionalFeatureSurface[] = [
  { rule: 'usage', sectionId: 'machine-usage', settingId: 'usage-enabled' },
  { rule: 'posthog', sectionId: 'lanes-posthog', settingId: 'posthog-enabled' },
];

export const UPDATES_SECTION_ID = 'machine-updates';
export const UPDATES_ACTIONS_SETTING_ID = 'update-actions';
