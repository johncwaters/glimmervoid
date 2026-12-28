import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { GlimmervoidConfig } from '../server/config-store.ts';
import { createSessionEventWiring } from '../server/session/session-event-wiring.ts';
import { createDirectorWiring } from '../server/director/director-wiring.ts';
import {
  INITIAL_DIRECTOR_STATE,
  applyProposalDecision,
  computeLessonDelta,
  decideDirectorEligibility,
  decideDirectorTurnAction,
  deriveSupervisorState,
  evaluateUsageGuard,
  pruneSessionLessonMemory,
  readDirectorConfig,
} from '../server/director/core/director-core.ts';
import {
  parseDirectorEvalResult,
  parseLessonScanResult,
} from '../server/director/core/director-prompts-core.ts';
import {
  directorSummaryOf,
  lessonScopeLabelOf,
  lessonSourceLabelOf,
  pendingProposalForSession,
  pendingProposalsOf,
  scanButtonLabelOf,
} from '../public/director/director-view-core.ts';
import { STATES } from '../shared/states.ts';
import type { DirectorLesson, DirectorStateSnapshot } from '../shared/contracts/director.ts';
import { recordingSessionFactory } from './helpers/fake-session.ts';
import { connectControl, controlDeps, createControlServer } from './helpers/control-harness.ts';
import { waitFor } from './helpers/wait-for.ts';

interface ControlFrame {
  type: string;
  requestId?: string;
  ok?: boolean;
  error?: string;
  snapshot?: DirectorStateSnapshot;
}

test('director mode supervises stopped sessions over control WS with learning ramp, graduation, usage guard, WAITING refusal, and trace lesson scan', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-director-'));
  const statePath = path.join(tempDir, 'director-state.json');
  const factory = recordingSessionFactory();
  const session = factory.makeSession({ id: 'sess-1', name: 'glimmervoid', path: tempDir });
  const ephemeralSession = factory.makeSession({ id: 'lane-1', name: 'lane', path: tempDir, ephemeral: true });
  const deliveredPrompts: { text: string; when: string; submit: boolean }[] = [];
  let hasPendingPasteFlag = false;

  session.state = STATES.IDLE;
  session.hasPendingPaste = () => hasPendingPasteFlag;
  session.isDeliveryInFlight = () => false;
  session.deliver = (text, options) => {
    deliveredPrompts.push({ text, when: options.when, submit: options.submit });
    return { ok: true, kind: 'pasted' };
  };

  const config: GlimmervoidConfig = {
    projects: [{ id: 'sess-1', name: 'glimmervoid', path: tempDir }],
    sessionOrder: ['sess-1'],
    director: {
      enabled: true,
      mode: 'learning',
      scope: 'all',
      selectedProjects: [],
      learningGoal: 1,
      usageThresholdPercent: 85,
      maxNudgesPerSession: 2,
      cooldownSeconds: 60,
    },
  };

  let now = 1_000_000;
  let idCounter = 0;
  let planLimitPercent = 30;
  let laneRuns = 0;
  let nextLaneResult: Record<string, unknown> = {
    action: 'nudge',
    prompt: 'Run npm run typecheck now.',
    reason: 'Edits finished without typecheck.',
    confidence: 'high',
  };

  const sessions = new Map([[session.id, session]]);
  const agentSessions = new Map([[ephemeralSession.id, ephemeralSession]]);
  const broadcasts: Record<string, unknown>[] = [];

  const director = createDirectorWiring({
    statePath,
    getConfig: () => config,
    updateDirectorMode: (mode) => {
      config.director = { ...(typeof config.director === 'object' && config.director !== null ? config.director : {}), mode };
    },
    listSessions: () => [...sessions.values(), ...agentSessions.values()],
    findSession: (sessionId) => sessions.get(sessionId) ?? agentSessions.get(sessionId) ?? null,
    readPlanLimits: () => [
      { vendor: 'claude', accountId: null, fiveHour: { pct: planLimitPercent, resetsAtMs: now + 300_000 }, sevenDay: { pct: 20, resetsAtMs: now + 600_000 } },
    ],
    readTracePage: async () => ({
      records: [
        { ts: now - 5000, uuid: 'u1', parentUuid: null, vendorSessionId: 'vs-1', kind: 'prompt', text: 'Implement director mode' },
        { ts: now - 1000, uuid: 'a1', parentUuid: 'u1', vendorSessionId: 'vs-1', kind: 'assistant', text: 'I finished editing the core file.' },
      ],
      start: 0,
      next: 2,
      reset: false,
      path: path.join(tempDir, 'sess-1.jsonl'),
    }),
    spawnLane: async ({ cwd }) => {
      const untrusted = JSON.parse(await fs.readFile(path.join(cwd, 'untrusted.json'), 'utf8')) as { trust: string; items: unknown[] };
      assert.equal(untrusted.trust, 'untrusted');
      assert.ok(untrusted.items.length > 0);
      laneRuns += 1;
      await fs.writeFile(path.join(cwd, 'director-result.json'), JSON.stringify(nextLaneResult), 'utf8');
    },
    broadcastControl: (message) => broadcasts.push(message),
    nowMs: () => now,
    makeId: () => `id-${++idCounter}`,
  });

  await director.load();
  const wireSession = createSessionEventWiring({
    configStore: { save: (mutate) => { mutate(config); return config; } },
    config,
    recordLane: () => {},
    usage: { refreshSessions: () => {}, nudgeSession: () => {} },
    broadcastControl: (message) => broadcasts.push(message),
    phoneAlerts: { recheck: () => {} },
    notificationManager: { acknowledge: () => {}, trigger: () => {}, noteOperatorActivity: () => {} },
    attachSessionPrLink: () => {},
    closeSessionDataClients: () => {},
    director,
    logger: { error: () => {}, log: () => {}, warn: () => {} },
  });
  wireSession(session);
  wireSession(ephemeralSession);

  const connection = connectControl<ControlFrame>(createControlServer(controlDeps(config, { sessions, agentSessions, director })));
  const replyFor = (requestId: string) => connection.sent.find((frame) => frame.type === 'director-action-result' && frame.requestId === requestId);

  try {
    const initialFrame = connection.sent.find((frame) => frame.type === 'director-state');
    assert.equal(initialFrame?.snapshot?.mode, 'learning');

    ephemeralSession.emit('state-change', { from: STATES.RUNNING, to: STATES.IDLE, event: 'turn_end', detail: null });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(laneRuns, 0);

    session.emit('state-change', { from: STATES.RUNNING, to: STATES.IDLE, event: 'turn_end', detail: null });
    await waitFor(() => director.getSnapshot().proposals.length === 1, 'learning proposal created', 5000);
    assert.equal(deliveredPrompts.length, 0);
    const pendingProposal = director.getSnapshot().proposals[0];
    assert.equal(pendingProposal?.status, 'pending');

    session.state = STATES.WAITING;
    connection.send({ type: 'director-decide-proposal', proposalId: pendingProposal.id, decision: 'approve', requestId: 'req-wait' });
    await waitFor(() => replyFor('req-wait') !== undefined, 'waiting refusal reply', 5000);
    assert.equal(replyFor('req-wait')?.ok, false);
    assert.equal(deliveredPrompts.length, 0);

    session.state = STATES.IDLE;
    hasPendingPasteFlag = true;
    connection.send({ type: 'director-decide-proposal', proposalId: pendingProposal.id, decision: 'approve', requestId: 'req-paste' });
    await waitFor(() => replyFor('req-paste') !== undefined, 'pending paste refusal reply', 5000);
    assert.equal(replyFor('req-paste')?.ok, false);
    hasPendingPasteFlag = false;

    connection.send({
      type: 'director-decide-proposal',
      proposalId: pendingProposal.id,
      decision: 'approve',
      lessonNote: 'Run typecheck after core edits',
      requestId: 'req-approve',
    });
    await waitFor(() => replyFor('req-approve') !== undefined, 'approve reply', 5000);
    assert.equal(replyFor('req-approve')?.ok, true);
    assert.equal(deliveredPrompts.length, 1);
    assert.equal(deliveredPrompts[0]?.text, 'Run npm run typecheck now.');
    assert.equal(director.getSnapshot().mode, 'autonomous');
    assert.equal(director.getSnapshot().lessons.length, 1);

    now += 120_000;
    planLimitPercent = 92;
    session.emit('state-change', { from: STATES.RUNNING, to: STATES.COMPLETE, event: 'turn_end', detail: null });
    await waitFor(() => director.getSnapshot().usageGuardPaused === true, 'usage guard pauses director', 5000);
    assert.equal(deliveredPrompts.length, 1);

    planLimitPercent = 40;
    nextLaneResult = {
      action: 'nudge',
      prompt: 'Run covering tests next.',
      reason: 'Typecheck passed.',
      confidence: 'high',
    };
    session.emit('state-change', { from: STATES.RUNNING, to: STATES.COMPLETE, event: 'turn_end', detail: null });
    await waitFor(() => deliveredPrompts.length === 2, 'autonomous follow-up delivered', 5000);
    assert.equal(deliveredPrompts[1]?.text, 'Run covering tests next.');
    assert.equal(director.getSnapshot().sessionNudgeCounts['sess-1'], 2);

    now += 120_000;
    const runsAtCap = laneRuns;
    session.emit('state-change', { from: STATES.RUNNING, to: STATES.IDLE, event: 'turn_end', detail: null });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(laneRuns, runsAtCap);

    session.emit('operator-input');
    assert.equal(director.getSnapshot().sessionNudgeCounts['sess-1'], undefined);

    nextLaneResult = {
      lessons: [{ scope: 'general', projectPath: null, text: 'Keep pure cores free of IO imports.' }],
    };
    connection.send({ type: 'director-scan-lessons', requestId: 'req-scan' });
    await waitFor(() => replyFor('req-scan') !== undefined, 'scan reply', 5000);
    assert.equal(replyFor('req-scan')?.ok, true);
    assert.equal(director.getSnapshot().lessons.length, 2);

    connection.send({ type: 'director-lesson', action: 'upsert', scope: 'general', text: 'Manual rule', enabled: true, requestId: 'req-add' });
    await waitFor(() => replyFor('req-add') !== undefined, 'add lesson reply', 5000);
    assert.equal(replyFor('req-add')?.ok, true);
    const addedLesson = director.getSnapshot().lessons[0];
    assert.equal(addedLesson?.text, 'Manual rule');

    connection.send({ type: 'director-lesson', action: 'delete', id: addedLesson.id, requestId: 'req-del' });
    await waitFor(() => replyFor('req-del') !== undefined, 'delete lesson reply', 5000);
    assert.equal(replyFor('req-del')?.ok, true);

    connection.send({ type: 'director-reset-session', sessionId: 'sess-1', requestId: 'req-reset' });
    await waitFor(() => replyFor('req-reset') !== undefined, 'reset session reply', 5000);
    assert.equal(replyFor('req-reset')?.ok, true);

    await director.stop();
    const persistedJson = JSON.parse(await fs.readFile(statePath, 'utf8')) as { approvalsCount: number; lessons: DirectorLesson[] };
    assert.equal(persistedJson.approvalsCount, 1);
    assert.equal(persistedJson.lessons.length, 2);

    const deltaFirst = computeLessonDelta(persistedJson.lessons, tempDir, null);
    assert.equal(deltaFirst.changed, true);
    const deltaSecond = computeLessonDelta(persistedJson.lessons, tempDir, deltaFirst.memory);
    assert.equal(deltaSecond.changed, false);
    assert.equal(deltaSecond.deltaPromptSection, '');
    assert.deepEqual(Object.keys(pruneSessionLessonMemory({ 'sess-1': deltaFirst.memory, dead: deltaFirst.memory }, new Set(['sess-1']))), ['sess-1']);

    assert.equal(deriveSupervisorState(readDirectorConfig(undefined), false), 'disabled');
    assert.equal(parseDirectorEvalResult({ broken: true }).action, 'defer');
    assert.equal(parseLessonScanResult({ lessons: [{ scope: 'general', text: 'Keep pure cores free of IO imports.' }] }, persistedJson.lessons, now, () => 'dup').length, 0);
    assert.equal(
      decideDirectorEligibility({
        config: readDirectorConfig(config.director),
        session: {
          id: 'director:eval:1',
          name: 'self',
          path: tempDir,
          agentId: 'claude-code',
          ephemeral: false,
          state: STATES.IDLE,
          hasPendingPaste: false,
          isDeliveryInFlight: false,
          hasOperatorDraft: false,
          hasPendingProposal: false,
          nudgesSent: 0,
          lastNudgeAtMs: null,
        },
        pinnedSessionIds: new Set(['sess-1']),
        selectedProjectSet: new Set([tempDir]),
        usageGuard: evaluateUsageGuard({
          agentId: 'claude-code',
          accountId: null,
          usageThresholdPercent: 85,
          sessionUsageLimitResetsAtMs: null,
          isWaitingOnRateLimit: false,
          planLimits: [],
          limitedSessions: [],
          nowMs: now,
        }),
        nowMs: now,
      }).eligible,
      false,
    );
    assert.equal(
      decideDirectorTurnAction({
        mode: 'autonomous',
        evalResult: { action: 'nudge', prompt: 'Maybe refactor', reason: 'Unclear', confidence: 'medium' },
        usageGuard: { paused: false, reason: null, highestUsedPercent: 20 },
      }).kind,
      'propose',
    );
    assert.equal(
      applyProposalDecision(INITIAL_DIRECTOR_STATE, {
        proposalId: 'missing',
        decision: 'skip',
        learningGoal: 5,
        currentMode: 'learning',
        nowMs: now,
        makeLessonId: () => 'none',
      }).ok,
      false,
    );

    const snapshot = director.getSnapshot();
    assert.equal(directorSummaryOf(snapshot).badgeText, 'Autonomous');
    assert.equal(pendingProposalsOf(snapshot).length, 0);
    assert.equal(pendingProposalForSession(snapshot, 'sess-1'), null);
    assert.equal(lessonScopeLabelOf(persistedJson.lessons[0]), 'General');
    assert.equal(lessonSourceLabelOf('scan'), 'Scanned');
    assert.equal(scanButtonLabelOf(false), 'Scan recent traces');
    assert.ok(broadcasts.length > 0);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});
