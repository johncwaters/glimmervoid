import { For, Show, createMemo, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { SettingsSetting } from '#shared/settings/registry.ts';
import { isExperimentalSection, isExperimentalSetting } from '#shared/settings/registry.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { Tag } from '../ui/Tag.tsx';
import { SettingsControl } from './SettingsControl.tsx';
import { SettingsControlFoot } from './SettingsControlFoot.tsx';
import { SettingsRowHeading } from './SettingsRowHeading.tsx';
import { buildStatusSlot } from './SettingsStatusSlot.tsx';
import { fieldErrorById, onSettingsStateChanged, saveStatusById, sectionOfSetting, settingsPayload, storedValue } from './settings-panel-state.ts';
import { rowDisplayOf, rowRefreshOf } from './settings-view-core.ts';
import { isLeadReadoutSetting } from './settings-status-core.ts';
import { ErrorLine } from '../ui/ActionStatusLine.tsx';
import { Message } from '../ui/Message.tsx';

type SettingsRowProps = { setting: SettingsSetting };

function SettingsRow(props: SettingsRowProps): JSX.Element {
  const version = createSyncedSignal(0);
  const rebuild = createSyncedSignal(0);
  const resetGeneration = createSyncedSignal(0);
  onSettled(() => onSettingsStateChanged((change) => {
    const refresh = rowRefreshOf(change, props.setting);
    if (refresh.isVersionBumped) version.update((count) => count + 1);
    if (refresh.isRebuildBumped) rebuild.update((count) => count + 1);
    if (refresh.isReset) resetGeneration.update((count) => count + 1);
  }));
  const section = sectionOfSetting(props.setting);
  const display = createMemo(() => {
    version.read();
    return rowDisplayOf(
      props.setting,
      section,
      storedValue(props.setting),
      settingsPayload,
      saveStatusById.get(props.setting.id),
      fieldErrorById.get(props.setting.id),
      isExperimentalSetting(props.setting),
      isExperimentalSection(section),
    );
  });
  const statusSlot = createMemo(() => {
    rebuild.read();
    return buildStatusSlot(props.setting);
  });
  return (
    <>
      <Show when={!isLeadReadoutSetting(props.setting.id)}>
        <div class="settings-view-setting-text">
          <SettingsRowHeading setting={props.setting} section={section} showExperimentalTag={display().showExperimentalTag} />
          <p class="settings-view-setting-description">{props.setting.description}</p>
          <Show when={display().chips.length > 0}>
            <div class="settings-view-chips">
              <For each={display().chips}>{(chip) => <Tag text={chip.text} tone={chip.kind === 'scope' ? 'neutral' : 'muted'} />}</For>
            </div>
          </Show>
        </div>
      </Show>
      <div class="settings-view-setting-control">
        <SettingsControl setting={props.setting} version={version.read} rebuild={rebuild.read} resetGeneration={resetGeneration.read} />
        <Show when={!display().isReadout}>
          <SettingsControlFoot setting={props.setting} isIdle={display().isFootIdle} canReset={display().canReset} saveStatusText={display().saveStatusText} saveStatusTone={display().saveStatusTone} />
        </Show>
        <Show when={display().fieldError}>{(fieldError) => <ErrorLine text={fieldError()} />}</Show>
      </div>
      <Show when={display().showDangerWarning}><Message tone="warning" text={props.setting.warning} /></Show>
      {statusSlot()}
    </>
  );
}

export function SettingsRowArticle(props: SettingsRowProps): JSX.Element {
  return (
    <article
      class="settings-view-setting"
      id={isLeadReadoutSetting(props.setting.id) ? props.setting.id : undefined}
      data-setting-id={props.setting.id}
      data-readout={props.setting.control === 'readonly' ? 'true' : undefined}
    >
      <SettingsRow setting={props.setting} />
    </article>
  );
}
