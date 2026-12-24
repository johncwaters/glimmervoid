import type { MachineView } from '../../shared/contracts/machines.ts';
import type { MachineLink } from './machine-link.ts';

type LinkWait = 'reached' | 'timed-out' | 'stopped';

function waitForView(link: MachineLink, isReached: (view: MachineView) => boolean, timeoutMs: number | null = null): Promise<LinkWait> {
  return new Promise((resolve) => {
    let deadline: NodeJS.Timeout | null = null;
    const finish = (outcome: LinkWait): void => {
      if (deadline !== null) clearTimeout(deadline);
      link.events.off('change', check);
      link.events.off('stopped', finishStopped);
      resolve(outcome);
    };
    const check = (view: MachineView): void => { if (isReached(view)) finish('reached'); };
    const finishStopped = (): void => finish('stopped');
    if (timeoutMs !== null) deadline = setTimeout(() => finish('timed-out'), timeoutMs);
    link.events.on('change', check);
    link.events.once('stopped', finishStopped);
    if (link.isStopped()) return finish('stopped');
    check(link.view());
  });
}

function waitForFeedClosed(link: MachineLink, timeoutMs: number): Promise<void> {
  if (!link.hasOpenFeed()) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(deadline);
      link.events.off('feedClosed', finish);
      resolve();
    };
    const deadline = setTimeout(finish, timeoutMs);
    link.events.once('feedClosed', finish);
  });
}

export { waitForFeedClosed, waitForView };
