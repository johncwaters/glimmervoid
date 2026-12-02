import { For, Show, createMemo, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { Button } from '../ui/Button.tsx';
import { Disclosure } from '../ui/Disclosure.tsx';
import { createCommitSigningSection } from './commit-signing.ts';
import { COMMIT_SIGNING_CONTROLS, KEY_WITHOUT_GITHUB_CONTROLS } from './commit-signing-core.ts';
import type { CommitSigningControl } from './commit-signing-core.ts';

const CONTROL_BUTTONS: Record<CommitSigningControl, { variant: 'primary' | 'secondary'; label: string; action: string }> = {
  setup: { variant: 'primary', label: 'Set up', action: 'commit-signing-setup' },
  register: { variant: 'primary', label: 'Register on GitHub', action: 'commit-signing-register' },
  'open-github': { variant: 'secondary', label: 'Open GitHub', action: 'commit-signing-open-github' },
  copy: { variant: 'secondary', label: 'Copy public key', action: 'commit-signing-copy' },
  remove: { variant: 'secondary', label: 'Remove', action: 'commit-signing-remove' },
};

const KEY_WITHOUT_GITHUB_ACTIONS: Partial<Record<CommitSigningControl, string>> = { setup: 'commit-signing-setup-without-github' };

export function CommitSigning(): JSX.Element {
  const section = createCommitSigningSection();
  const view = createMemo(section.view);
  onSettled(() => { section.start(); });
  return (
    <article class="settings-view-setting">
      <div class="settings-view-setting-text">
        <div class="settings-view-setting-heading">
          <h2 class="settings-view-setting-title">Commit signing</h2>
        </div>
        <p class="settings-view-setting-description">{view().text}</p>
        <p class="settings-view-setting-description" hidden={view().identityText === null}>{view().identityText ?? ''}</p>
        <pre class="settings-vault-test-details-text" hidden={view().publicKey === null || view().isPublicKeyWithoutGithub}>{view().publicKey ?? ''}</pre>
        <Show when={view().keyWithoutGithubControls.length > 0}>
          <Disclosure summary="Use a key without GitHub">
            <p class="settings-view-setting-description">{view().isPublicKeyWithoutGithub ? 'Add this public key on GitHub yourself, as a Signing Key.' : 'Make a signing key on this host and add it on GitHub yourself, as a Signing Key.'}</p>
            <pre class="settings-vault-test-details-text" hidden={view().publicKey === null || !view().isPublicKeyWithoutGithub}>{view().publicKey ?? ''}</pre>
            <div class="commit-signing-without-github-actions">
              <For each={KEY_WITHOUT_GITHUB_CONTROLS}>
                {(control) => (
                  <Button
                    variant="secondary"
                    label={CONTROL_BUTTONS[control].label}
                    action={KEY_WITHOUT_GITHUB_ACTIONS[control] ?? CONTROL_BUTTONS[control].action}
                    hidden={!view().keyWithoutGithubControls.includes(control)}
                    disabled={section.isRequesting()}
                    onClick={() => { section.press(control); }}
                  />
                )}
              </For>
            </div>
          </Disclosure>
        </Show>
      </div>
      <div class="settings-view-setting-control">
        <div class="settings-telegram-test">
          <For each={COMMIT_SIGNING_CONTROLS}>
            {(control) => (
              <Button
                variant={CONTROL_BUTTONS[control].variant}
                label={CONTROL_BUTTONS[control].label}
                action={CONTROL_BUTTONS[control].action}
                hidden={!view().controls.includes(control)}
                disabled={section.isRequesting()}
                onClick={() => { section.press(control); }}
              />
            )}
          </For>
          {section.statusElement}
        </div>
      </div>
    </article>
  );
}
