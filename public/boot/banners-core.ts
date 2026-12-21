import type { NoticeTone, ServerMessageOf } from '#shared/contracts/control-messages.ts';
import { trackedReportNoticeText } from '#shared/post-turn-leftovers.ts';
import { shouldShowTelemetryNotice } from '../telemetry-notice-core.ts';
import { updateBanner } from '../updates-view-core.ts';

interface UpdateNoticeView {
  shown: boolean;
  text: string;
  tone: NoticeTone | undefined;
  releaseUrl: string | null;
  mode: string;
  command: string;
  isSecurityNotice: boolean;
  identity: string | null;
}

interface LeftoversNoticeView {
  shown: boolean;
  text: string;
  command: string;
}

interface TipNoticeView {
  shown: boolean;
  text: string;
  meta: string;
  actionLabel: string;
  revision: number;
}

export interface BannersState {
  update: UpdateNoticeView;
  dismissedUpdateIdentity: string | null | undefined;
  dismissedSecurityNoticeText: string | null;
  leftovers: LeftoversNoticeView;
  isLeftoversDismissed: boolean;
  telemetryShown: boolean;
  starTip: TipNoticeView;
  pushTip: TipNoticeView;
  hasPushTip: boolean;
  notifyPermissionTip: TipNoticeView;
}

const EMPTY_TIP: TipNoticeView = {
  shown: false,
  text: '',
  meta: '',
  actionLabel: '',
  revision: 0,
};

export const INITIAL_BANNERS_STATE: BannersState = {
  update: {
    shown: false,
    text: '',
    tone: undefined,
    releaseUrl: null,
    mode: '',
    command: '',
    isSecurityNotice: false,
    identity: null,
  },
  dismissedUpdateIdentity: undefined,
  dismissedSecurityNoticeText: null,
  leftovers: {
    shown: false,
    text: '',
    command: '',
  },
  isLeftoversDismissed: false,
  telemetryShown: false,
  starTip: EMPTY_TIP,
  pushTip: EMPTY_TIP,
  hasPushTip: false,
  notifyPermissionTip: EMPTY_TIP,
};

export const TELEMETRY_NOTICE_TEXT = 'Glimmervoid collects usage data to help us improve it. No prompts or project information are collected.';
const STAR_TIP_TEXT = 'Enjoying Glimmervoid? A star on GitHub helps others find it.';
const STAR_TIP_ACTION_LABEL = 'Star on GitHub';
const PUSH_TIP_TEXT = 'This phone can notify you when a session needs you, even with Glimmervoid closed.';
const PUSH_TIP_ACTION_LABEL = 'Set up notifications';
const NOTIFY_PERMISSION_TIP_TEXT = 'Get a desktop notification when a session needs you and this tab is in the background.';
const NOTIFY_PERMISSION_TIP_ACTION_LABEL = 'Allow notifications';

function updateIdentity(msg: ServerMessageOf<'update-status'>): string | null {
  const { latestSha, latest } = msg;
  if (typeof latest === 'string' && latest) return latest;
  if (typeof latestSha === 'string' && latestSha) return latestSha;
  return null;
}

export function hasUpdateActions(update: UpdateNoticeView): boolean {
  return update.releaseUrl !== null || update.mode === 'link' || update.mode === 'restart';
}

export function nextUpdateBannerState(
  state: BannersState,
  msg: ServerMessageOf<'update-status'>,
  savedDismissedUpdate: string | null,
): BannersState {
  const { mode, tone, text } = updateBanner(msg);
  const isSecurityNotice = tone === 'security';
  const readyVersion = msg.journalSummary?.readyVersion;
  if (!msg.updateAvailable && !readyVersion && !isSecurityNotice) {
    if (!state.update.shown) return state;
    return { ...state, update: { ...state.update, shown: false } };
  }
  const updateId = readyVersion || updateIdentity(msg);
  const identity = updateId && mode === 'restart' ? `${updateId}:ready` : updateId;
  if (isSecurityNotice && text === state.dismissedSecurityNoticeText) return state;
  if (!isSecurityNotice && state.dismissedUpdateIdentity !== undefined && identity === state.dismissedUpdateIdentity) return state;
  if (!isSecurityNotice && identity && savedDismissedUpdate === identity) return state;
  return {
    ...state,
    update: {
      shown: true,
      text,
      tone: isSecurityNotice ? 'failed' : undefined,
      releaseUrl: typeof msg.releaseUrl === 'string' && msg.releaseUrl ? msg.releaseUrl : null,
      mode,
      command: mode === 'command' ? String(msg.command ?? '') : '',
      isSecurityNotice,
      identity,
    },
  };
}

export function dismissUpdateBannerState(state: BannersState): {
  nextState: BannersState;
  persistDismissedIdentity: { shouldPersist: boolean; identity: string | null };
} {
  if (state.update.isSecurityNotice) {
    return {
      nextState: {
        ...state,
        update: { ...state.update, shown: false },
        dismissedSecurityNoticeText: state.update.text,
      },
      persistDismissedIdentity: { shouldPersist: false, identity: null },
    };
  }
  return {
    nextState: {
      ...state,
      update: { ...state.update, shown: false },
      dismissedUpdateIdentity: state.update.identity,
    },
    persistDismissedIdentity: { shouldPersist: true, identity: state.update.identity },
  };
}

export function nextLeftoversBannerState(
  state: BannersState,
  msg: ServerMessageOf<'post-turn-leftovers'>,
): BannersState {
  if (msg.repositories.length === 0) {
    if (!state.leftovers.shown) return state;
    return { ...state, leftovers: { ...state.leftovers, shown: false } };
  }
  if (state.isLeftoversDismissed) return state;
  return {
    ...state,
    leftovers: {
      shown: true,
      text: trackedReportNoticeText(msg.repositories.length),
      command: msg.command,
    },
  };
}

export function dismissLeftoversBannerState(state: BannersState): BannersState {
  return {
    ...state,
    leftovers: { ...state.leftovers, shown: false },
    isLeftoversDismissed: true,
  };
}

export function nextTelemetryBannerState(
  state: BannersState,
  settings: unknown,
  isDismissed: boolean,
): BannersState {
  if (!shouldShowTelemetryNotice(settings, isDismissed)) {
    if (!state.telemetryShown) return state;
    return { ...state, telemetryShown: false };
  }
  if (state.telemetryShown) return state;
  return { ...state, telemetryShown: true };
}

export function dismissTelemetryBannerState(state: BannersState): BannersState {
  if (!state.telemetryShown) return state;
  return { ...state, telemetryShown: false };
}

export function showStarTipState(state: BannersState): BannersState {
  return {
    ...state,
    starTip: {
      shown: true,
      text: STAR_TIP_TEXT,
      meta: '',
      actionLabel: STAR_TIP_ACTION_LABEL,
      revision: state.starTip.revision + 1,
    },
  };
}

export function closeStarTipState(state: BannersState): BannersState {
  if (!state.starTip.shown) return state;
  return { ...state, starTip: { ...state.starTip, shown: false } };
}

export function showPushTipState(state: BannersState): BannersState {
  return {
    ...state,
    hasPushTip: true,
    pushTip: {
      shown: true,
      text: PUSH_TIP_TEXT,
      meta: '',
      actionLabel: PUSH_TIP_ACTION_LABEL,
      revision: state.pushTip.revision + 1,
    },
  };
}

export function closePushTipState(state: BannersState): BannersState {
  if (!state.pushTip.shown) return state;
  return { ...state, pushTip: { ...state.pushTip, shown: false } };
}

export function showNotifyPermissionTipState(state: BannersState): BannersState {
  return {
    ...state,
    notifyPermissionTip: {
      shown: true,
      text: NOTIFY_PERMISSION_TIP_TEXT,
      meta: '',
      actionLabel: NOTIFY_PERMISSION_TIP_ACTION_LABEL,
      revision: state.notifyPermissionTip.revision + 1,
    },
  };
}

export function closeNotifyPermissionTipState(state: BannersState): BannersState {
  if (!state.notifyPermissionTip.shown) return state;
  return { ...state, notifyPermissionTip: { ...state.notifyPermissionTip, shown: false } };
}
