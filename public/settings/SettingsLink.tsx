import { createRoot, flush } from 'solid-js';
import { insert } from '@solidjs/web';
import type { JSX } from '@solidjs/web';

interface SettingsLinkProps {
  href: string;
  label: string;
  linkRef: (element: HTMLAnchorElement) => void;
}

function SettingsLink(props: SettingsLinkProps): JSX.Element {
  return (
    <a
      ref={(element) => props.linkRef(element)}
      class="settings-link"
      href={props.href}
    >
      {props.label}
    </a>
  );
}

export function createSettingsLinkElement(href: string, label: string): HTMLAnchorElement {
  let link!: HTMLAnchorElement;
  const fragment = document.createDocumentFragment();
  let disposeRoot: (() => void) | undefined;
  createRoot((dispose) => {
    disposeRoot = dispose;
    insert(fragment, () => <SettingsLink href={href} label={label} linkRef={(element) => { link = element; }} />);
  });
  flush();
  disposeRoot?.();
  return link;
}
