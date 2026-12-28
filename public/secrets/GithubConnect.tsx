import { For, onCleanup, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { Button } from '../ui/Button.tsx';
import { createGithubConnectSection } from './github-connect.ts';
import type { GithubConnectOptions, GithubConnectSection } from './github-connect.ts';
import { GITHUB_CONNECT_CONTROLS } from './github-connect-core.ts';
import type { GithubConnectControl } from './github-connect-core.ts';

const CONTROL_BUTTONS: Record<GithubConnectControl, { variant: 'primary' | 'secondary' | 'quiet'; label: string; action: string }> = {
  connect: { variant: 'primary', label: 'Connect GitHub', action: 'github-connect' },
  install: { variant: 'secondary', label: 'Install the App', action: 'github-install-app' },
  'add-accounts': { variant: 'quiet', label: 'Manage access', action: 'github-install-app' },
  disconnect: { variant: 'secondary', label: 'Disconnect', action: 'github-disconnect' },
};
const PENDING_CODE_TEXT = 'XXXX-XXXX';

type GithubConnectProps = GithubConnectOptions & { layout?: 'stacked' };

export function GithubConnectDeviceCode(props: { section: GithubConnectSection }): JSX.Element {
  const deviceCode = () => props.section.view().deviceCode;
  return (
    <div class="github-device-code" hidden={deviceCode() === null && !props.section.isCodeComing()}>
      <span class="github-device-code-step">Approve on GitHub</span>
      <span class="github-device-code-value" data-state={deviceCode() === null ? 'pending' : 'ready'}>{deviceCode()?.userCode ?? PENDING_CODE_TEXT}</span>
      <Button variant="primary" label="Copy code and open GitHub" action="github-copy-code-open-device-page" disabled={deviceCode() === null} onClick={() => { props.section.copyCodeAndOpenGithub(); }} />
      <div class="github-device-code-status">{props.section.copyStatusElement}</div>
    </div>
  );
}

export function GithubConnectControls(props: { section: GithubConnectSection; class?: string; reservesConnect?: boolean }): JSX.Element {
  const isConnectReserved = () => props.reservesConnect === true && props.section.isUnanswered();
  const isReservedControl = (control: GithubConnectControl) => control === 'connect' && isConnectReserved();
  return (
    <div class={props.class ?? 'settings-telegram-test'} hidden={props.section.isControlRowHidden() && !isConnectReserved()}>
      <For each={GITHUB_CONNECT_CONTROLS}>
        {(control) => (
          <Button
            variant={CONTROL_BUTTONS[control].variant}
            label={CONTROL_BUTTONS[control].label}
            action={CONTROL_BUTTONS[control].action}
            class={isReservedControl(control) ? 'github-connect-reserved' : undefined}
            hidden={!props.section.view().controls.includes(control) && !isReservedControl(control)}
            disabled={props.section.isRequesting() || isReservedControl(control) || (control === 'connect' && props.section.view().isConnectWaiting)}
            onClick={() => { props.section.press(control); }}
          />
        )}
      </For>
      {props.section.statusElement}
    </div>
  );
}

export function GithubConnect(props: GithubConnectProps): JSX.Element {
  let outerElement: HTMLElement | undefined;
  const section = createGithubConnectSection({ ...props, isShown: () => outerElement?.isConnected === true });
  onSettled(() => { section.start(); });
  onCleanup(() => { section.dispose(); });
  return (
    <div ref={(element) => { outerElement = element; }} class="github-connect-stacked" hidden={section.isHidden()}>
      <p class="github-connect-stacked-status">{section.view().text}</p>
      <GithubConnectDeviceCode section={section} />
      <GithubConnectControls section={section} class="github-connect-stacked-actions" />
    </div>
  );
}
