import { For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { ALL_PROJECTS_LABEL } from '../hooks-view-core.ts';
import type { HookProject } from '../hooks-view-core.ts';
import { Checkbox } from '../ui/Checkbox.tsx';
import { editDraft } from './hook-editor-state.ts';

export function HookEditorProjects(props: { projects: HookProject[]; chosenIds: string[] }): JSX.Element {
  let wrap: HTMLDivElement | undefined;
  const chooseAll = (isOn: boolean): void => {
    if (isOn) { editDraft({ projects: [] }); return; }
    const everyBox = wrap?.querySelector('input');
    if (everyBox) everyBox.checked = props.chosenIds.length === 0;
  };
  const choose = (id: string, isOn: boolean): void => {
    const listed = props.projects.map((project) => project.id);
    editDraft({ projects: listed.filter((listedId) => (listedId === id ? isOn : props.chosenIds.includes(listedId))) });
  };
  return (
    <div ref={(element) => { wrap = element; }} class="hooks-projects">
      <Show when={props.projects.length > 0} fallback={<span class="hooks-field-hint">{ALL_PROJECTS_LABEL}</span>}>
        <Checkbox label={ALL_PROJECTS_LABEL} checked={props.chosenIds.length === 0} onChange={chooseAll} />
        <For each={props.projects}>
          {(project) => (
            <Checkbox
              label={project.agent === 'claude-code' ? project.name : <><span>{project.name}</span><span class="hooks-choice-note">{`${project.agent}, hook never runs`}</span></>}
              value={project.id}
              checked={props.chosenIds.includes(project.id)}
              onChange={(isOn) => choose(project.id, isOn)}
            />
          )}
        </For>
      </Show>
    </div>
  );
}
