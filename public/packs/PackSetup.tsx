import { For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { PackSettings } from './PackSettings.tsx';
import { Button } from '../ui/Button.tsx';
import { ErrorLine } from '../ui/ActionStatusLine.tsx';
import { Message } from '../ui/Message.tsx';
import { Pressable } from '../ui/Pressable.tsx';
import { SectionHeading } from '../ui/SectionHeading.tsx';
import { ThemeMiniature } from './ThemeMiniature.tsx';
import type { PackSetupView } from './pack-page-core.ts';
import type { SettingsRequest } from './pack-settings-view.ts';

interface PackSetupProps {
  setup: PackSetupView;
  shownThemeId: string | null;
  isBusy: boolean;
  requestSettings: SettingsRequest;
  onTheme: (themeId: string) => void;
  onLaunch: (launcherId: string) => void;
}

export function PackSetup(props: PackSetupProps): JSX.Element {
  return (
    <>
      <Show when={props.setup.themes.length > 0}>
        <section class="pack-page-section" aria-label="Themes">
          <SectionHeading title="Themes" level={2} tone="strong" hint="Also in Settings." />
          <div class="pack-theme-choices">
            <For each={props.setup.themes} keyed={(theme) => theme.themeId}>
              {(theme) => (
                <Pressable class="pack-theme-choice" data-action="pack-theme" aria-pressed={props.shownThemeId === theme().themeId ? 'true' : 'false'} onClick={() => props.onTheme(theme().themeId)}>
                  <ThemeMiniature swatch={theme().swatch} />
                  <span class="pack-theme-label">{theme().label}</span>
                </Pressable>
              )}
            </For>
          </div>
        </section>
      </Show>
      <Show when={props.setup.settingsKey} keyed>
        {(_settingsKey) => <Show when={props.setup.settingsRow}>{(row) => <PackSettings row={row()} requestSettings={props.requestSettings} />}</Show>}
      </Show>
      <Show when={props.setup.launchers.length > 0}>
        <section class="pack-page-section" aria-label="Start a session">
          <SectionHeading title="Start a session" level={2} tone="strong" />
          <ul class="pack-page-rows">
            <For each={props.setup.launchers} keyed={(launcher) => launcher.launcherId}>
              {(launcher) => (
                <li class="pack-page-row pack-page-row-action">
                  <div class="pack-page-row-text">
                    <p class="pack-page-row-title">{launcher().label}</p>
                    <p class="pack-page-row-detail">{launcher().detail}</p>
                    <Show when={launcher().lastRun}>
                      {(lastRun) => (
                        <Show when={lastRun().isOk} fallback={<ErrorLine text={lastRun().text} />}>
                          <p class="pack-page-row-detail">{lastRun().text}</p>
                        </Show>
                      )}
                    </Show>
                  </div>
                  <div class="pack-page-row-control">
                    <Button variant="secondary" label="Start" ariaLabel={`Start ${launcher().label}`} action="pack-launch" disabled={props.isBusy || launcher().disabledReason !== null} onClick={() => props.onLaunch(launcher().launcherId)} />
                  </div>
                  <Show when={launcher().disabledReason}>{(reason) => <Message tone="warning" text={reason()} />}</Show>
                </li>
              )}
            </For>
          </ul>
        </section>
      </Show>
    </>
  );
}
