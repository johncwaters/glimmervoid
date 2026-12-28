import type { JSX } from '@solidjs/web';
import './director.css';
import type { DirectorProposal, DirectorProposalDecision } from '#shared/contracts/director.ts';
import { DIRECTOR_LESSON_MAX_CHARS, DIRECTOR_PROMPT_MAX_CHARS } from '#shared/contracts/director.ts';
import { findSessionUi, sessionUIs } from '../session-card/card-registry.ts';
import directorDecideProposalAction from '../state/actions/director-decide-proposal.ts';
import { directorSnapshot, onDirectorChanged } from '../state/collections/director.ts';
import { Button } from '../ui/Button.tsx';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { Tag } from '../ui/Tag.tsx';
import { pendingProposalForSession } from './director-view-core.ts';

interface ProposalPanelHandle {
  proposal: ReturnType<typeof createSyncedSignal<DirectorProposal>>;
  isSubmitting: ReturnType<typeof createSyncedSignal<boolean>>;
}

const handlesByPanel = new WeakMap<HTMLElement, ProposalPanelHandle>();

function DirectorProposalPanel(props: { handle: ProposalPanelHandle }): JSX.Element {
  let promptInput: HTMLTextAreaElement | undefined;
  let noteInput: HTMLInputElement | undefined;
  const current = () => props.handle.proposal.read();

  const decide = async (decision: DirectorProposalDecision): Promise<void> => {
    props.handle.isSubmitting.update(true);
    const editedPrompt = (promptInput?.value ?? '').trim();
    const lessonNote = (noteInput?.value ?? '').trim();
    const outcome = await directorDecideProposalAction({
      proposalId: current().id,
      decision,
      ...(editedPrompt.length > 0 && editedPrompt !== current().proposedPrompt ? { editedPrompt } : {}),
      ...(lessonNote.length > 0 ? { lessonNote } : {}),
    });
    if (!outcome.ok) props.handle.isSubmitting.update(false);
  };

  return (
    <>
      <div class="director-proposal-meta">
        <strong class="director-panel-title">Director proposed next step</strong>
        <Tag text={current().confidence === 'high' ? 'High confidence' : 'Medium confidence'} tone="warning" />
      </div>
      <p class="director-proposal-reason">{current().reason}</p>
      <textarea
        ref={(element) => { promptInput = element; element.value = current().proposedPrompt; }}
        class="director-proposal-prompt"
        maxlength={DIRECTOR_PROMPT_MAX_CHARS}
        rows={2}
        aria-label="Proposed follow-up prompt"
      />
      <input
        ref={(element) => { noteInput = element; }}
        class="director-proposal-note"
        type="text"
        placeholder="Optional working rule to remember (saved on approve or reject)"
        maxlength={DIRECTOR_LESSON_MAX_CHARS}
        aria-label="Optional Director working rule"
      />
      <div class="director-proposal-actions">
        <Button variant="primary" size="small" label="Approve & Send" disabled={props.handle.isSubmitting.read()} onClick={() => { decide('approve').catch((error: unknown) => console.warn('[director] approve failed', error)); }} />
        <Button variant="secondary" size="small" label="Skip" disabled={props.handle.isSubmitting.read()} onClick={() => { decide('skip').catch((error: unknown) => console.warn('[director] skip failed', error)); }} />
        <Button variant="quiet" size="small" label="Reject" disabled={props.handle.isSubmitting.read()} onClick={() => { decide('reject').catch((error: unknown) => console.warn('[director] reject failed', error)); }} />
      </div>
    </>
  );
}

function mountProposalPanel(proposal: DirectorProposal): HTMLElement {
  const panel = document.createElement('section');
  panel.className = 'director-proposal-panel';
  panel.setAttribute('aria-label', 'Director proposal');
  panel.dataset.proposalId = proposal.id;
  const handle: ProposalPanelHandle = {
    proposal: createSyncedSignal(proposal),
    isSubmitting: createSyncedSignal(false),
  };
  handlesByPanel.set(panel, handle);
  mountIsland(panel, () => <DirectorProposalPanel handle={handle} />);
  return panel;
}

export function setSessionDirectorProposal(sessionId: string, proposal: DirectorProposal | null): void {
  const ui = findSessionUi(sessionId);
  if (!ui) return;
  const existingPanel = ui.card.querySelector<HTMLElement>(':scope > .director-proposal-panel');
  if (proposal === null) {
    existingPanel?.remove();
    return;
  }
  const existingHandle = existingPanel && existingPanel.dataset.proposalId === proposal.id
    ? handlesByPanel.get(existingPanel)
    : undefined;
  if (existingHandle) {
    existingHandle.proposal.update(proposal);
    return;
  }
  existingPanel?.remove();
  ui.termWrap.before(mountProposalPanel(proposal));
}

export function syncDirectorProposals(): void {
  const snapshot = directorSnapshot();
  for (const sessionId of sessionUIs.keys()) {
    setSessionDirectorProposal(sessionId, pendingProposalForSession(snapshot, sessionId));
  }
}

onDirectorChanged(syncDirectorProposals);
