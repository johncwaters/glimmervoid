import { getFlyingAnimalsPreference, isLiteModeEnabled, isNoxCompanionEnabled, setFlyingAnimalsEnabled, setLiteModeEnabled, setNoxCompanionEnabled } from '../ui-prefs.ts';
import type { SettingsValues } from './settings-view-core.ts';

const motionToggles = {
  'pref:liteModeEnabled': { read: isLiteModeEnabled, write: setLiteModeEnabled },
  'pref:flyingAnimalsEnabled': { read: getFlyingAnimalsPreference, write: setFlyingAnimalsEnabled },
  'pref:noxCompanionEnabled': { read: isNoxCompanionEnabled, write: setNoxCompanionEnabled },
};

export function isMotionToggle(path: string): path is keyof typeof motionToggles {
  return Object.hasOwn(motionToggles, path);
}

export function saveMotionToggle(stored: SettingsValues, path: keyof typeof motionToggles, isEnabled: boolean): boolean {
  const toggle = motionToggles[path];
  toggle.write(isEnabled);
  stored[path] = toggle.read();
  return stored[path] === isEnabled;
}
