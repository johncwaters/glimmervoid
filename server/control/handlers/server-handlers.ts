import type { ClientMessageOf } from '../../../shared/contracts/index.ts';
import { CLIENT_LOG_SCOPE_MAX_CHARS, CLIENT_LOG_TEXT_MAX_CHARS } from '../../../shared/contracts/control-messages.ts';
import { DashboardTelemetryReport } from '../../../shared/contracts/telemetry.ts';
import type { ControlSocket } from '../../backend/backend-websockets.ts';
import type { ControlHandlerDeps } from '../../control-handlers.ts';
import { sanitizeOneLine } from '../../core/text-core.ts';
import type { ControlContext } from '../control-context.ts';
import { sendError } from '../control-context.ts';
import type { ControlHandlerGroup, ControlHandlerTable, InvalidReplyTable } from '../core/control-dispatch-core.ts';

function connectFramesOf({ getUpdateStatus, getUpdateJournal, getPostTurnLeftoversNotice, starHint, machines }: ControlHandlerDeps): readonly unknown[] {
  const frames: unknown[] = [];
  const update = getUpdateStatus?.() ?? null;
  if (update) frames.push({ type: 'update-status', ...update });
  const updateJournal = getUpdateJournal?.() ?? null;
  if (updateJournal) frames.push({ type: 'update-progress', journal: updateJournal });
  const postTurnLeftoversNotice = getPostTurnLeftoversNotice?.() ?? null;
  if (postTurnLeftoversNotice) frames.push(postTurnLeftoversNotice);
  frames.push(...(starHint?.pendingHintMessages() ?? []));
  if (machines) frames.push(machines.snapshotMessage() ?? { type: 'machines-snapshot', machines: [], homeRepositories: [] });
  return frames;
}

function noteStarHintReport(starHint: ControlHandlerDeps['starHint'], report: DashboardTelemetryReport): void {
  if (!starHint || report.event !== 'operator_action' || report.properties.surface !== 'star') return;
  if (report.properties.action === 'shown') void starHint.settleStar('shown');
  if (report.properties.action === 'open') void starHint.settleStar('starred');
  if (report.properties.action === 'dismiss') void starHint.settleStar('dismissed');
}

function answerMachineFramePath(machines: ControlHandlerDeps['machines'], msg: ClientMessageOf<'machine-frame-path'>, ws: ControlSocket): void {
  const outcome = machines?.framePathFor(ws, msg.machineId) ?? { ok: false, error: 'Linked machines are not available on this server.' };
  ws.send(JSON.stringify({ type: 'machine-frame-path-result', requestId: msg.requestId || null, machineId: msg.machineId, ...outcome }));
}

async function answerWakeMachine(machines: ControlHandlerDeps['machines'], msg: ClientMessageOf<'wake-machine'>, ws: ControlSocket): Promise<void> {
  const outcome = await machines?.wakeMachine(msg.machineId) ?? { ok: false, error: 'Linked machines are not available on this server.' };
  ws.send(JSON.stringify({ type: 'wake-machine-result', requestId: msg.requestId || null, machineId: msg.machineId, ...outcome }));
}

function machineHandlersOf(machines: ControlHandlerDeps['machines']) {
  return {
    'machine-frame-path': (msg: ClientMessageOf<'machine-frame-path'>, ws: ControlSocket) => { answerMachineFramePath(machines, msg, ws); },
    'wake-machine': (msg: ClientMessageOf<'wake-machine'>, ws: ControlSocket) => answerWakeMachine(machines, msg, ws),
  };
}

const MACHINE_INVALID_REPLIES = {
  'machine-frame-path': (_msg, requestId, message) => ({ type: 'machine-frame-path-result', requestId, ok: false, error: message }),
  'wake-machine': (_msg, requestId, message) => ({ type: 'wake-machine-result', requestId, ok: false, error: message }),
} satisfies InvalidReplyTable;

function createServerHandlers(context: ControlContext, deps: ControlHandlerDeps): ControlHandlerGroup {
  const { replyApplied } = context;
  const {
    broadcastControlFlushed,
    requestShutdown,
    requestRestart,
    acknowledgeSeenAlert,
    setTerminalColors,
    recheckPostTurnLeftovers = null,
    starHint = null,
    checkNow = null,
    applyUpdate = null,
    noteRestartRequested = null,
  } = deps;

  function handlePing(msg: ClientMessageOf<'ping'>, ws: ControlSocket): void {
    if (!msg.requestId) return;
    ws.send(JSON.stringify({ type: 'pong', requestId: msg.requestId }));
  }

  function captureDashboardTelemetry(msg: ClientMessageOf<'dashboard-telemetry'>): void {
    const report = DashboardTelemetryReport.safeParse(msg);
    if (!report.success) return;
    noteStarHintReport(starHint, report.data);
    deps.telemetry?.capture?.(report.data.event, report.data.properties);
  }

  function handleShutdown(): void {
    console.log('[control] Shutdown requested via UI');
    void broadcastControlFlushed({ type: 'shutting-down' }).then(() => requestShutdown?.());
  }

  async function handleUpdateCheck(msg: ClientMessageOf<'update-check'>, ws: ControlSocket): Promise<void> {
    if (!checkNow) {
      const error = '[update-check-unavailable] Update checking is unavailable.';
      replyApplied(ws, msg, 'update-action-result', { ok: false, error });
      if (!msg.requestId) sendError(ws, error, { scope: 'update' });
      return;
    }
    await checkNow();
    replyApplied(ws, msg, 'update-action-result', { ok: true, error: null });
  }

  async function handleUpdateApply(msg: ClientMessageOf<'update-apply'>, ws: ControlSocket): Promise<void> {
    if (!applyUpdate) {
      const error = '[update-apply-unavailable] Update application is unavailable.';
      replyApplied(ws, msg, 'update-action-result', { ok: false, error });
      if (!msg.requestId) sendError(ws, error, { scope: 'update' });
      return;
    }
    const outcome = await applyUpdate();
    if (outcome.ok) {
      replyApplied(ws, msg, 'update-action-result', { ok: true, error: null });
      return;
    }
    const error = `[${outcome.reason || 'update-refused'}] ${outcome.message}`;
    replyApplied(ws, msg, 'update-action-result', { ok: false, error });
    if (!msg.requestId) sendError(ws, error, { scope: 'update' });
  }

  function handleRestart(_msg: ClientMessageOf<'restart-server'>): void {
    noteRestartRequested?.();
    console.log('[control] Restart requested via UI');
    void broadcastControlFlushed({ type: 'restarting' }).then(() => requestRestart?.());
  }

  function afterConnect(): void {
    recheckPostTurnLeftovers?.();
  }

  const handlers = {
    'ping': handlePing,
    'shutdown': handleShutdown,
    'restart-server': handleRestart,
    'update-check': handleUpdateCheck,
    'update-apply': handleUpdateApply,
    'alert-seen': (msg: ClientMessageOf<'alert-seen'>) => { if (acknowledgeSeenAlert) acknowledgeSeenAlert(msg.id); },
    ...machineHandlersOf(deps.machines),
    'terminal-colors': (msg: ClientMessageOf<'terminal-colors'>) => { setTerminalColors?.({ background: msg.background, foreground: msg.foreground }); },
    'client-error': (msg: ClientMessageOf<'client-error'>) => {
      if (typeof msg.name !== 'string' || typeof msg.stack !== 'string') return;
      deps.telemetry?.captureClientError({ name: msg.name, stack: msg.stack });
    },
    'client-log': (msg: ClientMessageOf<'client-log'>) => {
      console.warn(`[dashboard] ${sanitizeOneLine(msg.scope, CLIENT_LOG_SCOPE_MAX_CHARS)}: ${sanitizeOneLine(msg.text, CLIENT_LOG_TEXT_MAX_CHARS)}`);
    },
    'dashboard-telemetry': captureDashboardTelemetry,
    'request-telemetry-deletion': async (msg: ClientMessageOf<'request-telemetry-deletion'>, ws: ControlSocket) => {
      const ok = await deps.telemetry?.requestDataDeletion?.() ?? false;
      ws.send(JSON.stringify({ type: 'telemetry-deletion-result', requestId: msg.requestId || null, ok }));
    },
  } satisfies ControlHandlerTable;

  const invalidReplies = {
    'ping': (_msg, requestId, message) => ({ type: 'pong', requestId, error: message }),
    ...MACHINE_INVALID_REPLIES,
    'update-check': (_msg, requestId, message) => ({ type: 'update-action-result', requestId, ok: false, error: message }),
    'update-apply': (_msg, requestId, message) => ({ type: 'update-action-result', requestId, ok: false, error: message }),
  } satisfies InvalidReplyTable;

  return { handlers, invalidReplies, connectFrames: () => connectFramesOf(deps), afterConnect };
}

export { createServerHandlers };
