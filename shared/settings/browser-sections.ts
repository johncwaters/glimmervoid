import { BROWSER_NOW } from './registry-fields.ts';
import type { SettingsSection } from './registry-fields.ts';

export const BROWSER_APPEARANCE: SettingsSection = {
  id: 'browser-appearance',
  level: 'browser',
  title: 'Appearance',
  description: 'How this browser draws the dashboard.',
  legacyIds: ['browser-flying-animals', 'animals', 'flying-animals'],
  settings: [
    {
      id: 'theme', path: 'pref:themeId', title: 'Theme',
      description: 'Color scheme for the dashboard.',
      control: 'select', optionsFrom: 'themes', keywords: ['color', 'palette'], defaultValue: 'glimmer', ...BROWSER_NOW,
    },
    {
      id: 'interface-sounds', path: 'pref:interfaceSoundsEnabled', title: 'Interface sounds',
      description: 'Play quiet tape deck clicks when you press the view keys, fold the sidebar or flip a switch, and a soft swish when you jump to the next session.',
      control: 'toggle', keywords: ['audio', 'sound', 'click', 'keys', 'mute', 'tape'], defaultValue: true, ...BROWSER_NOW,
    },
    {
      id: 'phone-arrow-pad', path: 'pref:phoneArrowPad', title: 'Swipe arrow pad on phone',
      description: 'Swap the phone arrow keys for one pad you swipe on.',
      control: 'toggle', keywords: ['experimental', 'mobile', 'keys', 'arrows', 'swipe', 'gesture'], defaultValue: false, ...BROWSER_NOW,
    },
    {
      id: 'flying-animals', path: 'pref:flyingAnimalsEnabled', title: 'Flying animals',
      description: 'Show animated animals flying across the dashboard.',
      control: 'toggle', keywords: ['animation', 'motion', 'animals'], defaultValue: false, ...BROWSER_NOW,
    },
  ],
};

export const BROWSER_NOTIFICATIONS: SettingsSection = {
  id: 'browser-notifications',
  level: 'browser',
  title: 'Notifications',
  description: 'How sessions get your attention.',
  settings: [
    {
      id: 'alert-sounds-enabled', path: 'pref:soundEnabled', title: 'Alert sounds',
      legacyIds: [{ sectionId: 'browser-appearance', settingId: 'alert-sounds-enabled' }],
      description: 'Play a sound when a session needs you, like the note button at the foot of the sidebar.',
      control: 'toggle', keywords: ['audio', 'mute', 'sound', 'notification'], defaultValue: true, ...BROWSER_NOW,
    },
    {
      id: 'alert-sound', path: 'pref:soundId', title: 'Alert sound',
      legacyIds: [{ sectionId: 'browser-appearance', settingId: 'alert-sound' }],
      description: 'Sound played when a session needs you, fails or finishes. Chime and Soft keys play a different pair of notes for each. Files you add to ~/.glimmervoid/sounds/ show up here too.',
      control: 'select', optionsFrom: 'sounds', keywords: ['audio', 'notification', 'custom'], defaultValue: 'chime', ...BROWSER_NOW,
    },
    {
      id: 'desktop-notifications', path: 'pref:notificationsEnabled', title: 'Desktop notifications',
      legacyIds: [{ sectionId: 'browser-appearance', settingId: 'desktop-notifications' }],
      description: 'Notify you when a session needs you and the dashboard is in the background.',
      control: 'toggle', keywords: ['browser', 'attention'], defaultValue: true, ...BROWSER_NOW,
    },
    {
      id: 'push-notifications', path: 'pref:pushEnabled', title: 'Push notifications on this device',
      description: 'Notify this phone or computer when a session has waited five minutes for you, even with the dashboard closed.',
      control: 'toggle', keywords: ['phone', 'mobile', 'iphone', 'android', 'web push', 'alert'], defaultValue: false, ...BROWSER_NOW,
    },
    {
      id: 'next-attention-key', path: 'pref:nextAttentionKeyCode', title: 'Jump to the next session needing you',
      legacyIds: [{ sectionId: 'browser-shortcuts', settingId: 'next-attention-key' }],
      description: 'Key held with Cmd on a Mac, or Alt elsewhere, to jump to the next session that needs you.',
      control: 'shortcut-key', keywords: ['shortcut', 'shortcuts', 'keyboard', 'hotkey', 'jump', 'next', 'attention'], defaultValue: 'KeyJ', ...BROWSER_NOW,
    },
  ],
};

export const BROWSER_CAMERA: SettingsSection = {
  id: 'browser-camera',
  level: 'browser',
  title: 'Camera',
  description: 'Hand signs and dictation through this browser.',
  settings: [
    {
      id: 'camera-gestures', path: 'pref:cameraGesturesEnabled', title: 'Camera gestures',
      description: 'Raise an open palm, then flick right for the next session needing you, up for a new session or left to close one, pinch to move through the session list, or make a fist to dictate. Thumb up means yes and thumb down means no. Video stays in this browser, and so does speech unless Dictation is set to Whisper. The hand icon under the session list turns this on and off.',
      control: 'toggle', keywords: ['camera', 'hand', 'gesture', 'webcam', 'voice', 'dictation', 'speech', 'microphone'], defaultValue: false, ...BROWSER_NOW,
    },
    {
      id: 'camera', path: 'pref:cameraId', title: 'Camera',
      description: 'Camera that Camera gestures watches through. Cameras are listed here once the browser has let Glimmervoid use one, so turn Camera gestures on first. If the one you choose is not connected, the browser default is used.',
      control: 'select', optionsFrom: 'cameras', presentation: 'select', keywords: ['camera', 'webcam', 'device', 'source', 'switch', 'gesture'], defaultValue: '', ...BROWSER_NOW,
    },
    {
      id: 'camera-view', path: 'pref:cameraViewEnabled', title: 'Camera debug view',
      description: 'While Camera gestures is on, show what the camera sees and which sign it reads.',
      control: 'toggle', keywords: ['camera', 'debug', 'hand', 'gesture', 'webcam', 'log'], defaultValue: false, ...BROWSER_NOW,
    },
  ],
};

export const BROWSER_SHORTCUTS: SettingsSection = {
  id: 'browser-shortcuts',
  level: 'browser',
  title: 'Help',
  description: 'Keyboard shortcuts, and what each session status and pull request icon means.',
  legacyIds: ['shortcuts'],
  settings: [],
};
