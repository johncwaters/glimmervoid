import { handCopyToHome, isHomeListening } from './embed/embed-frame.ts';
import type { SessionState } from '#shared/states.ts';
import { MONITORING_ICON, STATE_ICONS } from '#shared/state-icons.ts';
import { BADGE_LABELS, STATES } from '#shared/states.ts';

export type AdoptableElement = HTMLElement & { _adoptHome?: { parent: HTMLElement | null; next: Element | null } };

export function el<Tag extends keyof HTMLElementTagNameMap>(
  tag: Tag,
  className?: string | null,
  text?: string | null
): HTMLElementTagNameMap[Tag] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text != null) e.textContent = text;
  return e;
}

const PASSWORD_MANAGER_OPT_OUT_ATTRIBUTES: readonly (readonly [string, string])[] = [
  ['data-bwignore', ''],
  ['data-1p-ignore', ''],
  ['data-lpignore', 'true'],
  ['data-form-type', 'other'],
];

export function markAsNotCredential(input: HTMLInputElement): HTMLInputElement {
  input.autocomplete = 'off';
  for (const [attributeName, value] of PASSWORD_MANAGER_OPT_OUT_ATTRIBUTES) input.setAttribute(attributeName, value);
  return input;
}

export function elWithMarkup<Tag extends keyof HTMLElementTagNameMap>(tag: Tag, className: string, trustedMarkup: string): HTMLElementTagNameMap[Tag] {
  const element = el(tag, className);
  element.innerHTML = trustedMarkup;
  return element;
}

export function setStyleProperties(element: HTMLElement, properties: Iterable<readonly [string, string]>): void {
  for (const [propertyName, value] of properties) element.style.setProperty(propertyName, value);
}

export function queryTag<Tag extends keyof HTMLElementTagNameMap>(
  root: ParentNode,
  selector: string,
  tag: Tag
): HTMLElementTagNameMap[Tag] {
  const found = root.querySelector(selector);
  if (!found || found.tagName.toLowerCase() !== tag) throw new Error(`${selector} does not match a <${tag}>`);
  return found as HTMLElementTagNameMap[Tag];
}

export function query(root: ParentNode, selector: string): HTMLElement {
  const found = root.querySelector(selector);
  if (!(found instanceof HTMLElement)) throw new Error(`${selector} matches no element`);
  return found;
}

export function externalLink(className: string, text: string, url: string | null | undefined): HTMLElement {
  if (!url) return el('span', className, text);
  const link = el('a', className, text);
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener';
  return link;
}

export function isMonitoringState(state: string | null | undefined, awaitingBackgroundTasks: boolean | undefined): boolean {
  return state === STATES.RUNNING && awaitingBackgroundTasks === true;
}

export function stateChip(state: string, awaitingBackgroundTasks = false) {
  const knownState = state as SessionState;
  const isMonitoring = isMonitoringState(state, awaitingBackgroundTasks);
  const label = isMonitoring ? 'Monitoring' : BADGE_LABELS[knownState] || state;
  const icon = isMonitoring ? MONITORING_ICON : STATE_ICONS[knownState] ?? STATE_ICONS[STATES.DORMANT];
  return { icon, label: label.toUpperCase(), isMonitoring };
}

export function buildPanelSection(prefix: string, title: string | null | undefined, hint?: string | null) {
  const section = el('section', `${prefix}-section`);
  const head = el('div', `${prefix}-section-head`);
  head.append(el('h2', `${prefix}-section-title`, title));
  if (hint) head.append(el('span', `${prefix}-section-hint`, hint));
  section.append(head);
  return section;
}

export function projectsOf<Project = Record<string, unknown>>(snapshot: { projects?: unknown } | null | undefined): Project[] {
  return Array.isArray(snapshot?.projects) ? (snapshot.projects as Project[]) : [];
}

export function isPanelHidden(root: Element | null | undefined) {
  return !root || !!root.closest('[hidden]');
}

export function writeClipboardText(text: string) {
  if (isHomeListening()) return handCopyToHome(text);
  if (!navigator.clipboard?.writeText) return null;
  return navigator.clipboard.writeText(text);
}

export function adoptElement(element: AdoptableElement | null | undefined, parentEl: HTMLElement | null | undefined) {
  if (!element || !parentEl || element.parentElement === parentEl) return;
  if (!element._adoptHome) {
    element._adoptHome = { parent: element.parentElement, next: element.nextElementSibling };
  }
  parentEl.appendChild(element);
}

export function releaseElement(element: AdoptableElement | null | undefined, fallbackParent: ParentNode | null = null) {
  const home = element?._adoptHome;
  if (!home) return;
  delete element._adoptHome;
  if (!home.parent?.isConnected) {
    if (fallbackParent) fallbackParent.appendChild(element);
    return;
  }
  if (home.next && home.next.parentElement === home.parent) {
    home.parent.insertBefore(element, home.next);
    return;
  }
  home.parent.appendChild(element);
}

const CURSOR_MOVEMENT_KEYS: ReadonlySet<string> = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown']);

const COMPOSER_KEPT_KEYS: ReadonlySet<string> = new Set(['Escape']);
const COMPOSER_KEPT_CODES: ReadonlySet<string> = new Set(['KeyZ']);

function isComposerOwningKey(composer: HTMLTextAreaElement, event: KeyboardEvent): boolean {
  if (COMPOSER_KEPT_KEYS.has(event.key) || COMPOSER_KEPT_CODES.has(event.code)) return true;
  return composer.value !== '' && CURSOR_MOVEMENT_KEYS.has(event.key);
}

export function isRealInputOwningKey(event: KeyboardEvent): boolean {
  const focused = document.activeElement;
  if (!(focused instanceof HTMLElement)) return false;
  if (focused.isContentEditable) return true;
  if (focused instanceof HTMLSelectElement) return true;
  if (focused instanceof HTMLTextAreaElement && focused.dataset.dashboardShortcuts === 'allowed') return isComposerOwningKey(focused, event);
  return (focused.tagName === 'INPUT' || focused.tagName === 'TEXTAREA')
    && !focused.classList.contains('xterm-helper-textarea');
}
