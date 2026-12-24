type NotifyMessageCategory = 'waiting' | 'complete' | 'failed';

function waitingMessage(name: string, agentNote: string | null): string {
  if (agentNote) return `${name}: ${agentNote}`;
  return `${name} is waiting for your reply`;
}

const MESSAGE_BY_CATEGORY: Readonly<Record<NotifyMessageCategory, (name: string, agentNote: string | null) => string>> = {
  waiting: waitingMessage,
  complete: (name) => `${name} finished working`,
  failed: (name) => `${name} failed`,
};

function hasNotifyMessage(category: string): category is NotifyMessageCategory {
  return Object.hasOwn(MESSAGE_BY_CATEGORY, category);
}

function notifyMessageOf(category: NotifyMessageCategory, name: string, agentNote: string | null = null): string {
  return MESSAGE_BY_CATEGORY[category](name, agentNote);
}

export { hasNotifyMessage, notifyMessageOf };
export type { NotifyMessageCategory };
