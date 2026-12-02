import { For, Show, createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { ActionStatusLine } from '../ui/ActionStatusLine.tsx';
import { Button } from '../ui/Button.tsx';
import { Radio } from '../ui/Checkbox.tsx';
import { Disclosure } from '../ui/Disclosure.tsx';
import { TextArea } from '../ui/TextInput.tsx';
import { FIRST_TASKS, agentChoiceViewOf, statusLineClassOf, taskScopeText, workplaceText } from './first-run-checklist-core.ts';
import type { RepoChoice } from './first-run-checklist-core.ts';
import type { FirstRunActions, FirstRunChecklistState } from './first-run-checklist-state.ts';

export function FirstRunStart(props: { state: FirstRunChecklistState; actions: FirstRunActions; chosenRepo: RepoChoice | null }): JSX.Element {
  const agentChoice = createMemo(() => agentChoiceViewOf(props.state.agentListing.read(), props.state.chosenAgentId.read()));
  let promptInput: HTMLTextAreaElement | undefined;
  const startOwnPrompt = () => {
    const prompt = props.state.ownPrompt.peek().trim();
    if (prompt !== '') {
      props.actions.startSession(prompt);
      return;
    }
    props.actions.noteMissingPrompt();
    promptInput?.focus();
  };
  return (
    <Show when={props.chosenRepo}>
      {(repo) => (
        <>
          <div class="first-run-step-actions">
            <span class="first-run-step-text">In {repo().name}</span>
            <Show when={props.state.repoChoices.read().length > 1}>
              <Button variant="quiet" label="Change" size="small" textCase="sentence" onClick={() => props.actions.chooseRepo(null)} />
            </Show>
          </div>
          <p class="first-run-step-hint">{workplaceText(repo())}</p>
          <Show when={agentChoice().isPicker} fallback={<p class="first-run-step-hint">{agentChoice().withText}</p>}>
            <div class="first-run-agent-choices" role="radiogroup" aria-label="Agent">
              <For each={agentChoice().options} keyed={(option) => option.id}>
                {(option) => <Radio name="first-run-agent" value={option().id} label={option().label} checked={option().id === agentChoice().pickedId} onSelect={() => props.state.chosenAgentId.update(option().id)} />}
              </For>
            </div>
          </Show>
          <div class="first-run-tasks">
            <For each={FIRST_TASKS}>
              {(task) => (
                <div class="first-run-task">
                  <Button variant="secondary" label={task.label} textCase="sentence" disabled={props.state.isStarting.read()} onClick={() => props.actions.startSession(task.prompt)} />
                  <p class="first-run-step-hint">{taskScopeText(task, repo())}</p>
                  <Disclosure summary="Show prompt" marker="chevron" body={() => <p class="first-run-task-prompt">{task.prompt}</p>} />
                </div>
              )}
            </For>
            <Disclosure summary="Write my own prompt" marker="chevron">
              <TextArea rows={3} label="Your prompt" placeholder="What should the agent do in this repo?" value={props.state.ownPrompt.read()} disabled={props.state.isStarting.read()} onInput={(prompt) => props.state.ownPrompt.update(prompt)} ref={(element) => { promptInput = element; }} />
              <div class="first-run-step-actions">
                <Button variant="primary" label="Start session" disabled={props.state.isStarting.read()} onClick={startOwnPrompt} />
              </div>
            </Disclosure>
          </div>
          <ActionStatusLine class={statusLineClassOf('first-run-start-status', props.state.startStatus.read().tone)} tone={props.state.startStatus.read().tone} text={props.state.startStatus.read().text} />
        </>
      )}
    </Show>
  );
}
