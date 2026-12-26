import { createNotifyCycle } from './core/notify-gate.ts';
import type { Session } from './sessions.ts';

type NotifyCycle = ReturnType<typeof createNotifyCycle>;

const cycleBySession = new WeakMap<Session, NotifyCycle>();

function notifyCycleOf(session: Session): NotifyCycle {
  const cycle = cycleBySession.get(session) ?? createNotifyCycle();
  cycleBySession.set(session, cycle);
  return cycle;
}

export { notifyCycleOf };
