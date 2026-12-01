import { For } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { HOOK_TEMPLATES, TEMPLATES_LABEL, templateDraft } from '../hooks-view-core.ts';
import type { HookEvent } from '../hooks-view-core.ts';
import { Button } from '../ui/Button.tsx';
import { openEditor } from './hook-editor-state.ts';

export function HooksTemplates(props: { events: HookEvent[] }): JSX.Element {
  return (
    <div class="hooks-templates">
      <span class="hooks-templates-label">{TEMPLATES_LABEL}</span>
      <For each={HOOK_TEMPLATES}>
        {(template) => (
          <Button variant="secondary" size="small" shape="pill" textCase="inline" label={template.label} onClick={() => openEditor(null, templateDraft(template, props.events))} />
        )}
      </For>
    </div>
  );
}
