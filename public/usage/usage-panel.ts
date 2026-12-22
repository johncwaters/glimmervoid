import './usage-panel.css';
import './chart-strip.css';
import './usage-motion.css';
import { clock } from '#shared/clock.ts';
import { isPanelHidden } from '../dom-helpers.ts';
import { onSessionTick } from '../session-card/session-tick.ts';
import { accountColourOf } from '../agent-account-colour.ts';
import { onAgentAccountsChanged } from '../agent-logins.ts';
import { agentAccountStatuses } from '../state/collections/agent-accounts.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import type { ViewModule, ViewRefreshReason } from '../view-registry-core.ts';
import {
  openUsageSession,
  reportUsageAction,
  requestUsageReport,
  sessionMeterOf,
  setUsageLookingProbe,
  setUsageRange,
  subscribeUsage,
  usageRefreshStatus,
  usageSnapshot,
} from './usage-store.ts';
import type { UsageChange } from './usage-store.ts';
import { limitCards } from './limit-cards-core.ts';
import { usagePanelView } from './usage-view-core.ts';
import type { BreakdownTab, UsagePanelView, UsageRangeKey } from './usage-view-core.ts';
import { mountUsagePanelIsland } from './UsagePanel.tsx';
import type { UsagePanelState } from './UsagePanel.tsx';

const LIMIT_CARDS_REFRESH_MS = 10_000;

let panelHost: HTMLElement | null = null;
let limitCardsBuiltAtMs = 0;
let breakdownTab: BreakdownTab = 'agent';

const accounts = { statuses: agentAccountStatuses, colourOf: accountColourOf };

function currentView(now: number): UsagePanelView {
  const snapshot = usageSnapshot();
  return usagePanelView({
    report: snapshot.report,
    sessions: snapshot.sessions?.sessions ?? [],
    planLimitsByVendor: snapshot.planLimitsByVendor,
    accountPlanLimits: snapshot.accountPlanLimits,
    rangeKey: snapshot.rangeValue,
    breakdownTab,
    meterOf: sessionMeterOf,
    accounts,
  }, now);
}

const initialNow = clock.nowMs();

const state: UsagePanelState = {
  view: createSyncedSignal(currentView(initialNow)),
  refresh: createSyncedSignal(usageRefreshStatus()),
  nowMs: createSyncedSignal(initialNow),
};

function isPanelShown(): boolean {
  return panelHost !== null && !isPanelHidden(panelHost);
}

function showCurrentView(): void {
  const now = clock.nowMs();
  state.nowMs.update(now);
  state.view.update(currentView(now));
  limitCardsBuiltAtMs = now;
}

function advanceClock(): void {
  if (!isPanelShown()) return;
  const now = clock.nowMs();
  state.nowMs.update(now);
  if (now - limitCardsBuiltAtMs < LIMIT_CARDS_REFRESH_MS) return;
  limitCardsBuiltAtMs = now;
  const { planLimitsByVendor, accountPlanLimits } = usageSnapshot();
  state.view.update({ ...state.view.peek(), limitCards: limitCards(planLimitsByVendor, accountPlanLimits, now, accounts) });
}

function applyUsageChange(change: UsageChange): void {
  if (change === 'refresh-status') {
    state.refresh.update(usageRefreshStatus());
    return;
  }
  if (!isPanelShown()) return;
  showCurrentView();
}

function selectRange(rangeKey: UsageRangeKey): void {
  reportUsageAction('range');
  setUsageRange(rangeKey);
}

function selectBreakdown(tab: BreakdownTab): void {
  breakdownTab = tab;
  showCurrentView();
}

function refreshReport(): void {
  reportUsageAction('refresh');
  requestUsageReport({ force: true });
}

function mountUsageView(parent: HTMLElement): void {
  if (panelHost) return;
  panelHost = parent;
  setUsageLookingProbe(isPanelShown);
  subscribeUsage(applyUsageChange);
  onAgentAccountsChanged(() => {
    if (isPanelShown()) showCurrentView();
  });
  onSessionTick(advanceClock);
  showCurrentView();
  mountUsagePanelIsland(parent, state, { refreshReport, selectRange, selectBreakdown, openSession: openUsageSession });
}

function refreshUsageView(reason: ViewRefreshReason): void {
  if (reason === 'shown') showCurrentView();
  requestUsageReport();
}

const view: ViewModule<HTMLElement> = { mount: mountUsageView, refresh: refreshUsageView };

export { view };
