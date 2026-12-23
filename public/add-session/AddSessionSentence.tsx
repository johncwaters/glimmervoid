import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { AgentMark } from '../session-card/AgentMark.tsx';
import type { addSessionDisplayOf, AddSessionSlot } from './add-session-picker-core.ts';
import type { MachineSlotView } from './machine-slot-core.ts';
import { SentenceWord } from './SentenceWord.tsx';

interface AddSessionSentenceProps {
  display: ReturnType<typeof addSessionDisplayOf>;
  machine: MachineSlotView;
  onOpenMachines: () => void;
  onOpenSlot: (slot: AddSessionSlot) => void;
  wordRef: (element: HTMLButtonElement) => void;
}

export function AddSessionSentence(props: AddSessionSentenceProps): JSX.Element {
  return (
    <p class="add-session-sentence">
      <Show when={props.machine.wordText} fallback={'Start '}>
        {(machineName) => (
          <>
            {'On '}
            <SentenceWord slot="machine" isPlaceholder="false" isDisabled={props.display.isPickingLocked} isExpanded={props.machine.panel?.kind === 'list' ? 'true' : 'false'} onPress={props.onOpenMachines} wordRef={props.wordRef}>
              {machineName()}
            </SentenceWord>
            {', start '}
          </>
        )}
      </Show>
      <SentenceWord slot="agent" isPlaceholder={props.display.agentWordPlaceholder} isDisabled={props.display.agentWordDisabled} isExpanded={props.display.expandedBySlot.agent} onPress={() => props.onOpenSlot('agent')} wordRef={props.wordRef}>
        <AgentMark agentId={props.display.agentMarkId} label={props.display.agentMarkLabel} showShell />
        <span>{props.display.agentWordText}</span>
      </SentenceWord>
      <Show when={props.display.accountWordShown}>
        {' as '}
        <SentenceWord slot="account" isPlaceholder={props.display.accountWordPlaceholder} isDisabled={props.display.accountWordDisabled} isExpanded={props.display.expandedBySlot.account} onPress={() => props.onOpenSlot('account')} wordRef={props.wordRef}>
          {props.display.accountWordText}
        </SentenceWord>
      </Show>
      {' on '}
      <SentenceWord slot="model" isPlaceholder={props.display.modelWordPlaceholder} isDisabled={props.display.modelWordDisabled} isExpanded={props.display.expandedBySlot.model} onPress={() => props.onOpenSlot('model')} wordRef={props.wordRef}>
        {props.display.modelWordText}
      </SentenceWord>
      {' in '}
      <SentenceWord slot="project" class="add-session-word add-session-repo-word" isPlaceholder={props.display.repoWordPlaceholder} isDisabled={props.display.repoWordDisabled} isExpanded={props.display.expandedBySlot.project} onPress={() => props.onOpenSlot('project')} wordRef={props.wordRef}>
        {props.display.repoWordText}
      </SentenceWord>
    </p>
  );
}
