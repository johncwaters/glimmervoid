import { configIssueMessage } from '../../../shared/contracts/index.ts';
import type { ClientMessageOf, OperatorActionOf } from '../../../shared/contracts/index.ts';
import { prKey } from '../../../shared/contracts/github-ids.ts';
import { MyPrKeepMergeableRequest, MyPrMergeRequest, MyPrMergeWhenReadyRequest } from '../../../shared/contracts/my-prs.ts';
import type { MyPrKeepMergeableResult, MyPrMergeResult, MyPrMergeWhenReadyResult } from '../../../shared/contracts/my-prs.ts';
import { PrActionRunRequest, PrFlowApproveRequest, PrFlowDisposeRequest, PrFlowItemRequest, PrFlowSaveRuleRequest } from '../../../shared/contracts/pr-flows.ts';
import type { PrFlowDisposeResult, PrFlowDisposition } from '../../../shared/contracts/pr-flows.ts';
import type { ControlSocket } from '../../backend/backend-websockets.ts';
import type { ControlHandlerDeps } from '../../control-handlers.ts';
import { toMyPrsWireStatus } from '../../github/core/my-prs-core.ts';
import type { ControlContext, MutatingControlMessage } from '../control-context.ts';
import { replyTo } from '../control-context.ts';
import type { ConnectFrames, ControlHandlerGroup, ControlHandlerTable, InvalidReplyTable, RawControlRequest } from '../core/control-dispatch-core.ts';

function prFlowOperatorAction(action: PrFlowDisposition): 'pr-flow-dismiss' | 'pr-flow-fix-local' | 'pr-flow-run' {
  if (action === 'dismiss' || action === 'fix-local') return `pr-flow-${action}`;
  return 'pr-flow-run';
}

function myPrMergeKey(msg: RawControlRequest): string {
  return typeof msg?.repo === 'string' && typeof msg.number === 'number' ? prKey(msg.repo, msg.number) : '';
}

interface GithubHandlerGroup extends ControlHandlerGroup {
  lateConnectFrames: ConnectFrames;
}

function createGithubHandlers(context: ControlContext, deps: ControlHandlerDeps): GithubHandlerGroup {
  const { captureOperatorAction } = context;
  const {
    getMyPrsStatus = null,
    githubStore = null,
    myPrs = null,
    prFlows = null,
    githubConnection = null,
    commitSigning = null,
    hostReady = null,
  } = deps;

  async function handleGithubPollingRefresh(msg: ClientMessageOf<'github-polling-refresh'>, ws: ControlSocket): Promise<void> {
    captureOperatorAction('reviews', 'refresh');
    if (!myPrs?.refresh) {
      context.replyApplied(ws, msg, 'github-polling-refresh-result', { ok: false, error: 'My pull requests polling is not running.' });
      return;
    }
    const refreshOutcome = await myPrs.refresh();
    context.replyApplied(ws, msg, 'github-polling-refresh-result', {
      ...refreshOutcome,
      ...(githubStore ? { freshness: githubStore.getFreshness() } : {}),
    });
  }

  async function handleMyPrMerge(msg: ClientMessageOf<'my-pr-merge'>, ws: ControlSocket): Promise<void> {
    const reply = (outcome: Omit<MyPrMergeResult, 'key'>) => replyTo(ws, msg, 'my-pr-merge-result', { key: myPrMergeKey(msg), ...outcome });
    const parsed = MyPrMergeRequest.safeParse(msg);
    if (!parsed.success) { reply({ ok: false, error: configIssueMessage(parsed.error) }); return; }
    captureOperatorAction('reviews', 'merge');
    if (!myPrs) { reply({ ok: false, error: 'My pull requests is not running' }); return; }
    reply(await myPrs.mergePr(parsed.data));
  }

  async function handleMyPrKeepMergeable(msg: ClientMessageOf<'my-pr-keep-mergeable'>, ws: ControlSocket): Promise<void> {
    const reply = (outcome: Omit<MyPrKeepMergeableResult, 'key'>) => context.replyApplied(ws, msg, 'my-pr-keep-mergeable-result', { key: myPrMergeKey(msg), ...outcome });
    const parsed = MyPrKeepMergeableRequest.safeParse(msg);
    if (!parsed.success) { reply({ ok: false, error: configIssueMessage(parsed.error) }); return; }
    captureOperatorAction('reviews', 'keep-mergeable');
    if (!myPrs?.setKeepMergeable) { reply({ ok: false, error: 'My pull requests is not running' }); return; }
    reply(await myPrs.setKeepMergeable(parsed.data));
  }

  async function handleMyPrMergeWhenReady(msg: ClientMessageOf<'my-pr-merge-when-ready'>, ws: ControlSocket): Promise<void> {
    const reply = (outcome: Omit<MyPrMergeWhenReadyResult, 'key'>) => context.replyApplied(ws, msg, 'my-pr-merge-when-ready-result', { key: myPrMergeKey(msg), ...outcome });
    const parsed = MyPrMergeWhenReadyRequest.safeParse(msg);
    if (!parsed.success) { reply({ ok: false, error: configIssueMessage(parsed.error) }); return; }
    captureOperatorAction('reviews', 'merge-when-ready');
    if (!myPrs?.setMergeWhenReady) { reply({ ok: false, error: 'My pull requests is not running' }); return; }
    reply(await myPrs.setMergeWhenReady(parsed.data));
  }

  async function answerPrFlowRequest<FlowRequest>(
    msg: MutatingControlMessage,
    ws: ControlSocket,
    parsed: { success: true; data: FlowRequest } | { success: false; error: Parameters<typeof configIssueMessage>[0] },
    operatorActionOf: (request: FlowRequest) => OperatorActionOf<'reviews'>,
    runFlow: (flows: NonNullable<typeof prFlows>, request: FlowRequest) => Promise<PrFlowDisposeResult>,
  ): Promise<void> {
    const reply = (outcome: PrFlowDisposeResult) => context.replyApplied(ws, msg, 'pr-flow-dispose-result', outcome);
    if (!parsed.success) { reply({ ok: false, error: configIssueMessage(parsed.error) }); return; }
    captureOperatorAction('reviews', operatorActionOf(parsed.data));
    if (!prFlows) { reply({ ok: false, error: 'My pull requests is not running' }); return; }
    reply(await runFlow(prFlows, parsed.data));
  }

  async function handlePrFlowSaveRule(msg: ClientMessageOf<'pr-flow-save-rule'>, ws: ControlSocket): Promise<void> {
    const reply = (outcome: PrFlowDisposeResult) => replyTo(ws, msg, 'pr-flow-save-rule-result', outcome);
    const parsed = PrFlowSaveRuleRequest.safeParse({ prKey: msg.prKey, itemKey: msg.itemKey, reason: msg.reason });
    if (!parsed.success) { reply({ ok: false, error: configIssueMessage(parsed.error) }); return; }
    captureOperatorAction('reviews', 'pr-flow-save-rule');
    if (!prFlows) { reply({ ok: false, error: 'My pull requests is not running' }); return; }
    reply(await prFlows.saveRule(parsed.data));
  }

  function connectFrames(): readonly unknown[] {
    const frames: unknown[] = [];
    if (githubStore) frames.push(githubStore.snapshotMessage());
    return frames;
  }

  function lateConnectFrames(): readonly unknown[] {
    const frames: unknown[] = [];
    const myPrsStatus = typeof getMyPrsStatus === 'function' ? getMyPrsStatus() : null;
    if (myPrsStatus) frames.push(toMyPrsWireStatus(myPrsStatus));
    if (prFlows) frames.push(prFlows.statusFrame());
    return frames;
  }

  const handlers = {
    'my-pr-merge': handleMyPrMerge,
    'my-pr-keep-mergeable': handleMyPrKeepMergeable,
    'my-pr-merge-when-ready': handleMyPrMergeWhenReady,
    'github-polling-refresh': handleGithubPollingRefresh,
    'pr-flow-dispose': (msg: ClientMessageOf<'pr-flow-dispose'>, ws: ControlSocket) => answerPrFlowRequest(msg, ws, PrFlowDisposeRequest.safeParse({ prKey: msg.prKey, itemKey: msg.itemKey, action: msg.action, reason: msg.reason }), (request) => prFlowOperatorAction(request.action), (flows, request) => flows.dispose(request)),
    'pr-flow-undo': (msg: ClientMessageOf<'pr-flow-undo'>, ws: ControlSocket) => answerPrFlowRequest(msg, ws, PrFlowItemRequest.safeParse({ prKey: msg.prKey, itemKey: msg.itemKey }), () => 'pr-flow-undo', (flows, request) => flows.undo(request)),
    'pr-flow-save-rule': handlePrFlowSaveRule,
    'pr-flow-approve': (msg: ClientMessageOf<'pr-flow-approve'>, ws: ControlSocket) => answerPrFlowRequest(msg, ws, PrFlowApproveRequest.safeParse({ fingerprint: msg.fingerprint }), () => 'pr-flow-approve', (flows, request) => flows.approve(request)),
    'github-connection': async (msg: ClientMessageOf<'github-connection'>, ws: ControlSocket) => {
      replyTo(ws, msg, 'github-connection-result', { connection: githubConnection === null ? null : await githubConnection(msg.action) });
    },
    'commit-signing': async (msg: ClientMessageOf<'commit-signing'>, ws: ControlSocket) => {
      replyTo(ws, msg, 'commit-signing-result', { status: commitSigning === null ? null : await commitSigning.act(msg.action) });
    },
    'host-ready': async (msg: ClientMessageOf<'host-ready'>, ws: ControlSocket) => {
      replyTo(ws, msg, 'host-ready-result', { hostReady: hostReady === null ? null : await hostReady.read().catch(() => null) });
    },
    'pr-action-run': (msg: ClientMessageOf<'pr-action-run'>, ws: ControlSocket) => answerPrFlowRequest(msg, ws, PrActionRunRequest.safeParse({ repo: msg.repo, number: msg.number, actionId: msg.actionId, head: msg.head }), () => 'pr-flow-run', (flows, request) => flows.runPrAction(request)),
  } satisfies ControlHandlerTable;

  const invalidReplies = {
    'github-polling-refresh': (_msg, requestId, message) => ({ type: 'github-polling-refresh-result', requestId, ok: false, error: message }),
    'my-pr-merge': (msg, requestId, message) => ({ type: 'my-pr-merge-result', requestId, key: myPrMergeKey(msg), ok: false, error: message }),
    'my-pr-keep-mergeable': (msg, requestId, message) => ({ type: 'my-pr-keep-mergeable-result', requestId, key: myPrMergeKey(msg), ok: false, error: message }),
    'my-pr-merge-when-ready': (msg, requestId, message) => ({ type: 'my-pr-merge-when-ready-result', requestId, key: myPrMergeKey(msg), ok: false, error: message }),
    'pr-flow-dispose': (_msg, requestId, message) => ({ type: 'pr-flow-dispose-result', requestId, ok: false, error: message }),
    'pr-flow-undo': (_msg, requestId, message) => ({ type: 'pr-flow-dispose-result', requestId, ok: false, error: message }),
    'pr-flow-save-rule': (_msg, requestId, message) => ({ type: 'pr-flow-save-rule-result', requestId, ok: false, error: message }),
    'pr-flow-approve': (_msg, requestId, message) => ({ type: 'pr-flow-dispose-result', requestId, ok: false, error: message }),
    'pr-action-run': (_msg, requestId, message) => ({ type: 'pr-flow-dispose-result', requestId, ok: false, error: message }),
    'github-connection': (_msg, requestId) => ({ type: 'github-connection-result', requestId, connection: null }),
    'commit-signing': (_msg, requestId) => ({ type: 'commit-signing-result', requestId, status: null }),
    'host-ready': (_msg, requestId) => ({ type: 'host-ready-result', requestId, hostReady: null }),
  } satisfies InvalidReplyTable;

  return { handlers, invalidReplies, connectFrames, lateConnectFrames };
}

export { createGithubHandlers };
