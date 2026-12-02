import { For } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { pickStrongestAttention } from '../attention-core.ts';
import { createLineIcon } from '../svg-dom.ts';
import { Pressable } from '../ui/Pressable.tsx';
import { mountIsland } from '../ui/island.ts';
import type { createSyncedSignal } from '../ui/store-signal.ts';

type DotAttention = string | boolean;

type PhoneShellView = {
  screenId: string | null;
  attentionById: Readonly<Record<string, DotAttention>>;
  unavailableIds: readonly string[];
  isFocusDotShown: boolean;
  isMoreMenuOpen: boolean;
  menuPanelIds: readonly string[];
};

type PhoneNavButton = { id: string; label: string; iconPath: string; dot: 'focus' | 'none' | 'attention' };

type PhoneShellScreen = { id: string; label: string; content: 'page' | 'panel' | HTMLElement };

type PhoneShellProps = {
  state: ReturnType<typeof createSyncedSignal<PhoneShellView>>;
  screens: readonly PhoneShellScreen[];
  navButtons: readonly PhoneNavButton[];
  menuButtons: readonly PhoneNavButton[];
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

function NavButtonContent(props: { label: string; iconPath: string; dotClass: string; attention: DotAttention }): JSX.Element {
  return (
    <>
      <span class="phone-nav-glyph" aria-hidden="true">{createLineIcon(props.iconPath)}</span>
      <span class="phone-nav-label">{props.label}</span>
      <span class={props.dotClass} aria-hidden="true" hidden={!props.attention} data-attention={typeof props.attention === 'string' ? props.attention : undefined} />
    </>
  );
}

function PhoneShell(props: PhoneShellProps & { slots: Partial<PhoneShellSlots> & Pick<PhoneShellSlots, 'mountById' | 'barSlotById'> }): JSX.Element {
  const view = () => props.state.read();
  const isUnavailable = (screenId: string) => view().unavailableIds.includes(screenId);
  const menuButtonById = new Map(props.menuButtons.map((button) => [button.id, button]));
  const menuButtonsInOrder = () => view().menuPanelIds.flatMap((screenId) => menuButtonById.get(screenId) ?? []);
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
  const moreDot = () => pickStrongestAttention(props.menuButtons.filter((button) => !isUnavailable(button.id)).map((button) => attentionOf(button.id)));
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
  return (
    <>
      <div ref={(element) => { props.slots.noticeSlot = element; }} class="phone-notice-slot" />
      <div class="phone-screens">
        <For each={props.screens}>
          {(screen) => (
            <section class="phone-screen" data-screen={screen.id} aria-label={screen.label} hidden={view().screenId !== screen.id || isUnavailable(screen.id)}>
              {screenContent(screen)}
            </section>
          )}
        </For>
      </div>
      <nav class="phone-nav" aria-label="Screens">
        <For each={props.navButtons}>
          {(button) => (
            <Pressable
              class="phone-nav-item"
              data-screen={button.id}
              hidden={isUnavailable(button.id)}
              aria-current={rootScreenId() === button.id ? 'page' : undefined}
              onClick={() => props.onShowScreen(button.id)}
            >
              <NavButtonContent label={button.label} iconPath={button.iconPath} dotClass="phone-nav-dot" attention={dotOf(button)} />
            </Pressable>
          )}
        </For>
        <Pressable
          ref={(element) => { props.slots.moreButton = element; }}
          class="phone-nav-item"
          aria-expanded={view().isMoreMenuOpen ? 'true' : 'false'}
          aria-current={menuButtonById.has(view().screenId ?? '') ? 'page' : undefined}
          onClick={() => props.onToggleMore()}
        >
          <NavButtonContent label="More" iconPath={props.moreIconPath} dotClass="phone-nav-dot" attention={moreDot()} />
        </Pressable>
        <div ref={(element) => { props.slots.moreMenu = element; }} class="phone-nav-more-menu" hidden={!view().isMoreMenuOpen}>
          <For each={menuButtonsInOrder()}>
            {(button) => (
              <Pressable
                class="phone-nav-menu-item"
                data-screen={button.id}
                hidden={isUnavailable(button.id)}
                aria-current={view().screenId === button.id ? 'page' : undefined}
                onClick={() => props.onMenuItem(button.id)}
              >
                <NavButtonContent label={button.label} iconPath={button.iconPath} dotClass="phone-nav-dot phone-nav-menu-dot" attention={dotOf(button)} />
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
