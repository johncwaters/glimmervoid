import { For, createSignal, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { PackRow, PackSettingsView } from '#shared/contracts/control/pack-messages.ts';
import { ActionStatusLine } from '../ui/ActionStatusLine.tsx';
import { Button } from '../ui/Button.tsx';
import { Field } from '../ui/Field.tsx';
import { SectionHeading } from '../ui/SectionHeading.tsx';
import { TextInput } from '../ui/TextInput.tsx';
import type { SettingsReply, SettingsRequest } from './pack-settings-view.ts';
import { enteredValues, isReadOnly, missingText, settingHint, settingPlaceholder } from './pack-settings-core.ts';
import type { SettingsStatus } from './pack-settings-core.ts';
import './pack-settings-view.css';

interface PackSettingsProps {
  row: PackRow;
  requestSettings: SettingsRequest;
}

export function PackSettings(props: PackSettingsProps): JSX.Element {
  const [settingsView, setSettingsView] = createSignal<PackSettingsView | null>(null);
  const [isSaving, setIsSaving] = createSignal(false);
  const [status, setStatus] = createSignal<SettingsStatus>({ tone: 'busy', text: 'Reading settings' });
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
    <section class="pack-settings" aria-label={`Settings of ${props.row.name}`}>
      <SectionHeading title="Settings" level={3} />
      <div class="pack-settings-fields">
        <For each={props.row.settings} keyed={(setting) => setting.key}>
          {(setting) => (
            <Field label={setting().label} hint={settingHint(props.row.name, setting(), settingsView())}>
              <TextInput
                type={setting().kind === 'secret' ? 'password' : 'text'}
                size="small"
                disabled={isSaving() || settingsView() === null || isReadOnly(setting(), settingsView())}
                placeholder={settingPlaceholder(setting(), settingsView())}
                value={draftByKey()[setting().key] ?? ''}
                onInput={(value) => setDraftByKey((drafts) => ({ ...drafts, [setting().key]: value }))}
              />
            </Field>
          )}
        </For>
      </div>
      <div class="pack-settings-footer">
        <Button variant="primary" size="small" label="Save settings" action="pack-settings-save" disabled={isSaving() || settingsView() === null} onClick={() => { void save(); }} />
        <div class="pack-settings-status-lines">
          <ActionStatusLine class="pack-settings-status" tone={status().tone} text={status().text} />
        </div>
      </div>
    </section>
  );
}
