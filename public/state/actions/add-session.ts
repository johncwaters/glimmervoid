import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import { DEFAULT_REPLY_TIMEOUT_MS } from '../../action-status.ts';
import { sendControlRequest } from '../../control-ws.ts';
import { HOME_SERVER } from '../../server-url.ts';
import type { ServerKey } from '../../server-url.ts';
import { addSessionAgainFailureText, addSessionFailureText } from '../../session-actions-core.ts';
import { defineAction } from '../define-action.ts';

export function scanRepoRoots(server: ServerKey): Promise<ServerMessage> {
  return sendControlRequest('scan-repo-roots', { includeSuggestions: true, includeActivity: true }, { timeoutMs: DEFAULT_REPLY_TIMEOUT_MS, server });
}

export function listAddSessionAgents(server: ServerKey = HOME_SERVER): Promise<ServerMessage> {
  return sendControlRequest('list-agents', {}, { timeoutMs: DEFAULT_REPLY_TIMEOUT_MS, server });
}

export function requestAddSessionSettings(server: ServerKey): Promise<ServerMessage> {
  return sendControlRequest('get-settings', {}, { timeoutMs: DEFAULT_REPLY_TIMEOUT_MS, server });
}

export function listStartPicks(server: ServerKey): Promise<ServerMessage> {
  return sendControlRequest('list-start-picks', {}, { timeoutMs: DEFAULT_REPLY_TIMEOUT_MS, server });
}

export function listAgentAccounts(server: ServerKey): Promise<ServerMessage> {
  return sendControlRequest('get-agent-accounts', {}, { timeoutMs: DEFAULT_REPLY_TIMEOUT_MS, server });
}

interface AddSessionInput {
  name: string;
  path: string;
  cloneUrl?: string;
  repos?: string[];
  agent?: string;
  dangerouslySkipPermissions?: boolean;
  saneYolo?: boolean;
  runInPlace?: boolean;
  accountId?: string | null;
  resumeSessionId?: string;
  prompt?: string;
  setup?: unknown;
  timeoutMs?: number;
  server?: ServerKey;
  failureWords?: 'quick-add' | 'first-run';
}

const addSessionAction = defineAction<AddSessionInput>({
  type: 'add-session',
  timeoutMs: (input) => input.timeoutMs ?? DEFAULT_REPLY_TIMEOUT_MS,
  payload: ({ timeoutMs: _timeoutMs, server: _server, failureWords: _failureWords, ...wirePayload }) => wirePayload,
  server: ({ server }) => server,
  isReplyOk: (reply) => reply.type === 'add-session-result' && reply.ok,
  noticeSource: 'Add session',
  rollbackNotice: (error, input, failure) => {
    const detail = error instanceof Error ? error.message : String(error);
    if (input.failureWords === 'quick-add') return addSessionAgainFailureText(detail, failure.refusedReply);
    if (input.failureWords === 'first-run') return addSessionFailureText(detail, failure.refusedReply);
    return `The session was not added: ${detail}`;
  },
});

export default addSessionAction;
