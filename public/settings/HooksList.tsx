import { For, Match, Show, Switch, createMemo, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { projectsOf } from '../dom-helpers.ts';
import { FILTER_EMPTY_TEXT, FILTER_PLACEHOLDER, HOOKS_EMPTY_TEXT, NEW_HOOK_TITLE, YOUR_HOOKS_TITLE, eventsOf, filterHooks, groupHooksByEvent, hooksOf, showsFilter, sortHooks } from '../hooks-view-core.ts';
import type { HookProject, HooksReport } from '../hooks-view-core.ts';
import { PLUS_ICON_PATH, createLineIcon } from '../svg-dom.ts';
import { Button } from '../ui/Button.tsx';
import { EmptyState } from '../ui/EmptyState.tsx';
import { SectionHeading } from '../ui/SectionHeading.tsx';
import { TextInput } from '../ui/TextInput.tsx';
import { HookRow } from './HookRow.tsx';
import { HooksTemplates } from './HooksTemplates.tsx';
import { hookEditor, openEditor } from './hook-editor-state.ts';
import { hooksFilter, placeNewHookButton } from './hooks-list-state.ts';

export function HooksList(props: { report: HooksReport | null }): JSX.Element {
  let newHookButton: HTMLButtonElement | null = null;
  const hooks = createMemo(() => hooksOf(props.report));
  const groups = createMemo(() => groupHooksByEvent(filterHooks(sortHooks(hooks(), eventsOf(props.report)), hooksFilter.read())));
  onSettled(() => {
    placeNewHookButton(newHookButton);
    return () => placeNewHookButton(null);
  });
  return (
    <section class="hooks-section">
      <SectionHeading
        level={2}
        title={YOUR_HOOKS_TITLE}
        actions={<Button ref={(element) => { newHookButton = element; }} variant="primary" size="small" label={NEW_HOOK_TITLE} icon={createLineIcon(PLUS_ICON_PATH)} action="new-hook" disabled={hookEditor.read() !== null} onClick={() => openEditor(null)} />}
      />
      <Show when={showsFilter(hooks())}>
        <TextInput class="hooks-filter" type="search" size="small" value={hooksFilter.read()} placeholder={FILTER_PLACEHOLDER} label={FILTER_PLACEHOLDER} onInput={(value) => hooksFilter.update(value)} />
      </Show>
      <div class="hooks-list-yours">
        <Switch
          fallback={
            <For each={groups()} keyed={(group) => group.event}>
              {(group) => (
                <div class="hooks-group">
                  <h3 class="hooks-group-title">{group().event}</h3>
                  <div class="hooks-list">
                    <For each={group().hooks} keyed={(hook) => hook.id}>
                      {(hook) => <HookRow hook={hook()} projects={projectsOf<HookProject>(props.report)} />}
                    </For>
                  </div>
                </div>
              )}
            </For>
          }
        >
          <Match when={hooks().length === 0}>
            <EmptyState variant="boxed" text={HOOKS_EMPTY_TEXT} actions={<HooksTemplates events={eventsOf(props.report)} />} />
          </Match>
          <Match when={groups().length === 0}><EmptyState text={FILTER_EMPTY_TEXT} /></Match>
        </Switch>
      </div>
    </section>
  );
}
