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
      description: 'Play quiet clicks as you press keys and flip switches.',
      control: 'toggle', keywords: ['audio', 'sound', 'click', 'keys', 'mute', 'tape'], defaultValue: true, ...BROWSER_NOW,
    },
    {
      id: 'phone-arrow-pad', path: 'pref:phoneArrowPad', title: 'Swipe arrow pad on phone',
      description: 'Swap the phone arrow keys for one pad you swipe on.',
      control: 'toggle', keywords: ['experimental', 'mobile', 'keys', 'arrows', 'swipe', 'gesture'], defaultValue: false, ...BROWSER_NOW,
    },
    {
      id: 'lite-mode', path: 'pref:liteModeEnabled', title: 'Lite performance mode',
      description: 'Pause Nox and flying animals and reduce dashboard animations to save CPU and GPU power.',
      control: 'toggle', keywords: ['motion', 'usage', 'performance', 'animations'], defaultValue: false, ...BROWSER_NOW,
    },
    {
      id: 'flying-animals', path: 'pref:flyingAnimalsEnabled', title: 'Flying animals',
      description: 'Show animated animals flying across the dashboard.',
      control: 'toggle', keywords: ['animation', 'motion', 'animals'], defaultValue: false, ...BROWSER_NOW,
    },
    {
      id: 'nox-companion', path: 'pref:noxCompanionEnabled', title: 'Nox companion',
      description: 'Show Nox, a 3D raven perched beside the logo who reacts to your sessions on desktop.',
      control: 'toggle', keywords: ['nox', 'raven', 'companion', 'pet', 'nightglass', 'bird', 'mascot'], defaultValue: false, ...BROWSER_NOW,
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
      description: 'Play a sound when a session needs you.',
      control: 'toggle', keywords: ['audio', 'mute', 'sound', 'notification'], defaultValue: true, ...BROWSER_NOW,
    },
    {
      id: 'alert-sound', path: 'pref:soundId', title: 'Alert sound',
      legacyIds: [{ sectionId: 'browser-appearance', settingId: 'alert-sound' }],
      description: 'Played when a session needs you, fails or finishes. Add your own files to ~/.glimmervoid/sounds/.',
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
      description: 'Notify this device when a session has waited five minutes for you, even with the dashboard closed.',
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

const CAMERA_GESTURES_ON = { path: 'pref:cameraGesturesEnabled', equals: true } as const;

export const BROWSER_CAMERA: SettingsSection = {
  id: 'browser-camera',
  level: 'browser',
  title: 'Voice and camera',
  description: 'Steer the dashboard with hand signs, and dictate instead of typing.',
  settings: [
    {
      id: 'camera-gestures', path: 'pref:cameraGesturesEnabled', title: 'Camera gestures',
      description: 'Raise an open palm to start; Help lists every sign. Video never leaves this browser.',
      control: 'toggle', keywords: ['camera', 'hand', 'gesture', 'webcam', 'voice', 'dictation', 'speech', 'microphone'], defaultValue: false, ...BROWSER_NOW,
    },
    {
      id: 'camera', path: 'pref:cameraId', title: 'Camera',
      description: 'The browser default is used when the one you choose is not connected.',
      control: 'select', optionsFrom: 'cameras', presentation: 'select', keywords: ['camera', 'webcam', 'device', 'source', 'switch', 'gesture'], defaultValue: '',
      visibleWhen: CAMERA_GESTURES_ON, ...BROWSER_NOW,
    },
    {
      id: 'camera-view', path: 'pref:cameraViewEnabled', title: 'Camera debug view',
      description: 'Show what the camera sees and which sign it reads.',
      control: 'toggle', keywords: ['camera', 'debug', 'hand', 'gesture', 'webcam', 'log'], defaultValue: false,
      visibleWhen: CAMERA_GESTURES_ON, ...BROWSER_NOW,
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
