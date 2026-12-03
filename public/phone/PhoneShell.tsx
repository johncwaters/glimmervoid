import { For } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { pickStrongestAttention } from '../attention-core.ts';
import { createLineIcon } from '../svg-dom.ts';
import { Pressable } from '../ui/Pressable.tsx';
import { mountIsland } from '../ui/island.ts';
import type { createSyncedSignal } from '../ui/store-signal.ts';

type DotAttention = string | boolean;

type PhoneShellPanel = { id: string; label: string; iconPath: string; iconUrl: string | null; isNavScreen: boolean };

type PhoneShellView = {
  screenId: string | null;
  attentionById: Readonly<Record<string, DotAttention>>;
  unavailableIds: readonly string[];
  isFocusDotShown: boolean;
  isMoreMenuOpen: boolean;
  panels: readonly PhoneShellPanel[];
};

type PhoneNavButton = { id: string; label: string; iconPath: string; iconUrl?: string | null; dot: 'focus' | 'none' | 'attention' };

type PhoneShellScreen = { id: string; label: string; content: 'page' | 'panel' | HTMLElement };

type PhoneShellProps = {
  state: ReturnType<typeof createSyncedSignal<PhoneShellView>>;
  screens: readonly PhoneShellScreen[];
  navButtons: readonly PhoneNavButton[];
  moreIconPath: string;
  rootScreenOf: (screenId: string) => string;
  onShowScreen: (screenId: string) => void;
  onMenuItem: (screenId: string) => void;
  onToggleMore: () => void;
};

type PhoneShellSlots = {
  shell: HTMLDivElement;
  noticeSlot: HTMLElement;
  moreButton: HTMLElement;
  moreMenu: HTMLElement;
  mountById: Map<string, HTMLElement>;
  barSlotById: Map<string, HTMLElement>;
};

function NavButtonContent(props: { label: string; iconPath: string; iconUrl?: string | null; dotClass: string; attention: DotAttention }): JSX.Element {
  return (
    <>
      <span class="phone-nav-glyph" aria-hidden="true">{props.iconUrl ? <img class="pack-tab-icon" src={props.iconUrl} alt="" decoding="async" referrerpolicy="no-referrer" /> : createLineIcon(props.iconPath)}</span>
      <span class="phone-nav-label">{props.label}</span>
      <span class={props.dotClass} aria-hidden="true" hidden={!props.attention} data-attention={typeof props.attention === 'string' ? props.attention : undefined} />
    </>
  );
}

function PhoneShell(props: PhoneShellProps & { slots: Partial<PhoneShellSlots> & Pick<PhoneShellSlots, 'mountById' | 'barSlotById'> }): JSX.Element {
  const view = () => props.state.read();
  const isUnavailable = (screenId: string) => view().unavailableIds.includes(screenId);
  const navPanels = () => view().panels.filter((panel) => panel.isNavScreen);
  const menuPanels = () => view().panels.filter((panel) => !panel.isNavScreen);
  const panelButtonOf = (panel: PhoneShellPanel): PhoneNavButton => ({ id: panel.id, label: panel.label, iconPath: panel.iconPath, iconUrl: panel.iconUrl, dot: 'attention' });
  const rootScreenId = () => {
    const screenId = view().screenId;
    return screenId === null ? null : props.rootScreenOf(screenId);
  };
  const attentionOf = (screenId: string): DotAttention => (isUnavailable(screenId) ? false : view().attentionById[screenId] || false);
  const dotOf = (button: PhoneNavButton): DotAttention => {
    if (button.dot === 'focus') return view().isFocusDotShown;
    if (button.dot === 'none') return false;
    return attentionOf(button.id);
  };
  const moreDot = () => pickStrongestAttention(menuPanels().filter((panel) => !isUnavailable(panel.id)).map((panel) => attentionOf(panel.id)));
  const screenContent = (screen: PhoneShellScreen): JSX.Element => {
    if (screen.content instanceof HTMLElement) return screen.content;
    if (screen.content === 'panel') return <div ref={(element) => { props.slots.mountById.set(screen.id, element); }} class={`phone-panel phone-${screen.id}`} />;
    return (
      <div class="phone-page-screen">
        <div ref={(element) => { props.slots.barSlotById.set(screen.id, element); }} class="phone-page-bar-slot" />
        <div ref={(element) => { props.slots.mountById.set(screen.id, element); }} class={`phone-page phone-page-${screen.id}`} />
      </div>
    );
  };
  const PhoneScreenSection = (sectionProps: { screen: PhoneShellScreen }): JSX.Element => (
    <section class="phone-screen" data-screen={sectionProps.screen.id} aria-label={sectionProps.screen.label} hidden={view().screenId !== sectionProps.screen.id || isUnavailable(sectionProps.screen.id)}>
      {screenContent(sectionProps.screen)}
    </section>
  );
  const NavItem = (itemProps: { button: PhoneNavButton }): JSX.Element => (
    <Pressable
      class="phone-nav-item"
      data-screen={itemProps.button.id}
      hidden={isUnavailable(itemProps.button.id)}
      aria-current={rootScreenId() === itemProps.button.id ? 'page' : undefined}
      onClick={() => props.onShowScreen(itemProps.button.id)}
    >
      <NavButtonContent label={itemProps.button.label} iconPath={itemProps.button.iconPath} iconUrl={itemProps.button.iconUrl} dotClass="phone-nav-dot" attention={dotOf(itemProps.button)} />
    </Pressable>
  );
  return (
    <>
      <div ref={(element) => { props.slots.noticeSlot = element; }} class="phone-notice-slot" />
      <div class="phone-screens">
        <For each={props.screens}>
          {(screen) => <PhoneScreenSection screen={screen} />}
        </For>
        <For each={view().panels}>
          {(panel) => <PhoneScreenSection screen={{ id: panel.id, label: panel.label, content: 'panel' }} />}
        </For>
      </div>
      <nav class="phone-nav" aria-label="Screens">
        <For each={props.navButtons}>
          {(button) => <NavItem button={button} />}
        </For>
        <For each={navPanels()}>
          {(panel) => <NavItem button={panelButtonOf(panel)} />}
        </For>
        <Pressable
          ref={(element) => { props.slots.moreButton = element; }}
          class="phone-nav-item"
          aria-expanded={view().isMoreMenuOpen ? 'true' : 'false'}
          aria-current={menuPanels().some((panel) => panel.id === view().screenId) ? 'page' : undefined}
          onClick={() => props.onToggleMore()}
        >
          <NavButtonContent label="More" iconPath={props.moreIconPath} dotClass="phone-nav-dot" attention={moreDot()} />
        </Pressable>
        <div ref={(element) => { props.slots.moreMenu = element; }} class="phone-nav-more-menu" hidden={!view().isMoreMenuOpen}>
          <For each={menuPanels()}>
            {(panel) => (
              <Pressable
                class="phone-nav-menu-item"
                data-screen={panel.id}
                hidden={isUnavailable(panel.id)}
                aria-current={view().screenId === panel.id ? 'page' : undefined}
                onClick={() => props.onMenuItem(panel.id)}
              >
                <NavButtonContent label={panel.label} iconPath={panel.iconPath} iconUrl={panel.iconUrl} dotClass="phone-nav-dot phone-nav-menu-dot" attention={attentionOf(panel.id)} />
              </Pressable>
            )}
          </For>
        </div>
      </nav>
    </>
  );
}

export function mountPhoneShellView(props: PhoneShellProps): PhoneShellSlots {
  const shell = (<div id="phone-shell" class="phone-shell" />) as HTMLDivElement;
  const slots: Partial<PhoneShellSlots> & Pick<PhoneShellSlots, 'mountById' | 'barSlotById'> = { shell, mountById: new Map(), barSlotById: new Map() };
  mountIsland(shell, () => <PhoneShell {...props} slots={slots} />, { lifecycleHost: document.documentElement });
  return slots as PhoneShellSlots;
}

export type { PhoneNavButton, PhoneShellScreen, PhoneShellView };
