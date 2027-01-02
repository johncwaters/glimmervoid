import { errorMessage } from "../shared/text.ts";
import { EventEmitter } from 'node:events';

import { ESCALATION_INTERVAL_MS, NOTIFICATION_STATES as NS, NOTIFICATION_TRANSITIONS } from '../shared/notification-states.ts';
import type { PhoneAlerts } from './phone-alerts.ts';
import { ATTENTION_NOTE_NOTIFY_CATEGORY, QUIET_NOTIFY_CATEGORIES } from '../shared/contracts/session.ts';
import type { OutcomeRecorder } from '../shared/outcome-names.ts';
import type { NotificationState } from '../shared/notification-states.ts';
import type { NotifyAlertGroup } from '../shared/contracts/control-messages.ts';
import { clock } from '../shared/clock.ts';


interface AlertGroup {
  id: number;
  startedAtMs: number;
  sessionIds: string[];
}

interface NotificationContext {
  escalationCount: number;
  timestamp: number;
  group?: NotifyAlertGroup;
}

type NotificationChannelFn = (
  sessionName: string,
  category: string,
  message: string,
  context: NotificationContext,
) => void;

interface RegisteredChannel {
  name: string;
  fn: NotificationChannelFn;
}

interface NotificationEntry {
  state: NotificationState;
  category: string | null;
  message: string | null;
  agentNote: string | null;
  repeatsWhileWaiting: boolean;
  timer: NodeJS.Timeout | null;
  escalationCount: number;
}

interface NotificationManagerOptions {
  escalationIntervalMs?: number;
  alertGroupWindowMs?: number;
}

interface NotificationManagerDependencies extends NotificationManagerOptions {
  phoneAlerts?: Pick<PhoneAlerts, 'raise' | 'clear' | 'noteOperatorActivity' | 'savedSessionIds' | 'recheck'> | null;
  recordOutcome?: OutcomeRecorder;
  now?: () => number;
}

function isQuietCategory(category: string | null): boolean {
  return category !== null && QUIET_NOTIFY_CATEGORIES.has(category);
}

function wouldNoteHideLiveAlert(entry: NotificationEntry, category: string): boolean {
  if (category !== ATTENTION_NOTE_NOTIFY_CATEGORY) return false;
  return entry.state !== NS.IDLE && !isQuietCategory(entry.category);
}

class NotificationManager extends EventEmitter {
  _entries: Map<string, NotificationEntry>;
  _channels: RegisteredChannel[];
  _escalationIntervalMs: number;
  _alertGroupWindowMs: number;
  _phoneAlerts: Pick<PhoneAlerts, 'raise' | 'clear' | 'noteOperatorActivity' | 'savedSessionIds' | 'recheck'> | null;
  _alertGroup: AlertGroup | null;
  _recordOutcome: OutcomeRecorder;
  _now: () => number;

  constructor({
    escalationIntervalMs = ESCALATION_INTERVAL_MS,
    alertGroupWindowMs = 3000,
    phoneAlerts = null,
    recordOutcome = () => {},
    now = () => clock.nowMs(),
  }: NotificationManagerDependencies = {}) {
    super();
    this._entries = new Map();
    this._channels = [];
    this._escalationIntervalMs = escalationIntervalMs;
    this._alertGroupWindowMs = alertGroupWindowMs;
    this._phoneAlerts = phoneAlerts;
    this._alertGroup = null;
    this._recordOutcome = recordOutcome;
    this._now = now;
  }


  getNotificationState(sessionName: string): NotificationState {
    const entry = this._entries.get(sessionName);
    return entry ? entry.state : NS.IDLE;
  }

  registerChannel(name: string, fn: NotificationChannelFn): void {
    this._channels.push({ name, fn });
  }

  savedAlertIds(): string[] {
    return this._phoneAlerts?.savedSessionIds() ?? [];
  }

  recheckPhoneAlerts(): void {
    this._phoneAlerts?.recheck();
  }

  trigger(sessionName: string, category: string, message: string, agentNote: string | null = null, delivery: 'normal' | 'reminder' = 'normal'): boolean {
    this._ensureEntry(sessionName);
    const entry = this._entries.get(sessionName);
    if (!entry) return false;
    const stateTransitions = NOTIFICATION_TRANSITIONS[entry.state];
    if (!stateTransitions || !('trigger' in stateTransitions)) return false;
    if (delivery === 'reminder' && entry.category === 'waiting') return false;
    if (wouldNoteHideLiveAlert(entry, category)) return false;
    entry.repeatsWhileWaiting = category === 'waiting' && delivery === 'normal';
    entry.category = category;
    entry.message = message;
    entry.agentNote = agentNote;
    entry.escalationCount = 0;
    const hasAlerted = this._transition(sessionName, 'trigger');
    if (hasAlerted && !isQuietCategory(category)) this._phoneAlerts?.raise(sessionName, category, message);
    return hasAlerted;
  }

  acknowledge(sessionName: string): void {
    this._phoneAlerts?.clear(sessionName);
    const entry = this._entries.get(sessionName);
    if (!entry || entry.state === NS.IDLE) return;
    this._transition(sessionName, 'acknowledge');
  }

  noteOperatorActivity(): void {
    this._phoneAlerts?.noteOperatorActivity();
  }

  destroy(): void {
    for (const [, entry] of this._entries) this._clearTimer(entry);
    this._entries.clear();
    this._alertGroup = null;
    this._channels = [];
    this.removeAllListeners();
  }


  _ensureEntry(sessionName: string): void {
    if (!this._entries.has(sessionName)) {
      this._entries.set(sessionName, {
        state: NS.IDLE,
        category: null,
        message: null,
        agentNote: null,
        repeatsWhileWaiting: false,
        timer: null,
        escalationCount: 0,
      });
    }
  }

  _transition(sessionName: string, event: string): boolean {
    const entry = this._entries.get(sessionName);
    if (!entry) return false;

    const stateTransitions = NOTIFICATION_TRANSITIONS[entry.state];
    if (!stateTransitions || !(event in stateTransitions)) {
      return false;
    }

    const from = entry.state;
    const to = stateTransitions[event];
    if (!to) return false;

    if (from === to) return true;

    this._exitHook(sessionName, entry, from);

    entry.state = to;

    this._entryHook(sessionName, entry, to);

    this.emit('notification-state-change', {
      session: sessionName,
      from, to, event,
      category: entry.category,
      agentNote: entry.agentNote,
    });

    return true;
  }

  _entryHook(sessionName: string, entry: NotificationEntry, state: NotificationState): void {
    switch (state) {
      case NS.PENDING:
        this._transition(sessionName, 'deliver');
        break;

      case NS.DELIVERED:
        this._deliverToDashboard(sessionName, entry);
        if (entry.repeatsWhileWaiting) {
          this._armEscalation(sessionName, entry);
        }
        break;

      case NS.ESCALATED:
        entry.escalationCount++;
        this._deliverToDashboard(sessionName, entry);
        this._armEscalation(sessionName, entry);
        break;

      case NS.ACKNOWLEDGED:
        this._clearTimer(entry);
        this._transition(sessionName, 'reset');
        break;

      case NS.IDLE:
        this._clearTimer(entry);
        this._entries.delete(sessionName);
        break;
    }
  }

  _armEscalation(sessionName: string, entry: NotificationEntry): void {
    entry.timer = setTimeout(() => {
      entry.timer = null;
      this._transition(sessionName, 'escalation_tick');
    }, this._escalationIntervalMs);
  }

  _exitHook(_sessionName: string, entry: NotificationEntry, state: NotificationState): void {
    if (state === NS.DELIVERED || state === NS.ESCALATED) {
      this._clearTimer(entry);
    }
  }


  _deliverToDashboard(sessionName: string, entry: NotificationEntry): void {
    if (isQuietCategory(entry.category)) {
      this._deliverViaChannels(sessionName, entry);
      return;
    }
    const group = this._placeInAlertGroup(sessionName);
    this._deliverViaChannels(sessionName, entry, group);
  }

  _placeInAlertGroup(sessionName: string): NotifyAlertGroup {
    const nowMs = this._now();
    const currentGroup = this._alertGroup;
    const isCurrentGroupOpen = currentGroup !== null && nowMs - currentGroup.startedAtMs < this._alertGroupWindowMs;
    if (!isCurrentGroupOpen) {
      const startedGroup = { id: (currentGroup?.id ?? 0) + 1, startedAtMs: nowMs, sessionIds: [sessionName] };
      this._alertGroup = startedGroup;
      return { id: startedGroup.id, isStart: true, sessionIds: [...startedGroup.sessionIds] };
    }
    if (!currentGroup.sessionIds.includes(sessionName)) currentGroup.sessionIds = [...currentGroup.sessionIds, sessionName];
    return { id: currentGroup.id, isStart: false, sessionIds: [...currentGroup.sessionIds] };
  }

  _deliverViaChannels(sessionName: string, entry: NotificationEntry, group?: NotifyAlertGroup): void {
    const { category, message } = entry;
    if (category === null || message === null) return;
    const context = {
      escalationCount: entry.escalationCount,
      timestamp: clock.nowMs(),
      ...(group ? { group } : {}),
    };
    for (const channel of this._channels) {
      try {
        channel.fn(sessionName, category, message, context);
        this._recordOutcome('notifyDelivered');
      } catch (err) {
        this._recordOutcome('notifyFailed');
        console.warn(`[channel:${channel.name}] delivery failed: ${errorMessage(err)}`);
      }
    }
  }

  _clearTimer(entry: NotificationEntry): void {
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  }
}

export { NotificationManager };
