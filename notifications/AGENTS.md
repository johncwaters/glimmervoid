<!-- Generated: 2026-07-03 -->

# notifications

## Purpose
The notification domain: the lifecycle state machine deciding when the operator is notified, and the delivery channel adapters.

## Key Files

| File | Description |
|------|-------------|
| `notification-manager.ts` | Notification lifecycle state machine (states in `../shared/notification-states.ts`); an alert counts as seen only on the viewing browser's alert-seen reply |
| `phone-alerts.ts` | The saved alerts and the whole phone rung: wait, retries, refusals, expiry (`phone-alerts.json`) |
| `channels/` | web-notification (primary, via control WS) plus the Telegram, Slack and Web Push phone targets; see `channels/AGENTS.md` |

## For AI Agents
- The per-state notify decision lives in `../session/core/notify-gate.ts`; the manager only owns entry lifecycle and timers.
- See root `AGENTS.md` ("Notifications (lifecycle + delivery)") for the delivery contract.

## Invariants

Each entry is a rule, its why, and where it is pinned. Mechanism lives in the code.

### Notifications

- Acknowledge the old entry BEFORE deciding the new one, or a WAITING to COMPLETE hop lands on a live DELIVERED entry and delivers nothing.
- Terminal categories fire once per WORK CYCLE, started only by a USER-driven RUNNING entry, so a lead waking N times per prompt fires once. `user_kill` is always silent. A cycle started by a child-news line the server itself delivered fires no COMPLETE or DONE (operator ruling F194: no need to look at a parent acting on its child's news); the mark comes from the delivery, never from prompt text, so it holds on every driver, and it ends at the next cycle start, a WAITING, operator input or INITIALIZING, so only that one cycle is quiet.
- Every alert delivers at once; it counts as seen only when a focused browser showing that session replies `alert-seen` (operator ruling 2026-10-31). Never acknowledge on a cached viewed claim: a suspended laptop keeps its socket up to the 75 s heartbeat deadline and would swallow the phone ping.
- Phone pings are durable, browser notifications are not (operator ruling): a lost phone ping is unacceptable, a duplicate is a shrug. `phone-alerts.ts` is the one owner: a channel that queues its own text cannot tell the alert was answered and sends it anyway, so targets hold no state. A phone hears a session alert ONLY through phone escalation, never with the first delivery, even with no dashboard open (operator ruling 2026-10-28: the phone hears only about input left sitting).
- One alert, one phone ping (operator ruling 2026-12-13): Telegram stands in for phone push, so it sends only when no phone push is live, or every live one is refused or failing. Only a PHONE's subscription holds it back; a laptop's push reaches nobody who walked away. Slack posts to a channel others may read, so it always sends.
- Shutdown stops `phone-alerts.ts` BEFORE it kills sessions, or the state changes of dying sessions acknowledge every saved alert. After a restart a session has left the state whose exit acknowledges, so the operator's own prompt acknowledges too.
- One alert group clock spans every session: dashboard deliveries within the 3000ms grouping window of a group's start fold into it, so the browser sounds once per burst, and again only for more urgent news a Chime or Soft keys take can name; the browser decides sound only from the `notify` message's group, never from raw state.
- The phone rung measures operator idleness, not entry age: keystrokes in ANY session defer it, and typing on for a full delay after the entry counts as seen (operator ruling, one ping per idle burst, not one per session). Only real keystrokes count, never terminal replies (`isOperatorKeystroke`).
