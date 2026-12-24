import { isEmbedded } from './embed/embed-frame.ts';
import { serverUrl } from './server-url.ts';
import type { ServerKey } from './server-url.ts';

type SandboxedFrameSource = { kind: 'url'; url: string; server?: ServerKey } | { kind: 'srcdoc'; html: string };

interface SandboxedFrameOptions {
  source: SandboxedFrameSource;
  className: string;
  title: string;
  allowsScripts: boolean;
}

function documentUrlWithoutFrameKeyBase(html: string): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

export function writeSandboxedFrameDocument(frame: HTMLIFrameElement, html: string): void {
  if (isEmbedded()) {
    frame.src = documentUrlWithoutFrameKeyBase(html);
    return;
  }
  frame.srcdoc = html;
}

export function createSandboxedFrame({ source, className, title, allowsScripts }: SandboxedFrameOptions): HTMLIFrameElement {
  const frame = (<iframe allow="" referrerpolicy="no-referrer" title="Sandboxed frame" />) as HTMLIFrameElement;
  frame.className = className;
  frame.setAttribute('sandbox', allowsScripts ? 'allow-scripts allow-forms' : '');
  frame.title = title;
  if (source.kind === 'srcdoc') writeSandboxedFrameDocument(frame, source.html);
  if (source.kind === 'url') frame.src = serverUrl(source.url, source.server);
  return frame;
}
