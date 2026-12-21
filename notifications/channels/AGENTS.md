# channels

## Purpose
Delivery adapters. Dumb pipes: the browser channel serves `notification-manager.ts`, the phone targets serve `phone-alerts.ts`, and all waiting, grouping, retry and suppression lives in those two, so a target reports only `delivered`, `refused` or `retry` and holds no state.

## Key Files

| File | Description |
|------|-------------|
| `web-notification.ts` | Browser channel: broadcasts a `notify` message over the control WebSocket (via `server/backend/backend-notifications.ts`) |
| `telegram.ts`, `slack.ts`, `web-push.ts` | Phone targets |
