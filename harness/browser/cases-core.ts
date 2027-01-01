import type { SecondViewerAct } from './card-dialog-parity.ts';
import type { CardDialogName } from './card-dialogs.ts';
import { PHONE_MAX_WIDTH_PX, decideLayout } from '../../public/form-factor-core.ts';

export type ViewerId = 'a' | 'b';

export type Step =
  | { kind: 'assert-undo-close'; viewer?: ViewerId }
  | { kind: 'assert-solid-island'; viewer?: ViewerId }
  | { kind: 'assert-solid-store-signal'; viewer?: ViewerId }
  | { kind: 'assert-state-core'; viewer?: ViewerId }
  | { kind: 'assert-continuity'; viewer?: ViewerId }
  | { kind: 'assert-packs'; viewer?: ViewerId }
  | { kind: 'assert-hooks'; viewer?: ViewerId }
  | { kind: 'assert-settings-secrets'; viewer?: ViewerId }
  | { kind: 'assert-ui-primitives-parity'; viewer?: ViewerId }
  | { kind: 'assert-action-menu-callers'; viewer?: ViewerId }
  | { kind: 'assert-confirm-dialog'; viewer?: ViewerId }
  | { kind: 'assert-add-session-picker'; viewer?: ViewerId }
  | { kind: 'assert-first-run'; viewer?: ViewerId }
  | { kind: 'assert-trace-panel'; viewer?: ViewerId }
  | { kind: 'assert-agent-sign-in'; viewer?: ViewerId }
  | { kind: 'assert-attention'; viewer?: ViewerId }
  | { kind: 'assert-rail-minimize'; viewer?: ViewerId }
  | { kind: 'assert-view-keys'; viewer?: ViewerId }
  | { kind: 'assert-page-lost'; viewer?: ViewerId }
  | { kind: 'assert-camera-gestures'; viewer?: ViewerId }
  | { kind: 'assert-lazy-views'; viewer?: ViewerId }
  | { kind: 'assert-added-session-shown'; viewer?: ViewerId }
  | { kind: 'assert-boards'; viewer?: ViewerId }
  | { kind: 'assert-board-pane'; viewer?: ViewerId }
  | { kind: 'assert-rail-drag'; viewer?: ViewerId }
  | { kind: 'assert-plan-panel'; viewer?: ViewerId }
  | { kind: 'assert-board-scale'; viewer?: ViewerId }
  | { kind: 'assert-board-feel'; viewer?: ViewerId }
  | { kind: 'assert-review-changes'; viewer?: ViewerId }
  | { kind: 'assert-phone-changes'; viewer?: ViewerId }
  | { kind: 'assert-key-strip-contexts'; viewer?: ViewerId }
  | { kind: 'assert-touch-desktop-key-bar'; viewer?: ViewerId }
  | { kind: 'assert-fullscreen-app-row'; viewer?: ViewerId }
  | { kind: 'assert-terminal-typing'; viewer?: ViewerId }
  | { kind: 'search-terminal-typing'; viewer?: ViewerId }
  | { kind: 'assert-touch-select-copy'; viewer?: ViewerId }
  | { kind: 'open-card-dialog'; dialog: CardDialogName; isLive?: boolean; viewer?: ViewerId }
  | { kind: 'close-card-dialog'; dialog: CardDialogName; viewer?: ViewerId }
  | { kind: 'probe-card-dialog-behavior'; viewer?: ViewerId }
  | { kind: 'probe-card-dialog-parity'; viewer?: ViewerId }
  | { kind: 'probe-overlay-focus'; viewer?: ViewerId }
  | { kind: 'assert-card-chrome'; viewer?: ViewerId }
  | { kind: 'probe-rail-parity'; viewer?: ViewerId }
  | { kind: 'assert-rail-focus-kept'; viewer?: ViewerId }
  | { kind: 'assert-pane-layout'; viewer?: ViewerId }
  | { kind: 'assert-display-pane' | 'assert-display-components'; viewer?: ViewerId }
  | { kind: 'assert-machine-alert' | 'assert-machine-picker' | 'assert-machine-power' | 'assert-machine-session' | 'assert-rail-shell'; viewer?: ViewerId }
  | { kind: 'probe-second-enter'; viewer?: ViewerId }
  | { kind: 'probe-second-viewer'; dialog: CardDialogName; act: SecondViewerAct; viewer?: ViewerId }
  | { kind: 'assert-link-repaint'; viewer?: ViewerId }
  | { kind: 'open'; viewer?: ViewerId }
  | { kind: 'back'; viewer?: ViewerId }
  | { kind: 'assert-settings-back'; viewer?: ViewerId }
  | { kind: 'assert-phone-more-menu-reach'; viewer?: ViewerId }
  | { kind: 'assert-phone-limit-reset'; viewer?: ViewerId }
  | { kind: 'assert-usage-limits-steady'; viewer?: ViewerId }
  | { kind: 'assert-settings-search-focus'; viewer?: ViewerId }
  | { kind: 'resize'; width: number; height: number; viewer?: ViewerId }
  | { kind: 'resize-by'; deltaWidth?: number; deltaHeight?: number; viewer?: ViewerId }
  | { kind: 'keyboard'; state: 'up' | 'down'; viewer?: ViewerId }
  | { kind: 'type'; text: string; viewer?: ViewerId }
  | { kind: 'burst'; lines: number; viewer?: ViewerId }
  | { kind: 'offline'; viewer?: ViewerId }
  | { kind: 'online'; viewer?: ViewerId }
  | { kind: 'assert-outage-told-in-terminal'; viewer?: ViewerId }
  | { kind: 'foreground'; quiet?: boolean; viewer?: ViewerId }
  | { kind: 'wait'; durationMs: number; viewer?: ViewerId }
  | { kind: 'background'; quiet?: boolean; viewer?: ViewerId }
  | { kind: 'suspend'; viewer?: ViewerId }
  | { kind: 'window-blur'; viewer?: ViewerId }
  | { kind: 'tap-terminal'; viewer?: ViewerId }
  | { kind: 'remember'; label: string; viewer?: ViewerId }
  | { kind: 'settle'; viewer?: ViewerId; expectGrid?: 'exact' | 'following'; expectRemembered?: string }
  | { kind: 'assert-grid'; viewer?: ViewerId; tickOffset?: number }
  | { kind: 'assert-fit'; viewer?: ViewerId }
  | { kind: 'touch-scroll'; viewer?: ViewerId }
  | { kind: 'fit-measurement'; available: boolean; viewer?: ViewerId }
  | { kind: 'expect-link'; value: 'live' | 'connecting'; viewer?: ViewerId }
  | { kind: 'watch-terminal'; viewer?: ViewerId }
  | { kind: 'expect-terminal-untouched'; durationMs: number; viewer?: ViewerId }
  | { kind: 'expect-revealed'; viewer?: ViewerId }
  | { kind: 'load-deep-history'; viewer?: ViewerId }
  | { kind: 'rename-session'; newName: string; viewer?: ViewerId }
  | { kind: 'remove-session'; viewer?: ViewerId }
  | { kind: 'remove-from-phone-terminal'; viewer?: ViewerId }
  | { kind: 'expect-session-gone'; viewer?: ViewerId }
  | { kind: 'expect-session-name'; name: string; viewer?: ViewerId }
  | { kind: 'shot'; name: string; viewer?: ViewerId };

export type ResolvedStep = Exclude<Step, { kind: 'resize-by' }>;

export interface Viewport {
  name: string;
  width: number;
  height: number;
  hasTouch: boolean;
  isMobile: boolean;
  keyboardHeight?: number;
}

export type Layout = 'phone' | 'desktop';

export interface Scenario {
  name: string;
  covers: readonly string[];
  steps: readonly Step[];
  phoneOnly?: boolean;
  fullMatrix?: boolean;
  optional?: boolean;
  companionViewport?: string;
  viewports?: readonly string[];
  proveFailure?: boolean;
  runsOnlyWhenNamed?: boolean;
  agent?: string;
  skipsPermissions?: boolean;
  projectSeed?: string;
}

export interface ResolvedScenario extends Omit<Scenario, 'steps'> {
  steps: readonly ResolvedStep[];
}

export interface HarnessCase {
  viewport: Viewport;
  scenario: ResolvedScenario;
  expectedLayout: Layout;
  companion: Viewport | null;
}

export interface CasesForOptions {
  only?: readonly string[];
  viewportNames?: readonly string[];
  proveFailure?: boolean;
}

export interface CaseSelection {
  cases: HarnessCase[];
  unmatchedOnly: string[];
}

export const MIN_VIEWPORT_WIDTH_PX = 320;
export const MAX_VIEWPORT_WIDTH_PX = 1920;
export const MIN_VIEWPORT_HEIGHT_PX = 300;
export const MAX_VIEWPORT_HEIGHT_PX = 1200;

export const VIEWPORTS: readonly Viewport[] = [
  { name: 'phone-375', width: 375, height: 667, hasTouch: true, isMobile: true, keyboardHeight: 300 },
  { name: 'phone-393', width: 393, height: 852, hasTouch: true, isMobile: true, keyboardHeight: 400 },
  { name: 'phone-412', width: 412, height: 915, hasTouch: true, isMobile: true, keyboardHeight: 420 },
  { name: 'phone-landscape', width: 852, height: 393, hasTouch: true, isMobile: true },
  { name: 'tablet-820', width: 820, height: 1180, hasTouch: true, isMobile: true },
  { name: 'desktop-800', width: 800, height: 600, hasTouch: false, isMobile: false },
  { name: 'desktop-1280', width: 1280, height: 720, hasTouch: false, isMobile: false },
  { name: 'desktop-1920', width: 1920, height: 1080, hasTouch: false, isMobile: false },
  { name: 'touch-1024', width: 1024, height: 768, hasTouch: true, isMobile: false },
];

export const PAIR_VIEWPORTS: readonly [string, string] = ['phone-393', 'desktop-1280'];

const WITHIN_GRID_SETTLE_MS = 60;
const PAST_GRID_SETTLE_MS = 600;

const RESIZE_STORM_STEPS: readonly Step[] = [
  { kind: 'resize-by', deltaHeight: -40 },
  { kind: 'resize-by', deltaHeight: -80 },
  { kind: 'resize-by', deltaWidth: 20 },
  { kind: 'resize-by', deltaWidth: -60, deltaHeight: -40 },
  { kind: 'resize-by', deltaHeight: 40 },
  { kind: 'resize-by', deltaWidth: 0, deltaHeight: 0 },
];

export const SCENARIOS: readonly Scenario[] = [
  {
    name: 'phone-wake-prunes-removed', covers: ['public/phone', 'public/state'],
    phoneOnly: true,
    companionViewport: 'desktop-1280',
    viewports: ['phone-393'],
    steps: [
      { kind: 'open', viewer: 'a' },
      { kind: 'settle', viewer: 'a' },
      { kind: 'back', viewer: 'a' },
      { kind: 'shot', name: 'before', viewer: 'a' },
      { kind: 'suspend', viewer: 'a' },
      { kind: 'remove-session', viewer: 'b' },
      { kind: 'wait', durationMs: 11000 },
      { kind: 'foreground', viewer: 'a' },
      { kind: 'expect-session-gone', viewer: 'a' },
      { kind: 'shot', name: 'after', viewer: 'a' },
    ],
  },
  {
    name: 'reconnect-catches-up-rename', covers: ['public/state', 'public/session-row'],
    companionViewport: 'desktop-800',
    viewports: ['desktop-1280'],
    steps: [
      { kind: 'open', viewer: 'a' },
      { kind: 'settle', viewer: 'a' },
      { kind: 'open', viewer: 'b' },
      { kind: 'settle', viewer: 'b' },
      { kind: 'suspend', viewer: 'a' },
      { kind: 'rename-session', newName: 'renamed while away', viewer: 'b' },
      { kind: 'wait', durationMs: 11000 },
      { kind: 'foreground', viewer: 'a' },
      { kind: 'expect-session-name', name: 'renamed while away', viewer: 'a' },
      { kind: 'shot', name: 'caught-up', viewer: 'a' },
    ],
  },
  {
    name: 'phone-resume-desktop-grid', covers: ['public/session-card'],
    phoneOnly: true,
    companionViewport: 'desktop-1280',
    steps: [
      { kind: 'open', viewer: 'a' },
      { kind: 'settle', viewer: 'a' },
      { kind: 'remember', label: 'phone-box', viewer: 'a' },
      { kind: 'suspend', viewer: 'a' },
      { kind: 'open', viewer: 'b' },
      { kind: 'settle', viewer: 'b' },
      { kind: 'background', viewer: 'b' },
      { kind: 'wait', durationMs: 11000 },
      { kind: 'fit-measurement', available: false, viewer: 'a' },
      { kind: 'foreground', viewer: 'a' },
      { kind: 'wait', durationMs: 1000 },
      { kind: 'fit-measurement', available: true, viewer: 'a' },
      { kind: 'assert-fit', viewer: 'a' },
      { kind: 'settle', viewer: 'a', expectRemembered: 'phone-box' },
    ],
  },
  {
    name: 'phone-reconnect-scroll', covers: ['public/session-card'],
    phoneOnly: true,
    steps: [
      { kind: 'open' },
      { kind: 'settle' },
      { kind: 'type', text: 'history' },
      { kind: 'touch-scroll' },
      { kind: 'offline' },
      { kind: 'online' },
      { kind: 'assert-fit' },
      { kind: 'touch-scroll' },
    ],
  },
  {
    name: 'phone-reconnect-mouse-scroll', covers: ['public/session-card'],
    phoneOnly: true,
    steps: [
      { kind: 'open' },
      { kind: 'settle' },
      { kind: 'type', text: 'mouse-history' },
      { kind: 'touch-scroll' },
      { kind: 'offline' },
      { kind: 'online' },
      { kind: 'assert-fit' },
      { kind: 'touch-scroll' },
    ],
  },
  {
    name: 'undo-close', covers: ['public/state', 'public/focus-view'],
    viewports: ['phone-393', 'desktop-1280'],
    steps: [{ kind: 'assert-undo-close' }, { kind: 'shot', name: 'undo-close' }],
  },
  {
    name: 'added-session-shown', covers: ['public/focus-view', 'public/phone'],
    viewports: ['phone-393', 'desktop-1280'],
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'assert-added-session-shown' }, { kind: 'shot', name: 'added-session-shown' }],
  },
  {
    name: 'boards', covers: ['public/whiteboard'],
    viewports: ['phone-393', 'desktop-1920'],
    steps: [{ kind: 'assert-boards' }, { kind: 'shot', name: 'boards' }],
  },
  {
    name: 'board-scale', covers: [],
    viewports: ['desktop-1280'],
    steps: [{ kind: 'assert-board-scale' }, { kind: 'shot', name: 'board-scale' }],
  },
  {
    name: 'board-feel', covers: ['public/whiteboard'],
    viewports: PAIR_VIEWPORTS,
    steps: [{ kind: 'assert-board-feel' }, { kind: 'shot', name: 'board-feel' }],
  },
  {
    name: 'terminal-link-repaint', covers: ['public/session-card'],
    viewports: ['desktop-1280'],
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'assert-link-repaint' }, { kind: 'shot', name: 'link-hovered' }],
  },
  {
    name: 'board-pane', covers: ['public/focus-view', 'public/whiteboard'],
    viewports: ['desktop-1280'],
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'assert-board-pane' }, { kind: 'shot', name: 'board-pane' }],
  },
  {
    name: 'rail-drag', covers: ['public/focus-view'],
    viewports: ['desktop-1280'],
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'assert-rail-drag' }, { kind: 'shot', name: 'rail-drag' }],
  },
  {
    name: 'plan-panel', covers: ['public/plan'],
    viewports: ['desktop-1280'],
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'type', text: 'propose-plan' }, { kind: 'assert-plan-panel' }, { kind: 'shot', name: 'plan-panel' }],
  },
  {
    name: 'review-changes', covers: ['public/review'],
    viewports: ['desktop-1280'],
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'type', text: 'stop' }, { kind: 'assert-review-changes' }, { kind: 'shot', name: 'changes' }],
  },
  {
    name: 'rename-repaints-roster', covers: ['public/session-row', 'public/focus-view'],
    viewports: ['desktop-1280', 'phone-393'],
    steps: [
      { kind: 'open' },
      { kind: 'settle' },
      { kind: 'rename-session', newName: 'renamed probe' },
      { kind: 'shot', name: 'renamed' },
    ],
  },
  {
    name: 'cold-open', covers: ['public/session-card'],
    fullMatrix: true,
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'shot', name: 'open' }],
  },
  {
    name: 'reopen-x3', covers: ['public/phone'],
    phoneOnly: true,
    steps: [
      { kind: 'open' },
      { kind: 'settle' },
      { kind: 'back' },
      { kind: 'open' },
      { kind: 'settle' },
      { kind: 'back' },
      { kind: 'open' },
      { kind: 'settle' },
      { kind: 'shot', name: 'reopened' },
    ],
  },
  {
    name: 'phone-remove-returns-to-focus', covers: ['public/phone'],
    phoneOnly: true,
    viewports: ['phone-393'],
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'remove-from-phone-terminal' }],
  },
  {
    name: 'touch-key-strip-contexts', covers: ['public/phone'],
    phoneOnly: true,
    viewports: ['phone-393'],
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'assert-key-strip-contexts' }, { kind: 'shot', name: 'key-strip' }],
  },
  {
    name: 'touch-fullscreen-app-row', covers: ['public/phone'],
    phoneOnly: true,
    viewports: ['phone-393'],
    agent: 'shell',
    steps: [{ kind: 'open' }, { kind: 'assert-fullscreen-app-row' }, { kind: 'shot', name: 'fullscreen-app-row' }],
  },
  {
    name: 'touch-terminal-typing', covers: ['public/phone', 'public/session-card'],
    phoneOnly: true,
    viewports: ['phone-393'],
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'assert-terminal-typing' }, { kind: 'shot', name: 'terminal-typing' }],
  },
  {
    name: 'touch-typing-search', covers: [],
    phoneOnly: true,
    viewports: ['phone-393'],
    runsOnlyWhenNamed: true,
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'search-terminal-typing' }],
  },
  {
    name: 'touch-select-copy', covers: ['public/session-card'],
    phoneOnly: true,
    viewports: ['phone-393'],
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'assert-touch-select-copy' }, { kind: 'shot', name: 'select-sheet' }],
  },
  {
    name: 'card-dialogs-parity', covers: ['public/session-card'],
    viewports: ['desktop-1280', 'phone-393'],
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'probe-card-dialog-parity' }],
  },
  {
    name: 'rail-parity', covers: [],
    viewports: ['desktop-1280', 'desktop-1920', 'phone-393'],
    runsOnlyWhenNamed: true,
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'probe-rail-parity' }],
  },
  {
    name: 'rail-focus-kept', covers: ['public/focus-view'],
    viewports: ['desktop-1280'],
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'assert-rail-focus-kept' }],
  },
  {
    name: 'card-chrome', covers: ['public/session-card'],
    viewports: ['desktop-1280', 'phone-393'],
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'assert-card-chrome' }],
  },
  {
    name: 'pane-layout', covers: ['public/focus-view'],
    viewports: ['desktop-1280'],
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'assert-pane-layout' }],
  },
  ...([['display-pane', 'focus-view'], ['display-components', 'focus-view'], ['machine-alert', 'machines'], ['machine-picker', 'machines'], ['machine-power', 'machines'], ['machine-session', 'machines']] as const).map(([name, folder]): Scenario => ({
    name, covers: [`public/${folder}`],
    viewports: ['desktop-1280', 'phone-393'],
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: `assert-${name}` }],
  })),
  {
    name: 'overlay-focus', covers: ['public/session-card', 'public/ui'],
    viewports: ['desktop-1280', 'phone-393'],
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'probe-overlay-focus' }],
  },
  {
    name: 'dialog-second-enter', covers: ['public/session-card', 'public/dialogs'],
    viewports: ['desktop-1280', 'phone-393'],
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'probe-second-enter' }],
  },
  ...(['resume', 'workspace-repos', 'select-sheet'] as const).flatMap((dialog) => (['remove', 'restart'] as const).map((act): Scenario => ({
    name: `card-dialogs-second-viewer-${dialog}-${act}`, covers: [],
    companionViewport: 'desktop-800',
    viewports: ['desktop-1280', 'phone-393'],
    runsOnlyWhenNamed: true,
    steps: [{ kind: 'open', viewer: 'a' }, { kind: 'settle', viewer: 'a' }, { kind: 'probe-second-viewer', dialog, act, viewer: 'a' }],
  }))),
  {
    name: 'card-dialogs', covers: [],
    viewports: ['desktop-1280', 'phone-393'],
    runsOnlyWhenNamed: true,
    steps: [
      { kind: 'open' }, { kind: 'settle' },
      { kind: 'open-card-dialog', dialog: 'resume' }, { kind: 'shot', name: 'resume-dialog' }, { kind: 'close-card-dialog', dialog: 'resume' },
      { kind: 'open-card-dialog', dialog: 'workspace-repos' }, { kind: 'shot', name: 'workspace-repos-dialog' }, { kind: 'close-card-dialog', dialog: 'workspace-repos' },
      { kind: 'open-card-dialog', dialog: 'select-sheet' }, { kind: 'shot', name: 'select-sheet' }, { kind: 'close-card-dialog', dialog: 'select-sheet' },
      { kind: 'open-card-dialog', dialog: 'workspace-repos', isLive: true }, { kind: 'shot', name: 'workspace-repos-not-workspace' }, { kind: 'close-card-dialog', dialog: 'workspace-repos' },
      { kind: 'open-card-dialog', dialog: 'resume', isLive: true }, { kind: 'shot', name: 'resume-dialog-live' }, { kind: 'close-card-dialog', dialog: 'resume' },
      { kind: 'probe-card-dialog-behavior' },
    ],
  },
  {
    name: 'phone-changes-back', covers: ['public/phone', 'public/review'],
    viewports: ['phone-393'],
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'assert-phone-changes' }, { kind: 'shot', name: 'changes-list' }],
  },
  {
    name: 'phone-settings-back', covers: ['public/phone', 'public/settings'],
    phoneOnly: true,
    steps: [{ kind: 'assert-settings-back' }],
  },
  {
    name: 'phone-more-menu-reach', covers: ['public/phone'],
    phoneOnly: true,
    viewports: ['phone-393'],
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'assert-phone-more-menu-reach' }],
  },
  {
    name: 'phone-limit-reset', covers: ['public/phone'],
    phoneOnly: true,
    viewports: ['phone-393'],
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'assert-phone-limit-reset' }],
  },
  {
    name: 'resize-storm', covers: ['public/session-card'],
    fullMatrix: true,
    steps: [
      { kind: 'open' },
      { kind: 'settle' },
      ...RESIZE_STORM_STEPS,
      { kind: 'settle' },
      { kind: 'shot', name: 'stormed' },
    ],
  },
  {
    name: 'keyboard', covers: ['public/phone'],
    phoneOnly: true,
    fullMatrix: true,
    steps: [
      { kind: 'open' },
      { kind: 'settle' },
      { kind: 'keyboard', state: 'up' },
      { kind: 'settle' },
      { kind: 'shot', name: 'keyboard-up' },
      { kind: 'keyboard', state: 'down' },
      { kind: 'settle' },
    ],
  },
  {
    name: 'two-viewers', covers: ['public/session-card'],
    companionViewport: 'desktop-1280',
    steps: [
      { kind: 'open', viewer: 'a' },
      { kind: 'settle', viewer: 'a' },
      { kind: 'open', viewer: 'b' },
      { kind: 'settle', viewer: 'b', expectGrid: 'exact' },
      { kind: 'settle', viewer: 'a', expectGrid: 'following' },
      { kind: 'background', viewer: 'b' },
      { kind: 'settle', viewer: 'b', expectGrid: 'exact' },
      { kind: 'shot', name: 'both' },
      { kind: 'back', viewer: 'a' },
      { kind: 'settle', viewer: 'b', expectGrid: 'exact' },
      { kind: 'shot', name: 'reclaimed' },
    ],
  },
  {
    name: 'offline-online', covers: ['public', 'public/boot'],
    steps: [
      { kind: 'open' },
      { kind: 'settle' },
      { kind: 'offline' },
      { kind: 'assert-outage-told-in-terminal' },
      { kind: 'online' },
      { kind: 'settle' },
      { kind: 'shot', name: 'reattached' },
    ],
  },
  {
    name: 'burst-during-resize', covers: ['public/session-card'],
    steps: [
      { kind: 'open' },
      { kind: 'settle' },
      { kind: 'burst', lines: 800 },
      { kind: 'resize-by', deltaHeight: -60 },
      { kind: 'resize-by', deltaHeight: 60 },
      { kind: 'settle' },
      { kind: 'shot', name: 'after-burst' },
    ],
  },
  {
    name: 'hidden-output-deep-history', covers: ['public/session-card'],
    viewports: ['desktop-1280', 'phone-393'],
    steps: [
      { kind: 'open' },
      { kind: 'settle' },
      { kind: 'watch-terminal' },
      { kind: 'background' },
      { kind: 'type', text: 'history' },
      { kind: 'type', text: 'history' },
      { kind: 'type', text: 'history' },
      { kind: 'type', text: 'history' },
      { kind: 'type', text: 'frame' },
      { kind: 'expect-terminal-untouched', durationMs: 1500 },
      { kind: 'foreground' },
      { kind: 'expect-revealed' },
      { kind: 'offline' },
      { kind: 'online' },
      { kind: 'load-deep-history' },
      { kind: 'watch-terminal' },
      { kind: 'background' },
      { kind: 'wait', durationMs: 300 },
      { kind: 'foreground' },
      { kind: 'expect-terminal-untouched', durationMs: 1000 },
    ],
  },
  {
    name: 'h1-desktop-first', covers: ['public/session-card'],
    companionViewport: 'desktop-1280',
    steps: [
      { kind: 'open', viewer: 'b' },
      { kind: 'settle', viewer: 'b', expectGrid: 'exact' },
      { kind: 'open', viewer: 'a' },
      { kind: 'settle', viewer: 'a', expectGrid: 'exact' },
      { kind: 'settle', viewer: 'b', expectGrid: 'following' },
    ],
  },
  {
    name: 'h2-companion-reconnect', covers: ['public/session-card'],
    companionViewport: 'desktop-1280',
    steps: [
      { kind: 'open', viewer: 'b' },
      { kind: 'settle', viewer: 'b', expectGrid: 'exact' },
      { kind: 'background', viewer: 'b' },
      { kind: 'open', viewer: 'a' },
      { kind: 'settle', viewer: 'a', expectGrid: 'exact' },
      { kind: 'offline', viewer: 'b' },
      { kind: 'online', viewer: 'b' },
      { kind: 'settle', viewer: 'a', expectGrid: 'exact' },
    ],
  },
  {
    name: 'h2-viewer-reconnect', covers: ['public/session-card'],
    companionViewport: 'desktop-1280',
    steps: [
      { kind: 'open', viewer: 'b' },
      { kind: 'settle', viewer: 'b', expectGrid: 'exact' },
      { kind: 'open', viewer: 'a' },
      { kind: 'settle', viewer: 'a', expectGrid: 'exact' },
      { kind: 'offline', viewer: 'a' },
      { kind: 'online', viewer: 'a' },
      { kind: 'settle', viewer: 'a', expectGrid: 'exact' },
    ],
  },
  {
    name: 'h3-reopen-with-companion', covers: ['public/session-card'],
    companionViewport: 'desktop-1280',
    steps: [
      { kind: 'open', viewer: 'a' },
      { kind: 'settle', viewer: 'a', expectGrid: 'exact' },
      { kind: 'open', viewer: 'b' },
      { kind: 'settle', viewer: 'b', expectGrid: 'exact' },
      { kind: 'back', viewer: 'a' },
      { kind: 'open', viewer: 'a' },
      { kind: 'settle', viewer: 'a', expectGrid: 'exact' },
    ],
  },
  {
    name: 'h4-companion-resize', covers: ['public/session-card'],
    companionViewport: 'desktop-1280',
    steps: [
      { kind: 'open', viewer: 'b' },
      { kind: 'settle', viewer: 'b', expectGrid: 'exact' },
      { kind: 'background', viewer: 'b' },
      { kind: 'open', viewer: 'a' },
      { kind: 'settle', viewer: 'a', expectGrid: 'exact' },
      { kind: 'resize', width: 1100, height: 700, viewer: 'b' },
      { kind: 'settle', viewer: 'a', expectGrid: 'exact' },
    ],
  },
  {
    name: 'h6-layout-flip', covers: ['public/session-card', 'public/boot'],
    viewports: ['touch-1024'],
    steps: [
      { kind: 'open' },
      { kind: 'settle', expectGrid: 'exact' },
      { kind: 'assert-touch-desktop-key-bar' },
      { kind: 'shot', name: 'touch-desktop' },
      { kind: 'resize', width: 393, height: 852 },
      { kind: 'settle', expectGrid: 'exact' },
    ],
  },
  {
    name: 'h9-desktop-refocus', covers: ['public/session-card'],
    companionViewport: 'desktop-1280',
    steps: [
      { kind: 'open', viewer: 'b' },
      { kind: 'settle', viewer: 'b', expectGrid: 'exact' },
      { kind: 'background', viewer: 'b' },
      { kind: 'open', viewer: 'a' },
      { kind: 'settle', viewer: 'a', expectGrid: 'exact' },
      { kind: 'settle', viewer: 'b', expectGrid: 'following' },
      { kind: 'background', viewer: 'a' },
      { kind: 'foreground', viewer: 'b' },
      { kind: 'settle', viewer: 'b', expectGrid: 'exact' },
      { kind: 'settle', viewer: 'a', expectGrid: 'following' },
      { kind: 'background', viewer: 'b' },
      { kind: 'foreground', viewer: 'a' },
      { kind: 'settle', viewer: 'a', expectGrid: 'exact' },
      { kind: 'settle', viewer: 'b', expectGrid: 'following' },
    ],
  },
  {
    name: 'h10-blur-during-settle', covers: ['public/session-card'],
    companionViewport: 'desktop-1280',
    steps: [
      { kind: 'open', viewer: 'b' },
      { kind: 'settle', viewer: 'b', expectGrid: 'exact' },
      { kind: 'background', viewer: 'b' },
      { kind: 'open', viewer: 'a' },
      { kind: 'settle', viewer: 'a', expectGrid: 'exact' },
      { kind: 'foreground', viewer: 'b' },
      { kind: 'settle', viewer: 'b', expectGrid: 'exact' },
      { kind: 'resize', width: 1100, height: 700, viewer: 'b' },
      { kind: 'wait', durationMs: WITHIN_GRID_SETTLE_MS, viewer: 'b' },
      { kind: 'background', viewer: 'b' },
      { kind: 'foreground', viewer: 'a' },
      { kind: 'settle', viewer: 'a', expectGrid: 'exact' },
    ],
  },
  {
    name: 'keyboard-restores-grid', covers: ['public/phone'],
    phoneOnly: true,
    fullMatrix: true,
    steps: [
      { kind: 'open' },
      { kind: 'settle' },
      { kind: 'remember', label: 'phone-box' },
      { kind: 'tap-terminal' },
      { kind: 'keyboard', state: 'up' },
      { kind: 'settle' },
      { kind: 'keyboard', state: 'down' },
      { kind: 'settle', expectRemembered: 'phone-box' },
    ],
  },
  {
    name: 'keyboard-down-after-window-blur', covers: ['public/phone'],
    phoneOnly: true,
    steps: [
      { kind: 'open' },
      { kind: 'settle' },
      { kind: 'remember', label: 'phone-box' },
      { kind: 'tap-terminal' },
      { kind: 'keyboard', state: 'up' },
      { kind: 'settle' },
      { kind: 'window-blur' },
      { kind: 'keyboard', state: 'down' },
      { kind: 'settle', expectRemembered: 'phone-box' },
    ],
  },
  {
    name: 'keyboard-down-while-unengaged', covers: ['public/phone'],
    phoneOnly: true,
    steps: [
      { kind: 'open' },
      { kind: 'settle' },
      { kind: 'remember', label: 'phone-box' },
      { kind: 'keyboard', state: 'up' },
      { kind: 'settle' },
      { kind: 'background' },
      { kind: 'keyboard', state: 'down' },
      { kind: 'wait', durationMs: PAST_GRID_SETTLE_MS },
      { kind: 'foreground' },
      { kind: 'settle', expectRemembered: 'phone-box' },
      { kind: 'shot', name: 'keyboard-down-unengaged' },
    ],
  },
  {
    name: 'reconnect-while-backgrounded', covers: ['public/session-card'],
    phoneOnly: true,
    companionViewport: 'desktop-1280',
    steps: [
      { kind: 'open', viewer: 'a' },
      { kind: 'settle', viewer: 'a' },
      { kind: 'remember', label: 'phone-box', viewer: 'a' },
      { kind: 'background', viewer: 'a' },
      { kind: 'open', viewer: 'b' },
      { kind: 'settle', viewer: 'b', expectGrid: 'exact' },
      { kind: 'offline', viewer: 'a' },
      { kind: 'online', viewer: 'a' },
      { kind: 'foreground', viewer: 'a' },
      { kind: 'settle', viewer: 'a', expectRemembered: 'phone-box' },
      { kind: 'shot', name: 'reattached-unengaged' },
    ],
  },
  {
    name: 'keyboard-down-with-focus-in-card', covers: ['public/phone'],
    phoneOnly: true,
    steps: [
      { kind: 'open' },
      { kind: 'settle' },
      { kind: 'remember', label: 'phone-box' },
      { kind: 'tap-terminal' },
      { kind: 'keyboard', state: 'up' },
      { kind: 'settle' },
      { kind: 'background', quiet: true },
      { kind: 'keyboard', state: 'down' },
      { kind: 'settle', expectRemembered: 'phone-box' },
      { kind: 'shot', name: 'keyboard-down-focused' },
    ],
  },
  {
    name: 'hidden-phone-never-steals', covers: ['public/session-card'],
    phoneOnly: true,
    companionViewport: 'desktop-1280',
    steps: [
      { kind: 'open', viewer: 'a' },
      { kind: 'settle', viewer: 'a', expectGrid: 'exact' },
      { kind: 'tap-terminal', viewer: 'a' },
      { kind: 'background', viewer: 'a' },
      { kind: 'open', viewer: 'b' },
      { kind: 'settle', viewer: 'b', expectGrid: 'exact' },
      { kind: 'offline', viewer: 'a' },
      { kind: 'online', viewer: 'a' },
      { kind: 'settle', viewer: 'b', expectGrid: 'exact' },
      { kind: 'expect-link', value: 'connecting', viewer: 'a' },
    ],
  },
  {
    name: 'blurred-viewer-never-steals', covers: ['public/session-card'],
    viewports: ['phone-393'],
    companionViewport: 'desktop-1280',
    steps: [
      { kind: 'open', viewer: 'b' },
      { kind: 'settle', viewer: 'b', expectGrid: 'exact' },
      { kind: 'tap-terminal', viewer: 'b' },
      { kind: 'window-blur', viewer: 'b' },
      { kind: 'open', viewer: 'a' },
      { kind: 'settle', viewer: 'a', expectGrid: 'exact' },
      { kind: 'offline', viewer: 'b' },
      { kind: 'online', viewer: 'b' },
      { kind: 'settle', viewer: 'a', expectGrid: 'exact' },
      { kind: 'settle', viewer: 'b', expectGrid: 'following' },
    ],
  },
  {
    name: 'resume-after-long-hide', covers: ['public/session-card'],
    phoneOnly: true,
    steps: [
      { kind: 'open' },
      { kind: 'settle' },
      { kind: 'suspend' },
      { kind: 'wait', durationMs: 11000 },
      { kind: 'foreground' },
      { kind: 'settle' },
      { kind: 'burst', lines: 5 },
      { kind: 'settle' },
    ],
  },
  {
    name: 'resume-after-short-hide', covers: ['public/session-card'],
    phoneOnly: true,
    steps: [
      { kind: 'open' },
      { kind: 'settle' },
      { kind: 'suspend' },
      { kind: 'wait', durationMs: 1000 },
      { kind: 'foreground' },
      { kind: 'expect-link', value: 'connecting' },
      { kind: 'wait', durationMs: 600 },
      { kind: 'shot', name: 'connecting' },
      { kind: 'burst', lines: 5 },
      { kind: 'settle' },
    ],
  },
  {
    name: 'solid-island', covers: ['public/ui'],
    viewports: ['desktop-1280'],
    steps: [{ kind: 'open' }, { kind: 'assert-solid-island' }],
  },
  {
    name: 'solid-store-signal', covers: ['public/ui'],
    viewports: ['desktop-1280'],
    steps: [{ kind: 'open' }, { kind: 'assert-solid-store-signal' }],
  },
  {
    name: 'state-core', covers: ['public/state'],
    viewports: ['desktop-1280', 'phone-393'],
    steps: [{ kind: 'open' }, { kind: 'assert-state-core' }],
  },
  {
    name: 'continuity', covers: ['public/state', 'public/boot'],
    viewports: ['desktop-1280', 'phone-393'],
    projectSeed: 'shop',
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'assert-continuity' }],
  },
  {
    name: 'packs', covers: ['public/packs'],
    viewports: ['desktop-1280', 'phone-393'],
    steps: [{ kind: 'open' }, { kind: 'assert-packs' }],
  },
  {
    name: 'hooks', covers: ['public/settings'],
    viewports: ['desktop-1280', 'phone-393'],
    steps: [{ kind: 'open' }, { kind: 'assert-hooks' }],
  },
  {
    name: 'settings-search-focus', covers: ['public/settings'],
    viewports: ['desktop-1280'],
    steps: [{ kind: 'open' }, { kind: 'assert-settings-search-focus' }],
  },
  {
    name: 'settings-secrets', covers: ['public/secrets', 'public/settings'],
    viewports: ['desktop-1280', 'phone-393'],
    steps: [{ kind: 'open' }, { kind: 'assert-settings-secrets' }],
  },
  {
    name: 'ui-primitives-parity', covers: ['public/ui'],
    viewports: ['desktop-1280', 'phone-393'],
    steps: [{ kind: 'open' }, { kind: 'assert-ui-primitives-parity' }],
  },
  {
    name: 'action-menu-callers', covers: ['public/ui'],
    viewports: ['desktop-1280', 'phone-393'],
    steps: [{ kind: 'open' }, { kind: 'assert-action-menu-callers' }],
  },
  {
    name: 'confirm-dialog', covers: ['public/ui'],
    viewports: ['phone-393', 'desktop-1280'],
    steps: [{ kind: 'open' }, { kind: 'assert-confirm-dialog' }],
  },
  {
    name: 'usage-limits-steady', covers: ['public/usage'],
    viewports: ['desktop-1280'],
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'assert-usage-limits-steady' }],
  },
  {
    name: 'page-lost', covers: ['public/boot'],
    viewports: ['phone-393'],
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'assert-page-lost' }],
  },
  {
    name: 'view-keys', covers: ['public/boot', 'public/cassette-keys', 'public/focus-view'],
    viewports: ['desktop-800', 'desktop-1280'],
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'assert-view-keys' }],
  },
  {
    name: 'add-session-picker', covers: ['public/add-session'],
    viewports: ['phone-393', 'desktop-1280'],
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'assert-add-session-picker' }],
  },
  {
    name: 'first-run', covers: ['public/onboarding', 'public/host-ready'],
    viewports: ['phone-393', 'desktop-1280'],
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'assert-first-run' }],
  },
  {
    name: 'trace-panel', covers: ['public'],
    viewports: ['phone-393', 'desktop-1280'],
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'assert-trace-panel' }],
  },
  {
    name: 'agent-sign-in', covers: ['public/dialogs'],
    viewports: ['phone-393', 'desktop-1280'],
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'assert-agent-sign-in' }],
  },
  {
    name: 'attention', covers: ['public', 'public/focus-view'],
    viewports: ['phone-393', 'desktop-1280'],
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'assert-attention' }],
  },
  ...([['rail-minimize', ['public/boot', 'public/focus-view']], ['rail-shell', ['public/boot', 'public/machines']], ['camera-gestures', ['public/gestures', 'public/speech']], ['lazy-views', ['public/boot']]] as const).map(([name, covers]): Scenario => ({ name, covers, viewports: ['desktop-1280'], steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: `assert-${name}` }] })),
  {
    name: 'self-check-must-fail', covers: [],
    proveFailure: true,
    steps: [{ kind: 'open' }, { kind: 'settle' }, { kind: 'assert-grid', tickOffset: 1 }],
  },
];

export function layoutFor(viewport: Viewport): Layout {
  return decideLayout({ coarse: viewport.hasTouch, narrowWidth: viewport.width <= PHONE_MAX_WIDTH_PX });
}

function clampToRange(value: number, minimum: number, maximum: number): number {
  return Math.min(Math.max(value, minimum), maximum);
}

function resolveStepForViewport(step: Step, viewport: Viewport, layout: Layout): ResolvedStep {
  if (step.kind !== 'resize-by') return step;
  const widthDelta = layout === 'desktop' ? (step.deltaWidth ?? 0) : 0;
  const heightDelta = step.deltaHeight ?? 0;
  return {
    kind: 'resize',
    width: clampToRange(viewport.width + widthDelta, MIN_VIEWPORT_WIDTH_PX, MAX_VIEWPORT_WIDTH_PX),
    height: clampToRange(viewport.height + heightDelta, MIN_VIEWPORT_HEIGHT_PX, MAX_VIEWPORT_HEIGHT_PX),
    viewer: step.viewer,
  };
}

export function heightWithKeyboardUp(currentHeightPx: number, keyboardHeightPx: number): number {
  return clampToRange(currentHeightPx - keyboardHeightPx, MIN_VIEWPORT_HEIGHT_PX, MAX_VIEWPORT_HEIGHT_PX);
}

function viewportNamed(name: string): Viewport | null {
  return VIEWPORTS.find((viewport) => viewport.name === name) ?? null;
}

function otherPairViewportName(name: string): string {
  if (name === PAIR_VIEWPORTS[0]) return PAIR_VIEWPORTS[1];
  return PAIR_VIEWPORTS[0];
}

export function companionFor(viewport: Viewport, scenario: Scenario): Viewport | null {
  const declared = scenario.companionViewport;
  if (declared === undefined) return null;
  if (declared === viewport.name) return viewportNamed(otherPairViewportName(viewport.name));
  return viewportNamed(declared);
}

function needsSoftKeyboard(scenario: Scenario): boolean {
  return scenario.steps.some((step) => step.kind === 'keyboard');
}

export function needsSocketRoute(scenario: Pick<Scenario, 'steps'>): boolean {
  return scenario.steps.some((step) => step.kind === 'suspend' || step.kind === 'assert-continuity' || step.kind === 'assert-settings-back' || step.kind === 'open-card-dialog' || step.kind === 'probe-card-dialog-behavior' || step.kind === 'probe-card-dialog-parity' || step.kind === 'probe-second-viewer' || step.kind === 'probe-second-enter' || step.kind === 'assert-card-chrome' || step.kind === 'assert-add-session-picker' || step.kind === 'assert-first-run' || step.kind === 'assert-settings-secrets' || step.kind === 'assert-agent-sign-in' || step.kind === 'assert-attention' || step.kind === 'assert-plan-panel');
}

export function needsPlanGate(scenario: Scenario): boolean {
  return scenario.steps.some((step) => step.kind === 'assert-plan-panel');
}

export function needsUsage(scenario: Scenario): boolean {
  return scenario.steps.some((step) => step.kind === 'assert-usage-limits-steady' || step.kind === 'assert-view-keys');
}
export function needsEveryPhonePanel(scenario: Scenario): boolean {
  return scenario.steps.some((step) => step.kind === 'assert-phone-more-menu-reach');
}

export function needsRepoScan(scenario: Scenario): boolean {
  return scenario.steps.some((step) => step.kind === 'assert-add-session-picker');
}

export function needsGitOrigin(scenario: Scenario): boolean {
  if (scenario.projectSeed !== undefined) return true;
  return scenario.steps.some((step) => step.kind === 'assert-review-changes' || step.kind === 'assert-board-pane' || step.kind === 'assert-phone-changes' || step.kind === 'assert-rail-shell');
}

function scenarioRunsOnViewport(scenario: Scenario, viewport: Viewport, layout: Layout, proveFailure: boolean): boolean {
  if (scenario.proveFailure === true && !proveFailure) return false;
  if (scenario.phoneOnly === true && layout !== 'phone') return false;
  if (needsSoftKeyboard(scenario) && viewport.keyboardHeight === undefined) return false;
  if (scenario.viewports) return scenario.viewports.includes(viewport.name);
  if (scenario.fullMatrix === true) return true;
  return PAIR_VIEWPORTS.includes(viewport.name);
}

export function scenariosCovering(changedFolders: readonly string[]): string[] {
  return SCENARIOS.filter((scenario) => scenario.covers.some((folder) => changedFolders.includes(folder))).map((scenario) => scenario.name);
}

export function selectCases(options: CasesForOptions = {}): CaseSelection {
  const wantedViewportNames = options.viewportNames;
  const wantedScenarioNames = options.only;
  const selectedViewports = wantedViewportNames
    ? VIEWPORTS.filter((viewport) => wantedViewportNames.includes(viewport.name))
    : VIEWPORTS;
  const selectedScenarios = wantedScenarioNames
    ? SCENARIOS.filter((scenario) => wantedScenarioNames.includes(scenario.name))
    : SCENARIOS.filter((scenario) => scenario.runsOnlyWhenNamed !== true);
  const proveFailure = options.proveFailure === true;
  const resolved: HarnessCase[] = [];
  for (const viewport of selectedViewports) {
    const expectedLayout = layoutFor(viewport);
    for (const scenario of selectedScenarios) {
      if (!scenarioRunsOnViewport(scenario, viewport, expectedLayout, proveFailure)) continue;
      resolved.push({
        viewport,
        scenario: { ...scenario, steps: scenario.steps.map((step) => resolveStepForViewport(step, viewport, expectedLayout)) },
        expectedLayout,
        companion: companionFor(viewport, scenario),
      });
    }
  }
  const matchedScenarioNames = new Set(resolved.map((harnessCase) => harnessCase.scenario.name));
  const unmatchedOnly = wantedScenarioNames
    ? [...new Set(wantedScenarioNames)].filter((name) => !matchedScenarioNames.has(name))
    : [];
  return { cases: resolved, unmatchedOnly };
}

export const BOARD_ASK_QUESTION = 'Should refunds go through the card module too, or keep their own charge path so the two can change apart later?';
export const LONG_CHECKOUT_REPLY = `I changed src/checkout/checkout.js so the order total adds tax before the charge reaches the card module. ${'The tax table is read once per order, rounded to cents, and logged beside the order id for support. '.repeat(5)}`;

export const SHOWN_PAGE_FILE_NAME = 'chapter-ticks.html';
export const SHOWN_PAGE_TICKED_TEXT = 'Ticked';
export const SHOWN_PAGE_REPLY = 'The chapter ticks page is on the map.';
export const SHOW_CARD_BELOW_COMMAND = 'show-card-below ';
export const SHOWN_CARD_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="60" viewBox="0 0 240 60"><rect width="240" height="60" fill="#2f855a"/></svg>';
export const SHOWN_PAGE_HTML = `<!doctype html><html><head><title>Chapter ticks</title></head><body><button type="button" id="tick">Tick</button><script>
document.getElementById('tick').addEventListener('click', (event) => { event.currentTarget.textContent = '${SHOWN_PAGE_TICKED_TEXT}'; });
</script></body></html>`;
