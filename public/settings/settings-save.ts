import { playAlertSound } from '../alert-sound.ts';
import { installSpeechPack } from '../gestures/dictation.ts';
import { DICTATION_NOTICE_TEXT } from '../gestures/gesture-bar-core.ts';
import { ensureNotificationPermission } from '../notifications.ts';
import { openConfirmDialog } from '../session-card/modal.ts';
import { isSkillChoicePending } from './team-review-settings-core.ts';
import type { SettingsSetting } from '#shared/settings/registry.ts';
import { settingSavePayload } from './settings-view-core.ts';
import { applyNextAttentionKeyCode } from '../shortcuts.ts';
import { applyFlyingAnimals } from '../flying-animals.ts';
import { applyPhoneArrowPad, applyTheme } from '../theme.ts';
import { reportTerminalColors } from '../terminal-color-report.ts';
import { setPhoneArrowPad, setFlyingAnimalsEnabled, setNotificationsEnabled, setPushEnabled, setInterfaceSoundsEnabled, setNextAttentionKeyCode, setSoundId, setThemeId, getNextAttentionKeyCode, isCameraGesturesEnabled, setReviewsTurnLimit, setCameraGesturesEnabled, setCameraViewEnabled } from '../ui-prefs.ts';
import updateSettingsAction from '../state/actions/update-settings.ts';
import { applySoundEnabled } from '../mute-button.ts';
import { playInterfaceSound } from '../interface-sound/interface-sound.ts';
import { changePushEnabled } from '../web-push.ts';
import { refreshRowOrPage } from './settings-panel-navigation.ts';
import { fieldErrorById, pendingSaveById, refreshRowFoot, refreshShortcutGroups, saveStatusById, settingsPayload, storedValue, storedValues, viewMap } from './settings-panel-state.ts';
import type { SaveStatus } from './settings-panel-state.ts';
import { SAVED_STATUS_MS } from './settings-view-core.ts';

const TEAM_REVIEW_ENABLED_ID = 'team-review-enabled';
const PACK_TROUBLE_STATUS_MS = 20_000;
const passingStatusTimerById = new Map<string, number>();
let saveQueue = Promise.resolve();

async function downloadSpeechPack(setting: SettingsSetting) {
  const packOutcome = await installSpeechPack();
  if (!isCameraGesturesEnabled()) return;
  if (packOutcome === 'failed') showPassingStatus(setting, { tone: 'error', text: 'The speech pack did not download. Dictate, then press Download.' }, PACK_TROUBLE_STATUS_MS);
  if (packOutcome === 'language-unsupported') showPassingStatus(setting, { tone: 'error', text: DICTATION_NOTICE_TEXT['language-unsupported']('') }, PACK_TROUBLE_STATUS_MS);
}

function applyBrowserPreference(setting: SettingsSetting, value: unknown) {
  if (setting.path === 'pref:phoneArrowPad') {
    setPhoneArrowPad(value === true);
    applyPhoneArrowPad(value === true);
    return;
  }
  if (setting.path === 'pref:nextAttentionKeyCode') {
    setNextAttentionKeyCode(String(value));
    applyNextAttentionKeyCode(getNextAttentionKeyCode());
    refreshShortcutGroups();
    return;
  }
  if (setting.path === 'pref:cameraGesturesEnabled') {
    if (value === true) void downloadSpeechPack(setting);
    setCameraGesturesEnabled(value === true);
    return;
  }
  if (setting.path === 'pref:cameraViewEnabled') {
    setCameraViewEnabled(value === true);
    return;
  }
  if (setting.path === 'pref:themeId') {
    setThemeId(String(value));
    applyTheme(String(value));
    reportTerminalColors();
    return;
  }
  if (setting.path === 'pref:flyingAnimalsEnabled') {
    setFlyingAnimalsEnabled(value === true);
    applyFlyingAnimals(value === true);
    return;
  }
  if (setting.path === 'pref:reviewsTurnLimit') {
    setReviewsTurnLimit(Number(value));
    return;
  }
  if (setting.path === 'pref:soundEnabled') {
    applySoundEnabled(value === true);
    return;
  }
  if (setting.path === 'pref:interfaceSoundsEnabled') {
    setInterfaceSoundsEnabled(value === true);
    return;
  }
  if (setting.path === 'pref:soundId') {
    setSoundId(String(value));
    playAlertSound(String(value), 'needsYou');
    return;
  }
  if (setting.path === 'pref:pushEnabled') {
    setPushEnabled(value === true);
    changePushEnabled(value === true);
    return;
  }
  if (setting.path !== 'pref:notificationsEnabled') return;
  setNotificationsEnabled(value === true);
  if (value === true) ensureNotificationPermission().then(() => refreshRowOrPage(setting, { force: true }));
}

function setSaveStatus(setting: SettingsSetting, status: SaveStatus | null) {
  const timer = passingStatusTimerById.get(setting.id);
  if (timer !== undefined) clearTimeout(timer);
  passingStatusTimerById.delete(setting.id);
  if (status) saveStatusById.set(setting.id, status);
  if (!status) saveStatusById.delete(setting.id);
  refreshRowFoot(setting);
}

function showPassingStatus(setting: SettingsSetting, status: SaveStatus, forMs: number) {
  setSaveStatus(setting, status);
  passingStatusTimerById.set(setting.id, window.setTimeout(() => setSaveStatus(setting, null), forMs));
}

function markSaved(setting: SettingsSetting) {
  showPassingStatus(setting, { tone: 'saved', text: 'Saved' }, SAVED_STATUS_MS);
}

function isTeamReviewTurningOnWithoutSkill(setting: SettingsSetting, value: unknown): boolean {
  return setting.id === TEAM_REVIEW_ENABLED_ID && value === true && storedValue(setting) !== true && isSkillChoicePending(settingsPayload.teamReview);
}

function commitSetting(setting: SettingsSetting, value: unknown) {
  fieldErrorById.delete(setting.id);
  if (isTeamReviewTurningOnWithoutSkill(setting, value)) {
    refreshRowOrPage(setting, { force: true });
    confirmTeamReviewWithoutSkill(setting);
    return;
  }
  if (setting.path.startsWith('pref:')) {
    storedValues[setting.path] = value;
    applyBrowserPreference(setting, value);
    refreshRowOrPage(setting);
    markSaved(setting);
    return;
  }
  if (pendingSaveById.has(setting.id) && JSON.stringify(pendingSaveById.get(setting.id)) === JSON.stringify(value)) return;
  pendingSaveById.set(setting.id, value);
  setSaveStatus(setting, { tone: 'saving', text: 'Saving' });
  saveQueue = saveQueue.then(() => saveMachineSetting(setting, value));
}

async function saveMachineSetting(setting: SettingsSetting, value: unknown) {
  const settings = settingSavePayload(viewMap, storedValues, setting, value);
  if (Object.keys(settings).length === 0) {
    pendingSaveById.delete(setting.id);
    setSaveStatus(setting, null);
    refreshRowOrPage(setting);
    return;
  }
  setSaveStatus(setting, { tone: 'saving', text: 'Saving' });
  const outcome = await updateSettingsAction({ settings });
  if (pendingSaveById.get(setting.id) === value) pendingSaveById.delete(setting.id);
  if (!outcome.ok) {
    setSaveStatus(setting, { tone: 'error', text: outcome.error.message || 'Failed to save the setting.' });
    refreshRowOrPage(setting, { force: true });
    return;
  }
  if (outcome.reply.type !== 'settings-updated') {
    setSaveStatus(setting, { tone: 'error', text: 'The server did not confirm the save.' });
    refreshRowOrPage(setting, { force: true });
    return;
  }
  markSaved(setting);
}

function setFieldError(setting: SettingsSetting, error: string | null) {
  if (error) fieldErrorById.set(setting.id, error);
  if (!error) fieldErrorById.delete(setting.id);
  refreshRowFoot(setting);
}

function confirmTeamReviewWithoutSkill(enabledSetting: SettingsSetting) {
  openConfirmDialog({
    title: enabledSetting.title,
    message: 'No review skill is chosen yet. Pick one in Review skill below and turn team review on again, or turn it on now to review with no skill, where the agent uses whatever skills it has.',
    confirmLabel: 'Turn on with no skill',
    onConfirm: () => {
      playInterfaceSound('switchOn');
      void saveTeamReviewEnabledWithoutSkill(enabledSetting);
    },
  });
}

async function saveTeamReviewEnabledWithoutSkill(enabledSetting: SettingsSetting) {
  const storedBlock = settingsPayload.teamReview;
  const teamReview = { ...(storedBlock && typeof storedBlock === 'object' ? storedBlock : {}), enabled: true, skill: '' };
  setSaveStatus(enabledSetting, { tone: 'saving', text: 'Saving' });
  const outcome = await updateSettingsAction({ settings: { teamReview } });
  if (!outcome.ok) {
    setSaveStatus(enabledSetting, { tone: 'error', text: outcome.error.message || 'Failed to save the setting.' });
    return;
  }
  if (outcome.reply.type !== 'settings-updated') {
    setSaveStatus(enabledSetting, { tone: 'error', text: 'The server did not confirm the save.' });
    return;
  }
  markSaved(enabledSetting);
}

export { commitSetting, setFieldError };
