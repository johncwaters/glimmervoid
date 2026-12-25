import type { BrowserConfig } from '#shared/contracts/browser-config.ts';

export type FeatureSurfaceSettings = Partial<Pick<BrowserConfig, 'posthog' | 'usage'>> | null | undefined;

export type FeatureSurfaceRule = (settings: FeatureSurfaceSettings) => boolean;

export const FEATURE_SURFACE_RULES = {
  posthog: (settings) => settings?.posthog?.enabled === true,
  usage: (settings) => settings?.usage?.enabled !== false,
} satisfies Record<string, FeatureSurfaceRule>;

export const UPDATES_SECTION_ID = 'machine-updates';
export const UPDATES_ACTIONS_SETTING_ID = 'update-actions';
