import { For, Show, createMemo, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { DirectorLesson, DirectorProposal, DirectorProposalDecision, DirectorStateSnapshot } from '#shared/contracts/director.ts';
import { DIRECTOR_LESSON_MAX_CHARS } from '#shared/contracts/director.ts';
import directorDecideProposalAction from '../state/actions/director-decide-proposal.ts';
import directorLessonAction from '../state/actions/director-lesson.ts';
import directorResetSessionAction from '../state/actions/director-reset-session.ts';
import directorScanLessonsAction from '../state/actions/director-scan-lessons.ts';
import { directorSnapshot, onDirectorChanged } from '../state/collections/director.ts';
import { Button } from '../ui/Button.tsx';
import { Message } from '../ui/Message.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { Tag } from '../ui/Tag.tsx';
import {
  directorSummaryOf,
  lessonScopeLabelOf,
  lessonSourceLabelOf,
  pendingProposalsOf,
  scanButtonLabelOf,
} from '../director/director-view-core.ts';

function DirectorProposalRow(props: { proposal: DirectorProposal }): JSX.Element {
  const decide = (decision: DirectorProposalDecision) => {
    directorDecideProposalAction({ proposalId: props.proposal.id, decision }).catch((error: unknown) => console.warn('[director] proposal decision failed', error));
  };
  return (
    <div class="director-proposal-item" data-proposal-id={props.proposal.id}>
      <div class="director-proposal-meta">
        <strong>{props.proposal.sessionName}</strong>
        <Tag text={props.proposal.confidence} tone="warning" />
      </div>
      <p class="director-proposal-reason">{props.proposal.reason}</p>
      <code class="director-proposal-prompt">{props.proposal.proposedPrompt}</code>
      <div class="director-proposal-actions">
        <Button variant="primary" size="small" label="Approve & Send" onClick={() => decide('approve')} />
        <Button variant="secondary" size="small" label="Skip" onClick={() => decide('skip')} />
        <Button variant="quiet" size="small" label="Reject" onClick={() => decide('reject')} />
      </div>
    </div>
  );
}

function DirectorLessonRow(props: { lesson: DirectorLesson }): JSX.Element {
  const toggleEnabled = () => {
    directorLessonAction({
      action: 'upsert',
      id: props.lesson.id,
      scope: props.lesson.scope,
      projectPath: props.lesson.projectPath,
      text: props.lesson.text,
      enabled: !props.lesson.enabled,
    }).catch((error: unknown) => console.warn('[director] toggle rule failed', error));
  };
  const removeLesson = () => {
    directorLessonAction({ action: 'delete', id: props.lesson.id }).catch((error: unknown) => console.warn('[director] delete rule failed', error));
  };
  return (
    <div class="director-lesson-row" data-lesson-id={props.lesson.id} data-enabled={String(props.lesson.enabled)}>
      <div class="director-lesson-main">
        <input
          type="checkbox"
          checked={props.lesson.enabled}
          aria-label={`Toggle rule ${props.lesson.text}`}
          onChange={toggleEnabled}
        />
        <Tag text={lessonScopeLabelOf(props.lesson)} tone="neutral" />
        <Tag text={lessonSourceLabelOf(props.lesson.source)} tone="neutral" />
        <span class="director-lesson-text">{props.lesson.text}</span>
      </div>
      <Button variant="quiet" size="small" label="Delete" onClick={removeLesson} />
    </div>
  );
}

function DirectorNudgeCaps(props: { entries: [string, number][] }): JSX.Element {
  return (
    <Show when={props.entries.length > 0}>
      <p class="director-section-title">Session nudge caps</p>
      <div class="director-lessons-list">
        <For each={props.entries}>
          {([sessionId, count]) => (
            <div class="director-lesson-row">
              <span class="director-lesson-text">{sessionId}: {count} nudges</span>
              <Button variant="quiet" size="small" label="Reset" onClick={() => { directorResetSessionAction({ sessionId }).catch((error: unknown) => console.warn('[director] reset failed', error)); }} />
            </div>
          )}
        </For>
      </div>
    </Show>
  );
}

export function DirectorPanel(): JSX.Element {
  let newRuleInput: HTMLInputElement | undefined;
  const stateSignal = createSyncedSignal<DirectorStateSnapshot | null>(directorSnapshot());
  onSettled(() => onDirectorChanged(() => stateSignal.update(directorSnapshot())));

  const summary = createMemo(() => directorSummaryOf(stateSignal.read()));
  const pendingProposals = createMemo(() => pendingProposalsOf(stateSignal.read()));
  const lessons = createMemo(() => stateSignal.read()?.lessons ?? []);
  const nudgedSessions = createMemo(() => Object.entries(stateSignal.read()?.sessionNudgeCounts ?? {}).filter(([, count]) => count > 0));
  const isScanning = createMemo(() => stateSignal.read()?.scanning === true);

  const addGeneralRule = () => {
    const text = (newRuleInput?.value ?? '').trim();
    if (text.length === 0) return;
    if (newRuleInput) newRuleInput.value = '';
    directorLessonAction({ action: 'upsert', scope: 'general', text, enabled: true }).catch((error: unknown) => console.warn('[director] add rule failed', error));
  };

  return (
    <section class="director-settings-panel" aria-label="Director supervisor controls">
      <div class="director-panel-header">
        <div class="director-panel-heading">
          <h3 class="director-panel-title">Director supervisor</h3>
          <Tag text={summary().badgeText} tone={summary().tone} />
        </div>
        <Button variant="secondary" size="small" label={scanButtonLabelOf(isScanning())} disabled={isScanning()} onClick={() => { directorScanLessonsAction({}).catch((error: unknown) => console.warn('[director] scan failed', error)); }} />
      </div>
      <p class="director-panel-sub">{summary().progressText}</p>
      <Show when={summary().usageNotice !== null}>
        <Message tone="warning" text={summary().usageNotice ?? ''} />
      </Show>
      <Show when={pendingProposals().length > 0}>
        <p class="director-section-title">Pending approvals ({pendingProposals().length})</p>
        <div class="director-proposals-list">
          <For each={pendingProposals()}>{(proposal) => <DirectorProposalRow proposal={proposal} />}</For>
        </div>
      </Show>
      <DirectorNudgeCaps entries={nudgedSessions()} />
      <p class="director-section-title">Working rules ({summary().enabledLessonsCount} / {summary().totalLessonsCount} enabled)</p>
      <div class="director-lesson-add">
        <input
          ref={(element) => { newRuleInput = element; }}
          class="director-lesson-input"
          type="text"
          placeholder="Add a general working rule for Director"
          maxlength={DIRECTOR_LESSON_MAX_CHARS}
          aria-label="New Director working rule"
        />
        <Button variant="secondary" size="small" label="Add rule" onClick={addGeneralRule} />
      </div>
      <Show when={lessons().length > 0} fallback={<p class="director-panel-sub">No working rules yet. Scan recent traces or add one above.</p>}>
        <div class="director-lessons-list">
          <For each={lessons()}>{(lesson) => <DirectorLessonRow lesson={lesson} />}</For>
        </div>
      </Show>
    </section>
  );
}
