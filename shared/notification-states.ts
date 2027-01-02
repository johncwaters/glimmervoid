
export const ESCALATION_INTERVAL_MS = 5 * 60_000;

export const NOTIFICATION_STATES = Object.freeze({
  IDLE:         'IDLE',
  PENDING:      'PENDING',
  DELIVERED:    'DELIVERED',
  ESCALATED:    'ESCALATED',
  ACKNOWLEDGED: 'ACKNOWLEDGED',
} as const);

export type NotificationState = (typeof NOTIFICATION_STATES)[keyof typeof NOTIFICATION_STATES];

export const NOTIFICATION_TRANSITIONS: Readonly<Record<NotificationState, Readonly<Partial<Record<string, NotificationState>>>>> = Object.freeze({
  [NOTIFICATION_STATES.IDLE]: {
    trigger:           NOTIFICATION_STATES.PENDING,
  },
  [NOTIFICATION_STATES.PENDING]: {
    deliver:           NOTIFICATION_STATES.DELIVERED,
    acknowledge:       NOTIFICATION_STATES.IDLE,
    session_destroyed: NOTIFICATION_STATES.IDLE,
  },
  [NOTIFICATION_STATES.DELIVERED]: {
    trigger:           NOTIFICATION_STATES.PENDING,
    escalation_tick:   NOTIFICATION_STATES.ESCALATED,
    acknowledge:       NOTIFICATION_STATES.ACKNOWLEDGED,
    session_destroyed: NOTIFICATION_STATES.IDLE,
  },
  [NOTIFICATION_STATES.ESCALATED]: {
    trigger:           NOTIFICATION_STATES.PENDING,
    escalation_tick:   NOTIFICATION_STATES.DELIVERED,
    acknowledge:       NOTIFICATION_STATES.ACKNOWLEDGED,
    session_destroyed: NOTIFICATION_STATES.IDLE,
  },
  [NOTIFICATION_STATES.ACKNOWLEDGED]: {
    reset:             NOTIFICATION_STATES.IDLE,
    session_destroyed: NOTIFICATION_STATES.IDLE,
  },
});
