import type { SessionAlertCategory } from '../../shared/contracts/machines.ts';

function waitingMessage(name: string, agentNote: string | null): string {
  if (agentNote) return `${name}: ${agentNote}`;
  return `${name} is waiting for your reply`;
}

const MESSAGE_BY_CATEGORY: Readonly<Record<SessionAlertCategory, (name: string, agentNote: string | null) => string>> = {
  waiting: waitingMessage,
  complete: (name) => `${name} finished working`,
  failed: (name) => `${name} failed`,
};

function hasNotifyMessage(category: string): category is SessionAlertCategory {
  return Object.hasOwn(MESSAGE_BY_CATEGORY, category);
}

function notifyMessageOf(category: SessionAlertCategory, name: string, agentNote: string | null = null): string {
  return MESSAGE_BY_CATEGORY[category](name, agentNote);
}

export { hasNotifyMessage, notifyMessageOf };
