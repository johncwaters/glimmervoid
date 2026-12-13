<!-- Parent: ../AGENTS.md -->
<!-- Generated: 2026-06-10 | Updated: 2026-06-10 -->

# channels

## Purpose
Delivery adapters. Dumb pipes: the browser channel serves `notification-manager.ts`, the phone targets serve `phone-alerts.ts`, and all waiting, grouping, retry and suppression lives in those two.

## Key Files

| File | Description |
|------|-------------|
| `web-notification.ts` | PRIMARY channel: broadcasts a `notify` message over the control WebSocket; each connected browser raises a native Notification (routed to Windows Action Center by the browser) |

## For AI Agents

### Working In This Directory
- Keep adapters stateless. A phone target only reports `delivered`, `refused` or `retry`; what happens next is decided in `phone-alerts.ts`.

### Testing Requirements
- Channel changes are verified by triggering a notification in `npm run dev`.

## Dependencies

### Internal
- `notifications/notification-manager.ts`, `notifications/phone-alerts.ts` - the consumers
- `server/backend/backend.ts` - control-WS broadcast used by `web-notification.ts`

<!-- MANUAL: Any manually added notes below this line are preserved on regeneration -->
