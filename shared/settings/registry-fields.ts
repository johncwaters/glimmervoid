import type { SettingsRange } from '../settings-ranges.ts';

type SettingsScope = 'browser' | 'machine';
type SettingsAccess = 'editable' | 'advanced' | 'readout' | 'file-only';
export type SettingsEffect = 'now' | 'new-sessions' | 'restart';
type SettingsLevel = 'browser' | 'machine' | 'lanes';
type SettingsControl = 'toggle' | 'number' | 'text' | 'password' | 'select' | 'list' | 'json' | 'readonly' | 'shortcut-key' | 'agent-visibility';
export type SettingsChoicePresentation = 'segmented' | 'select';

export type SettingsVisibleCondition =
  | { path: string; equals: string | boolean }
  | { path: string; isSet: boolean }
  | { anyOf: readonly SettingsVisibleCondition[] };

type SettingsVisibleWhen = SettingsVisibleCondition | readonly SettingsVisibleCondition[];

interface SettingsOption {
  value: string;
  label: string;
}

interface SettingsUnit {
  label: string;
  storedPerDisplay: number;
  storedLabel?: string;
}

interface SettingsLegacyId {
  sectionId: string;
  settingId: string;
}

export type SettingsStatusTag =
  | 'agent-accounts'
  | 'custom-agents'
  | 'lane-accounts'
  | 'remote-setup'
  | 'server-power'
  | 'speech-engine'
  | 'telegram-delivery'
  | 'update-actions'
  | 'usage-last-report'
  | 'vault-connection'
  | 'workflows';

export interface SettingsSetting {
  id: string;
  path: string;
  title: string;
  description: string;
  keywords: readonly string[];
  control: SettingsControl;
  scope: SettingsScope;
  access: SettingsAccess;
  takesEffect: SettingsEffect;
  fileOnlyReason?: string;
  group?: string;
  legacyIds?: readonly SettingsLegacyId[];
  options?: readonly SettingsOption[];
  optionsFrom?: string;
  suggestionsFrom?: string;
  presentation?: SettingsChoicePresentation;
  listPlaceholder?: string;
  listEmptyText?: string;
  defaultValue?: unknown;
  integer?: boolean;
  nullable?: boolean;
  zeroIsNull?: boolean;
  step?: number | 'any';
  range?: SettingsRange;
  unit?: SettingsUnit;
  maximumSettingId?: string;
  valueKind?: string;
  warning?: string;
  danger?: boolean;
  status?: SettingsStatusTag;
  jsonSchema?: unknown;
  example?: unknown;
  visibleWhen?: SettingsVisibleWhen;
}

export interface SettingsSection {
  id: string;
  level: SettingsLevel;
  title: string;
  description: string;
  parent?: string;
  legacyIds?: readonly string[];
  settings: readonly SettingsSetting[];
}

export interface SettingsGroup {
  title: string;
  description: string;
}

export interface SettingsRegistry {
  sections: readonly SettingsSection[];
  fileOnly: readonly SettingsSetting[];
}

export const BROWSER_NOW = { scope: 'browser', access: 'editable', takesEffect: 'now' } as const;
export const MACHINE_NOW = { scope: 'machine', access: 'editable', takesEffect: 'now' } as const;
export const MACHINE_NEW_SESSIONS = { scope: 'machine', access: 'editable', takesEffect: 'new-sessions' } as const;
export const READOUT = { scope: 'machine', access: 'readout', takesEffect: 'now' } as const;
export const FILE_ONLY = { scope: 'machine', access: 'file-only' } as const;

export const INVESTIGATIONS: SettingsUnit = { label: 'investigations', storedPerDisplay: 1 };
export const SESSIONS: SettingsUnit = { label: 'sessions', storedPerDisplay: 1 };
export const TURNS: SettingsUnit = { label: 'turns', storedPerDisplay: 1 };
export const MINUTES: SettingsUnit = { label: 'minutes', storedPerDisplay: 1 };
export const HOURS: SettingsUnit = { label: 'hours', storedPerDisplay: 1 };
export const DAYS: SettingsUnit = { label: 'days', storedPerDisplay: 1 };
export const USD: SettingsUnit = { label: 'USD', storedPerDisplay: 1 };
export const USERS: SettingsUnit = { label: 'users', storedPerDisplay: 1 };

export const TUNING_KNOB = 'A tuning knob kept out of the Settings view; the default suits almost every install.';
export const DIAGNOSTIC = 'A diagnostic switch kept out of the Settings view; change it in config.json while investigating.';
export const PROCESS_SETTING = 'Changes how the server process or its worktrees behave, so it is set in config.json with a restart or new sessions in mind.';
export const STRUCTURED_VALUE = 'A structured value with no dashboard control; edit it in config.json.';
export const BY_RULE = 'Never editable from the dashboard by rule; edit it in config.json.';

export function capitalizedOptions(values: readonly string[]): SettingsOption[] {
  return values.map((value) => ({ value, label: value[0].toUpperCase() + value.slice(1) }));
}
