import { For, onCleanup, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { GithubConnection } from '#shared/contracts/watcher-link.ts';
import { Button } from '../ui/Button.tsx';
import { mountIsland } from '../ui/island.ts';
import { createGithubConnectSection, isConnectOffered } from './github-connect.ts';
import type { GithubConnectOptions, GithubConnectSection } from './github-connect.ts';
import { GITHUB_CONNECT_CONTROLS } from './github-connect-core.ts';
import type { GithubConnectControl } from './github-connect-core.ts';

const CONTROL_BUTTONS: Record<GithubConnectControl, { variant: 'primary' | 'secondary' | 'quiet'; label: string; action: string }> = {
  connect: { variant: 'primary', label: 'Connect GitHub', action: 'github-connect' },
  install: { variant: 'secondary', label: 'Install the App', action: 'github-install-app' },
  'add-accounts': { variant: 'quiet', label: 'Add accounts', action: 'github-install-app' },
  disconnect: { variant: 'secondary', label: 'Disconnect', action: 'github-disconnect' },
};
const SETTING_DESCRIPTION_TEXT = 'Agents clone, push and open pull requests as the account you connect.';
const PENDING_CODE_TEXT = 'XXXX-XXXX';

type GithubConnectLayout = 'setting' | 'stacked';
type GithubConnectProps = GithubConnectOptions & { layout?: GithubConnectLayout };
type GithubConnectSectionOptions = GithubConnectProps & { lifecycleHost?: HTMLElement };

function DeviceCode(props: { section: GithubConnectSection }): JSX.Element {
  const deviceCode = () => props.section.view().deviceCode;
  return (
    <div class="github-device-code" hidden={deviceCode() === null && !props.section.isCodeComing()}>
      <span class="github-device-code-step">Approve on GitHub</span>
      <span class="github-device-code-value" data-state={deviceCode() === null ? 'pending' : 'ready'}>{deviceCode()?.userCode ?? PENDING_CODE_TEXT}</span>
      <Button variant="primary" textCase="sentence" label="Copy code and open GitHub" action="github-copy-code-open-device-page" disabled={deviceCode() === null} onClick={() => { props.section.copyCodeAndOpenGithub(); }} />
      <div class="github-device-code-status">{props.section.copyStatusElement}</div>
    </div>
  );
}

function ControlRow(props: { section: GithubConnectSection; class: string; reservesConnect?: boolean }): JSX.Element {
  const isConnectReserved = () => props.reservesConnect === true && props.section.isUnanswered();
  const isReservedControl = (control: GithubConnectControl) => control === 'connect' && isConnectReserved();
  return (
    <div class={props.class} hidden={props.section.isControlRowHidden() && !isConnectReserved()}>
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

function GithubConnectBody(props: { section: GithubConnectSection; layout: GithubConnectLayout }): JSX.Element {
  onSettled(() => { props.section.start(); });
  onCleanup(() => { props.section.dispose(); });
  if (props.layout === 'stacked') {
    return (
      <>
        <p class="github-connect-stacked-status">{props.section.view().text}</p>
        <DeviceCode section={props.section} />
        <ControlRow section={props.section} class="github-connect-stacked-actions" />
      </>
    );
  }
  return (
    <>
      <div class="settings-view-setting-text">
        <div class="settings-view-setting-heading">
          <h2 class="settings-view-setting-title">GitHub</h2>
        </div>
        <p class="settings-view-setting-description">{SETTING_DESCRIPTION_TEXT}</p>
        <p class="settings-view-setting-description github-connect-state">{props.section.view().text}</p>
        <DeviceCode section={props.section} />
      </div>
      <div class="settings-view-setting-control">
        <ControlRow section={props.section} class="settings-telegram-test" reservesConnect />
      </div>
    </>
  );
}

export function GithubConnect(props: GithubConnectProps): JSX.Element {
  let outerElement: HTMLElement | undefined;
  const section = createGithubConnectSection({ ...props, isShown: () => outerElement?.isConnected === true });
  if (props.layout === 'stacked') {
    return (
      <div ref={(element) => { outerElement = element; }} class="github-connect-stacked" hidden={section.isHidden()}>
        <GithubConnectBody section={section} layout="stacked" />
      </div>
    );
  }
  return (
    <article ref={(element) => { outerElement = element; }} class="settings-view-setting" hidden={section.isHidden()}>
      <GithubConnectBody section={section} layout="setting" />
    </article>
  );
}

export function buildGithubConnectSection({ layout = 'setting', lifecycleHost = document.body, isHiddenWithoutConnect = false, opening, onConnectionChange = () => {} }: GithubConnectSectionOptions = {}): HTMLElement {
  const host = document.createElement(layout === 'stacked' ? 'div' : 'article');
  host.className = layout === 'stacked' ? 'github-connect-stacked' : 'settings-view-setting';
  host.hidden = isHiddenWithoutConnect;
  const followConnection = (connection: GithubConnection | null): void => {
    host.hidden = isHiddenWithoutConnect && !isConnectOffered(connection);
    onConnectionChange(connection);
  };
  mountIsland(host, () => {
    const section = createGithubConnectSection({ isHiddenWithoutConnect, opening, onConnectionChange: followConnection, isShown: () => host.isConnected });
    return <GithubConnectBody section={section} layout={layout} />;
  }, { lifecycleHost });
  return host;
}
