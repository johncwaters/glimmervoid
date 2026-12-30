import { once } from 'node:events';
import os from 'node:os';
import { DEFAULT_AGENT_ID, isKnownAgentId } from '../../../session/adapters/index.ts';
import type { Session } from '../../../session/sessions.ts';
import type { ClientMessageOf } from '../../../shared/contracts/index.ts';
import { SHELL_AGENT_ID } from '../../../shared/contracts/index.ts';
import { BETWEEN_TURN_STATES } from '../../../shared/states.ts';
import { errorMessage } from '../../../shared/text.ts';
import type { ControlSocket } from '../../backend/backend-websockets.ts';
import type { GlimmervoidConfig } from '../../config-store.ts';
import type { ControlHandlerDeps } from '../../control-handlers.ts';
import { buildTransferHandoffPrompt } from '../../core/transfer-handoff-core.ts';
import {
  applyTransferToWorktree,
  cleanupStagedTransferRefs,
  exportWorktreeTransfer,
  findLocalRepoForKey,
  readSessionRepositoryKey,
  stageTransferInRepo,
} from '../../git/session-transfer-git.ts';
import { SESSION_GONE_TEXT, replyTo } from '../control-context.ts';
import type { ControlContext } from '../control-context.ts';
import type { InvalidReplyTable } from '../core/control-dispatch-core.ts';

interface TransferHandlerOptions {
  context: Pick<ControlContext, 'sessions' | 'findSession' | 'createProjectSession'>;
  config: GlimmervoidConfig;
  readTracePage: ControlHandlerDeps['readTracePage'];
  setupRefusal: (setup: ClientMessageOf<'import-session-transfer'>['setup'], agentId: string) => { error: string } | null;
  sendFirstPrompt: (sessionId: string, prompt: string | undefined) => void;
  rollbackCreatedSession: (sessionId: string) => Promise<void>;
}

const WORKTREE_READY_TIMEOUT_MS = 30_000;

async function waitForWorktreeReady(session: Session): Promise<boolean> {
  if (session.effectiveCwd() !== session.path) return true;
  try {
    await once(session, 'worktree-ready', { signal: AbortSignal.timeout(WORKTREE_READY_TIMEOUT_MS) });
    return session.effectiveCwd() !== session.path;
  } catch (error) {
    console.warn(`[session-transfer] worktree-ready wait ended for ${session.id}: ${errorMessage(error)}`);
    return session.effectiveCwd() !== session.path;
  }
}

async function readRecentTraceRecords(readTracePage: ControlHandlerDeps['readTracePage'], sessionId: string) {
  if (!readTracePage) return [];
  try {
    const page = await readTracePage(sessionId, { after: 0, endingAt: 'tail' });
    return page.records;
  } catch (error) {
    console.warn(`[session-transfer] could not read trace for ${sessionId}: ${errorMessage(error)}`);
    return [];
  }
}

async function exportSessionTransfer(
  options: TransferHandlerOptions,
  request: ClientMessageOf<'export-session-transfer'>,
  socket: ControlSocket,
): Promise<void> {
  const fail = (error: string) => replyTo(socket, request, 'export-session-transfer-result', { id: request.id, ok: false, error });
  const session = options.context.findSession(request);
  const project = options.config.projects.find((entry) => entry.id === session?.id);
  if (!session || !project) return fail(SESSION_GONE_TEXT);
  if (session.ephemeral) return fail('Ephemeral sessions cannot be moved to another device.');
  if (session.agentId === SHELL_AGENT_ID) return fail('Shell sessions cannot be moved to another device.');
  if (project.repos && project.repos.length > 0) return fail('Multi-repository workspaces cannot be moved to another device yet.');
  if (!BETWEEN_TURN_STATES.includes(session.state) || session.isDeliveryInFlight()) {
    return fail('The agent is mid-turn. Move the session once it finishes.');
  }

  const cwd = session.effectiveCwd();
  const repositoryKey = await readSessionRepositoryKey(cwd);
  if (repositoryKey === null) {
    return fail('This session is not in a git repository with a GitHub origin, so another device cannot locate its clone.');
  }
  const exported = await exportWorktreeTransfer(cwd);
  if (!exported.ok) return fail(exported.error);

  const traceRecords = await readRecentTraceRecords(options.readTracePage, session.id);
  const handoffPrompt = buildTransferHandoffPrompt(traceRecords, os.hostname());

  replyTo(socket, request, 'export-session-transfer-result', {
    id: session.id,
    ok: true,
    transfer: {
      repositoryKey,
      sessionName: session.configuredName,
      agent: session.agentId,
      dangerouslySkipPermissions: session.dangerouslySkipPermissions,
      saneYolo: session.saneYolo,
      branch: exported.branch,
      headSha: exported.headSha,
      hasWip: exported.hasWip,
      bundleBase64: exported.bundleBase64,
      handoffPrompt,
    },
  });
}

async function importSessionTransfer(
  options: TransferHandlerOptions,
  request: ClientMessageOf<'import-session-transfer'>,
): Promise<{ ok: boolean; sessionId?: string; error?: string }> {
  const { transfer, setup } = request;
  if (!isKnownAgentId(transfer.agent)) return { ok: false, error: `This device does not support agent "${transfer.agent}".` };
  const badSetup = options.setupRefusal(setup, transfer.agent);
  if (badSetup) return { ok: false, error: badSetup.error };

  const configuredPaths = options.config.projects.flatMap((entry) => (entry.repos === undefined && entry.path ? [entry.path] : []));
  const repoPath = await findLocalRepoForKey(transfer.repositoryKey, configuredPaths, options.config.repoRoots ?? []);
  if (repoPath === null) {
    return { ok: false, error: `No clone of ${transfer.repositoryKey} was found on this device. Clone it into a repo root and try again.` };
  }

  const staged = await stageTransferInRepo(repoPath, transfer);
  if (!staged.ok) return { ok: false, error: staged.error };

  const created = options.context.createProjectSession({
    name: transfer.sessionName,
    path: repoPath,
    agent: transfer.agent !== DEFAULT_AGENT_ID ? transfer.agent : undefined,
    dangerouslySkipPermissions: transfer.dangerouslySkipPermissions,
    saneYolo: transfer.saneYolo,
    requireExistingPath: true,
    runSettings: setup ? { agentSetup: { ...setup, instructions: '' } } : {},
  });
  if (!created.ok) {
    await cleanupStagedTransferRefs(repoPath, staged.headRef, staged.wipRef);
    return { ok: false, error: created.error };
  }

  const abortImport = async (error: string) => {
    await cleanupStagedTransferRefs(repoPath, staged.headRef, staged.wipRef);
    await options.rollbackCreatedSession(created.project.id);
    return { ok: false, error };
  };

  const session = options.context.sessions.get(created.project.id);
  if (!session) return abortImport('The new session did not stay loaded on this device.');

  const isWorktreeReady = await waitForWorktreeReady(session);
  const worktreePath = session.effectiveCwd();
  if (!isWorktreeReady || worktreePath === repoPath) {
    return abortImport('Could not prepare a dedicated worktree on this device, so the source session was left untouched.');
  }

  const applied = await applyTransferToWorktree(worktreePath, transfer.headSha, staged.wipRef);
  if (!applied.ok) return abortImport(applied.error);

  options.sendFirstPrompt(created.project.id, transfer.handoffPrompt ?? undefined);
  await cleanupStagedTransferRefs(repoPath, staged.headRef, staged.wipRef);
  return { ok: true, sessionId: created.project.id };
}

export function createSessionTransferHandlers(options: TransferHandlerOptions) {
  return {
    exportTransfer: (request: ClientMessageOf<'export-session-transfer'>, socket: ControlSocket) => exportSessionTransfer(options, request, socket),
    importTransfer: (request: ClientMessageOf<'import-session-transfer'>) => importSessionTransfer(options, request),
    invalidReplies: {
      'export-session-transfer': (payload, requestId, message) => ({ type: 'export-session-transfer-result', requestId, id: typeof payload?.id === 'string' ? payload.id : '', ok: false, error: message }),
      'import-session-transfer': (_payload, requestId, message) => ({ type: 'import-session-transfer-result', requestId, ok: false, error: message }),
    } satisfies InvalidReplyTable,
  };
}
