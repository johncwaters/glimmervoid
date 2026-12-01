import { For } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { AGENT_NOTES_HINT, AGENT_NOTES_TITLE, agentNoteMeta, agentNotesOf } from '../hooks-view-core.ts';
import type { HooksReport } from '../hooks-view-core.ts';
import { HooksSectionDisclosure } from './HooksSectionDisclosure.tsx';

export function HooksNotes(props: { report: HooksReport | null }): JSX.Element {
  return (
    <HooksSectionDisclosure title={`${AGENT_NOTES_TITLE} (${agentNotesOf(props.report).length})`} hint={AGENT_NOTES_HINT}>
      <div class="hooks-list">
        <For each={agentNotesOf(props.report)} keyed={false}>
          {(note) => (
            <article class="hooks-row hooks-row-builtin">
              <div class="hooks-row-main">
                <span class="hooks-row-event">{note().name}</span>
                <p class="hooks-row-meta">{agentNoteMeta(note())}</p>
                <code class="hooks-note-text">{note().text}</code>
              </div>
            </article>
          )}
        </For>
      </div>
    </HooksSectionDisclosure>
  );
}
