import { For, Show, createMemo, createSignal, createUniqueId, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { PackRow, PackSettingsView } from '#shared/contracts/control/pack-messages.ts';
import { ActionStatusLine } from '../ui/ActionStatusLine.tsx';
import { Button } from '../ui/Button.tsx';
import { SectionHeading } from '../ui/SectionHeading.tsx';
import { TextInput } from '../ui/TextInput.tsx';
import type { SettingsReply, SettingsRequest } from './pack-settings-view.ts';
import { enteredValues, isReadOnly, missingText, settingHint, settingPlaceholder } from './pack-settings-core.ts';
import type { SettingsStatus } from './pack-settings-core.ts';

interface PackSettingsProps {
  row: PackRow;
  requestSettings: SettingsRequest;
}

type SettingRow = PackRow['settings'][number];

function PackSettingRow(props: {
  idPrefix: string;
  setting: SettingRow;
  settingsView: PackSettingsView | null;
  isSaving: boolean;
  value: string;
  onInput: (value: string) => void;
}): JSX.Element {
  const inputId = createMemo(() => `${props.idPrefix}-${props.setting.key}`);
  const labelId = createMemo(() => `${inputId()}-label`);
  const hint = createMemo(() => settingHint(props.setting, props.settingsView));
  return (
    <div class="pack-page-row pack-page-row-split">
      <div class="pack-page-row-text">
        <label class="pack-page-row-title" id={labelId()} for={inputId()}>{props.setting.label}</label>
        <Show when={hint()}>{(hintText) => <p class="pack-page-row-detail">{hintText()}</p>}</Show>
      </div>
      <div class="pack-page-row-control">
        <TextInput
          id={inputId()}
          type={props.setting.kind === 'secret' ? 'password' : 'text'}
          labelledBy={labelId()}
          description={hint()}
          disabled={props.isSaving || props.settingsView === null || isReadOnly(props.setting, props.settingsView)}
          placeholder={settingPlaceholder(props.setting, props.settingsView)}
          value={props.value}
          onInput={(value) => props.onInput(value)}
        />
      </div>
    </div>
  );
}

export function PackSettings(props: PackSettingsProps): JSX.Element {
  const idPrefix = `pack-setting-${createUniqueId()}`;
  const [settingsView, setSettingsView] = createSignal<PackSettingsView | null>(null);
  const [isSaving, setIsSaving] = createSignal(false);
  const [status, setStatus] = createSignal<SettingsStatus>({ tone: 'busy', text: 'Loading settings.' });
  const [draftByKey, setDraftByKey] = createSignal<Readonly<Record<string, string>>>({});

  const showReply = (reply: SettingsReply): void => {
    if (!reply.ok) {
      setStatus({ tone: 'error', text: reply.error });
      return;
    }
    setSettingsView(reply.settings);
    setDraftByKey(reply.settings.valuesByKey);
    setStatus({ tone: null, text: missingText(reply.settings, props.row) });
  };

  const save = async (): Promise<void> => {
    const values = enteredValues(props.row.settings, settingsView(), draftByKey());
    setIsSaving(true);
    setStatus({ tone: 'busy', text: 'Saving settings' });
    const reply = await props.requestSettings('pack-settings-save', { pack: props.row.name, valuesByKey: values });
    setIsSaving(false);
    showReply(reply);
  };

  onSettled(() => {
    void props.requestSettings('pack-settings-get', { pack: props.row.name }).then(showReply);
  });

  return (
    <section class="pack-page-section pack-settings" aria-label={`Settings of ${props.row.name}`}>
      <SectionHeading title="Settings" level={2} tone="strong" />
      <div class="pack-page-rows">
        <For each={props.row.settings} keyed={(setting) => setting.key}>
          {(setting) => (
            <PackSettingRow
              idPrefix={idPrefix}
              setting={setting()}
              settingsView={settingsView()}
              isSaving={isSaving()}
              value={draftByKey()[setting().key] ?? ''}
              onInput={(value) => setDraftByKey((drafts) => ({ ...drafts, [setting().key]: value }))}
            />
          )}
        </For>
      </div>
      <div class="pack-settings-footer">
        <div class="pack-settings-status-lines">
          <ActionStatusLine class="pack-settings-status" tone={status().tone} text={status().text} />
        </div>
        <Button variant="primary" label="Save settings" action="pack-settings-save" disabled={isSaving() || settingsView() === null} onClick={() => { void save(); }} />
      </div>
    </section>
  );
}
