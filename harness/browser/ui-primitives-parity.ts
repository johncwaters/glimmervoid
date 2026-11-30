import type { ConsoleMessage, Page } from 'playwright-core';
import { doesFocusSettleOn, startMenuRecord } from './menu-record.ts';
import type { mountIsland } from '../../public/ui/island.ts';

const SOLID_DIAGNOSTIC_PATTERN = /^\[[A-Z][A-Z0-9_]+\]/;
const MENU_PACKAGE_DIAGNOSTIC_PATTERN = /^\[(?:EFFECT_WRITES_OWN_SOURCE|EFFECT_RELAY_TEAR)\][\s\S]*^\s*at \S*\/node_modules\//m;

export interface UiPrimitivesParityResult {
  ok: boolean;
  detail: string;
}

type SolidComponentFn = (props: Record<string, unknown>) => unknown;

const MODULE_URLS = {
  island: '/ui/island.ts',
  svgDom: '/svg-dom.ts',
  pressable: '/ui/pressable.ts',
  pressableSolid: '/ui/Pressable.tsx',
  button: '/ui/button.ts',
  buttonSolid: '/ui/Button.tsx',
  textInput: '/ui/text-input.ts',
  textInputSolid: '/ui/TextInput.tsx',
  field: '/ui/field.ts',
  fieldSolid: '/ui/Field.tsx',
  checkbox: '/ui/checkbox.ts',
  checkboxSolid: '/ui/Checkbox.tsx',
  switchMod: '/ui/switch.ts',
  switchSolid: '/ui/Switch.tsx',
  select: '/ui/select.ts',
  selectSolid: '/ui/Select.tsx',
  segmented: '/ui/segmented.ts',
  segmentedSolid: '/ui/Segmented.tsx',
  disclosure: '/ui/disclosure.ts',
  disclosureSolid: '/ui/Disclosure.tsx',
  tag: '/ui/tag.ts',
  tagSolid: '/ui/Tag.tsx',
  keycap: '/ui/keycap.ts',
  keycapSolid: '/ui/Keycap.tsx',
  meter: '/ui/meter.ts',
  meterSolid: '/ui/Meter.tsx',
  emptyState: '/ui/empty-state.ts',
  emptyStateSolid: '/ui/EmptyState.tsx',
  sectionHeading: '/ui/section-heading.ts',
  sectionHeadingSolid: '/ui/SectionHeading.tsx',
  copyButton: '/ui/copy-button.ts',
  copyButtonSolid: '/ui/CopyButton.tsx',
  notice: '/ui/notice.ts',
  noticeSolid: '/ui/Notice.tsx',
  popupMenu: '/ui/popup-menu.ts',
  actionMenu: '/ui/ActionMenu.tsx',
  pressableSpan: '/ui/PressableSpan.tsx',
  storeSignal: '/ui/store-signal.ts',
} as const;

interface LoadedParityModules {
  mountIsland: typeof mountIsland;
  createLineIcon: (path: string, strokeWidth?: string) => SVGElement;
  CLOSE_ICON_PATH: string;
  createPressable: (className: string, text?: string) => HTMLButtonElement;
  Pressable: SolidComponentFn;
  button: (options: Record<string, unknown>) => HTMLButtonElement;
  linkButton: (options: Record<string, unknown>) => HTMLAnchorElement;
  outlineIconButton: (options: Record<string, unknown>) => { element: HTMLButtonElement; setState: (state: string) => void };
  Button: SolidComponentFn;
  LinkButton: SolidComponentFn;
  OutlineIconButton: SolidComponentFn;
  textInput: (options?: Record<string, unknown>) => HTMLInputElement;
  textArea: (options?: Record<string, unknown>) => HTMLTextAreaElement;
  TextInput: SolidComponentFn;
  TextArea: SolidComponentFn;
  field: (options: Record<string, unknown>) => { element: HTMLElement; setError: (text: string) => void; setHint: (text: string) => void };
  Field: SolidComponentFn;
  checkbox: (options: Record<string, unknown>) => { element: HTMLLabelElement; input: HTMLInputElement };
  radio: (options: Record<string, unknown>) => { element: HTMLLabelElement; input: HTMLInputElement };
  Checkbox: SolidComponentFn;
  Radio: SolidComponentFn;
  switchInput: (options: Record<string, unknown>) => HTMLInputElement;
  Switch: SolidComponentFn;
  select: (options: Record<string, unknown>) => { element: HTMLSelectElement; setOptions: (options: readonly unknown[]) => void };
  Select: SolidComponentFn;
  segmented: (options: Record<string, unknown>) => { element: HTMLDivElement; setValue: (value: string) => void; focus: () => void };
  Segmented: SolidComponentFn;
  disclosure: (options: Record<string, unknown>) => { element: HTMLDetailsElement; summary: HTMLElement; body: HTMLDivElement };
  detailsBlock: (text: string) => HTMLDetailsElement;
  Disclosure: SolidComponentFn;
  DetailsBlock: SolidComponentFn;
  tag: (options: Record<string, unknown>) => HTMLSpanElement;
  Tag: SolidComponentFn;
  keycap: (text: string, options?: Record<string, unknown>) => HTMLElement;
  keyChord: (keys: readonly string[]) => HTMLElement;
  Keycap: SolidComponentFn;
  KeyChord: SolidComponentFn;
  meter: (options: Record<string, unknown>) => { element: HTMLSpanElement; setValue: (value: number, valueText?: string) => void; setTone: (tone: string) => void };
  Meter: SolidComponentFn;
  emptyState: (options: Record<string, unknown>) => HTMLElement;
  EmptyState: SolidComponentFn;
  sectionHeading: (options: Record<string, unknown>) => { element: HTMLDivElement; setCount: (count: number | string | null) => void };
  SectionHeading: SolidComponentFn;
  copyButton: (options: Record<string, unknown>) => { element: HTMLSpanElement; button: HTMLButtonElement; clearStatus: () => void };
  CopyButton: SolidComponentFn;
  createNotice: (options: Record<string, unknown>) => { element: HTMLDivElement; show: (content: Record<string, unknown>) => void; hide: () => void };
  Notice: SolidComponentFn;
}

export async function verifyUiPrimitivesParity(page: Page): Promise<UiPrimitivesParityResult> {
  const solidDiagnostics: string[] = [];
  let isDrivingActionMenu = false;
  const onConsole = (message: ConsoleMessage): void => {
    const type = message.type();
    if (type !== 'warning' && type !== 'error') return;
    const text = message.text().trim();
    if (isDrivingActionMenu && MENU_PACKAGE_DIAGNOSTIC_PATTERN.test(text)) return;
    if (SOLID_DIAGNOSTIC_PATTERN.test(text)) solidDiagnostics.push(text);
  };
  page.on('console', onConsole);
  try {
    const parityOutcome = await runUiPrimitivesParity(page);
    if (!parityOutcome.ok) return parityOutcome;
    const pressableSpanOutcome = await verifyPressableSpanBehavior(page);
    if (!pressableSpanOutcome.ok) return pressableSpanOutcome;
    isDrivingActionMenu = true;
    const actionMenuOutcome = await verifyActionMenuBehavior(page);
    if (!actionMenuOutcome.ok) return actionMenuOutcome;
    if (solidDiagnostics.length > 0) {
      return { ok: false, detail: `unexpected Solid 2 diagnostic in ui-primitives-parity: ${solidDiagnostics[0]}` };
    }
    return { ok: true, detail: `${parityOutcome.detail}; ${pressableSpanOutcome.detail}; ${actionMenuOutcome.detail}` };
  } finally {
    page.off('console', onConsole);
  }
}

async function runUiPrimitivesParity(page: Page): Promise<UiPrimitivesParityResult> {
  const staticResult = await page.evaluate(async (urls: typeof MODULE_URLS) => {
    const [
      islandMod,
      svgDomMod,
      pressableMod,
      pressableSolidMod,
      buttonMod,
      buttonSolidMod,
      textInputMod,
      textInputSolidMod,
      fieldMod,
      fieldSolidMod,
      checkboxMod,
      checkboxSolidMod,
      switchMod,
      switchSolidMod,
      selectMod,
      selectSolidMod,
      segmentedMod,
      segmentedSolidMod,
      disclosureMod,
      disclosureSolidMod,
      tagMod,
      tagSolidMod,
      keycapMod,
      keycapSolidMod,
      meterMod,
      meterSolidMod,
      emptyStateMod,
      emptyStateSolidMod,
      sectionHeadingMod,
      sectionHeadingSolidMod,
      copyButtonMod,
      copyButtonSolidMod,
      noticeMod,
      noticeSolidMod,
    ] = await Promise.all([
      import(urls.island),
      import(urls.svgDom),
      import(urls.pressable),
      import(urls.pressableSolid),
      import(urls.button),
      import(urls.buttonSolid),
      import(urls.textInput),
      import(urls.textInputSolid),
      import(urls.field),
      import(urls.fieldSolid),
      import(urls.checkbox),
      import(urls.checkboxSolid),
      import(urls.switchMod),
      import(urls.switchSolid),
      import(urls.select),
      import(urls.selectSolid),
      import(urls.segmented),
      import(urls.segmentedSolid),
      import(urls.disclosure),
      import(urls.disclosureSolid),
      import(urls.tag),
      import(urls.tagSolid),
      import(urls.keycap),
      import(urls.keycapSolid),
      import(urls.meter),
      import(urls.meterSolid),
      import(urls.emptyState),
      import(urls.emptyStateSolid),
      import(urls.sectionHeading),
      import(urls.sectionHeadingSolid),
      import(urls.copyButton),
      import(urls.copyButtonSolid),
      import(urls.notice),
      import(urls.noticeSolid),
    ]);

    const modules: LoadedParityModules = {
      mountIsland: islandMod.mountIsland,
      createLineIcon: svgDomMod.createLineIcon,
      CLOSE_ICON_PATH: svgDomMod.CLOSE_ICON_PATH,
      createPressable: pressableMod.createPressable,
      Pressable: pressableSolidMod.Pressable,
      button: buttonMod.button,
      linkButton: buttonMod.linkButton,
      outlineIconButton: buttonMod.outlineIconButton,
      Button: buttonSolidMod.Button,
      LinkButton: buttonSolidMod.LinkButton,
      OutlineIconButton: buttonSolidMod.OutlineIconButton,
      textInput: textInputMod.textInput,
      textArea: textInputMod.textArea,
      TextInput: textInputSolidMod.TextInput,
      TextArea: textInputSolidMod.TextArea,
      field: fieldMod.field,
      Field: fieldSolidMod.Field,
      checkbox: checkboxMod.checkbox,
      radio: checkboxMod.radio,
      Checkbox: checkboxSolidMod.Checkbox,
      Radio: checkboxSolidMod.Radio,
      switchInput: switchMod.switchInput,
      Switch: switchSolidMod.Switch,
      select: selectMod.select,
      Select: selectSolidMod.Select,
      segmented: segmentedMod.segmented,
      Segmented: segmentedSolidMod.Segmented,
      disclosure: disclosureMod.disclosure,
      detailsBlock: disclosureMod.detailsBlock,
      Disclosure: disclosureSolidMod.Disclosure,
      DetailsBlock: disclosureSolidMod.DetailsBlock,
      tag: tagMod.tag,
      Tag: tagSolidMod.Tag,
      keycap: keycapMod.keycap,
      keyChord: keycapMod.keyChord,
      Keycap: keycapSolidMod.Keycap,
      KeyChord: keycapSolidMod.KeyChord,
      meter: meterMod.meter,
      Meter: meterSolidMod.Meter,
      emptyState: emptyStateMod.emptyState,
      EmptyState: emptyStateSolidMod.EmptyState,
      sectionHeading: sectionHeadingMod.sectionHeading,
      SectionHeading: sectionHeadingSolidMod.SectionHeading,
      copyButton: copyButtonMod.copyButton,
      CopyButton: copyButtonSolidMod.CopyButton,
      createNotice: noticeMod.createNotice,
      Notice: noticeSolidMod.Notice,
    };

    const normalizeIdToken = (raw: string): string => raw
      .replace(/\bui-field-[A-Za-z0-9_-]+-(label|control|hint|error)\b/g, 'ui-field-N-$1')
      .replace(/\bui-checkbox-hint-[A-Za-z0-9_-]+\b/g, 'ui-checkbox-hint-N');

    const snapshotNode = (node: Node): unknown => {
      if (node.nodeType === Node.TEXT_NODE) {
        if ((node.textContent ?? '') === '') return null;
        return { text: node.textContent ?? '' };
      }
      if (node.nodeType === Node.COMMENT_NODE) return null;
      if (!(node instanceof Element)) return { nodeType: node.nodeType };

      const attributes: Record<string, string> = {};
      const sortedAttributes = [...node.attributes].sort((left, right) => left.name.localeCompare(right.name));
      for (const attribute of sortedAttributes) {
        if (attribute.name === 'style') continue;
        const normalizedValue = (attribute.name === 'id' || attribute.name === 'for' || attribute.name === 'aria-labelledby' || attribute.name === 'aria-describedby')
          ? normalizeIdToken(attribute.value)
          : attribute.value;
        attributes[attribute.name] = normalizedValue;
      }

      const props: Record<string, unknown> = {};
      if (node instanceof HTMLElement) {
        if (node.hidden) props.hidden = true;
        if (node.tabIndex !== -1 && node.hasAttribute('tabindex')) props.tabIndex = node.tabIndex;
        const meterValue = node.style.getPropertyValue('--meter-value');
        if (meterValue) props.meterValue = meterValue;
      }
      if (node instanceof HTMLButtonElement) {
        props.type = node.type;
        props.disabled = node.disabled;
      }
      if (node instanceof HTMLInputElement) {
        props.type = node.type;
        props.value = node.value;
        props.checked = node.checked;
        props.disabled = node.disabled;
        props.spellcheck = node.spellcheck;
      }
      if (node instanceof HTMLTextAreaElement) {
        props.value = node.value;
        props.rows = node.rows;
        props.disabled = node.disabled;
      }
      if (node instanceof HTMLSelectElement) {
        props.value = node.value;
        props.selectedIndex = node.selectedIndex;
        props.disabled = node.disabled;
      }
      if (node instanceof HTMLDetailsElement) {
        props.open = node.open;
      }

      const childSnapshots = [...node.childNodes]
        .map((child) => snapshotNode(child))
        .filter((entry) => entry !== null);

      return {
        tag: node.tagName.toLowerCase(),
        attributes,
        props,
        children: childSnapshots,
      };
    };

    const assertParity = (
      name: string,
      buildImperative: () => Element,
      renderSolid: () => unknown,
    ): string | null => {
      const imperativeHost = document.createElement('div');
      const solidHost = document.createElement('div');
      document.body.append(imperativeHost, solidHost);
      let dispose: (() => void) | null = null;
      try {
        const imperativeElement = buildImperative();
        imperativeHost.append(imperativeElement);
        dispose = modules.mountIsland(solidHost, () => renderSolid() as never);
        const solidElement = solidHost.firstElementChild;
        if (!solidElement) return `${name}: Solid component rendered no element`;
        const expected = JSON.stringify(snapshotNode(imperativeElement));
        const actual = JSON.stringify(snapshotNode(solidElement));
        if (expected !== actual) {
          return `${name}: DOM mismatch\n  expected: ${expected}\n  actual:   ${actual}`;
        }
        dispose();
        dispose = null;
        if (solidHost.firstElementChild !== null) {
          return `${name}: Solid island left DOM behind after dispose()`;
        }
        return null;
      } finally {
        if (dispose) dispose();
        imperativeHost.remove();
        solidHost.remove();
      }
    };

    const makeIcon = () => modules.createLineIcon(modules.CLOSE_ICON_PATH);

    const cases: readonly { name: string; buildImperative: () => Element; renderSolid: () => unknown }[] = [
      {
        name: 'pressable/basic',
        buildImperative: () => modules.createPressable('ui-chip', 'Run'),
        renderSolid: () => modules.Pressable({ class: 'ui-chip', text: 'Run' }),
      },
      {
        name: 'pressable/no-text',
        buildImperative: () => modules.createPressable('ui-row'),
        renderSolid: () => modules.Pressable({ class: 'ui-row' }),
      },
      {
        name: 'button/primary-shortcut',
        buildImperative: () => modules.button({ variant: 'primary', label: 'Save', size: 'large', textCase: 'sentence', action: 'save', shortcutKey: 'S' }),
        renderSolid: () => modules.Button({ variant: 'primary', label: 'Save', size: 'large', textCase: 'sentence', action: 'save', shortcutKey: 'S' }),
      },
      {
        name: 'button/icon-disabled-hidden',
        buildImperative: () => modules.button({ variant: 'icon', label: 'Close', icon: makeIcon(), size: 'small', disabled: true, hidden: true }),
        renderSolid: () => modules.Button({ variant: 'icon', label: 'Close', icon: makeIcon(), size: 'small', disabled: true, hidden: true }),
      },
      {
        name: 'button/pill',
        buildImperative: () => modules.button({ variant: 'secondary', label: 'Hooks', shape: 'pill', size: 'small' }),
        renderSolid: () => modules.Button({ variant: 'secondary', label: 'Hooks', shape: 'pill', size: 'small' }),
      },
      {
        name: 'button/link',
        buildImperative: () => modules.linkButton({ variant: 'secondary', label: 'Docs', href: 'https://example.com', size: 'small' }),
        renderSolid: () => modules.LinkButton({ variant: 'secondary', label: 'Docs', href: 'https://example.com', size: 'small' }),
      },
      {
        name: 'button/outline-icon-toggle',
        buildImperative: () => {
          const handle = modules.outlineIconButton({ label: 'Mute', icon: makeIcon(), states: ['idle', 'off'] });
          handle.setState('off');
          return handle.element;
        },
        renderSolid: () => modules.OutlineIconButton({ label: 'Mute', icon: makeIcon(), states: ['idle', 'off'], state: 'off' }),
      },
      {
        name: 'button/outline-icon-pill',
        buildImperative: () => modules.outlineIconButton({ label: 'Pin', icon: makeIcon(), states: ['idle', 'pressed'], shape: 'pill' }).element,
        renderSolid: () => modules.OutlineIconButton({ label: 'Pin', icon: makeIcon(), states: ['idle', 'pressed'], shape: 'pill' }),
      },
      {
        name: 'text-input/default',
        buildImperative: () => modules.textInput({ id: 'host-in', value: 'localhost', placeholder: 'Host', label: 'Host name', size: 'small' }),
        renderSolid: () => modules.TextInput({ id: 'host-in', value: 'localhost', placeholder: 'Host', label: 'Host name', size: 'small' }),
      },
      {
        name: 'text-input/password',
        buildImperative: () => modules.textInput({ type: 'password', value: 'secret', disabled: true, spellcheck: true }),
        renderSolid: () => modules.TextInput({ type: 'password', value: 'secret', disabled: true, spellcheck: true }),
      },
      {
        name: 'text-input/textarea',
        buildImperative: () => modules.textArea({ rows: 5, value: 'notes', placeholder: 'Write', labelledBy: 'notes-lbl' }),
        renderSolid: () => modules.TextArea({ rows: 5, value: 'notes', placeholder: 'Write', labelledBy: 'notes-lbl' }),
      },
      {
        name: 'field/labelable-with-error',
        buildImperative: () => {
          const input = modules.textInput({ placeholder: 'Name' });
          const created = modules.field({ label: 'Project', control: input, hint: 'Short name', layout: 'inline' });
          created.setError('Required');
          return created.element;
        },
        renderSolid: () => modules.Field({
          label: 'Project',
          control: modules.textInput({ placeholder: 'Name' }),
          hint: 'Short name',
          error: 'Required',
          layout: 'inline',
        }),
      },
      {
        name: 'field/non-labelable-group',
        buildImperative: () => {
          const box = document.createElement('div');
          box.textContent = 'Custom';
          return modules.field({ label: 'Mode', control: box, layout: 'grid' }).element;
        },
        renderSolid: () => {
          const box = document.createElement('div');
          box.textContent = 'Custom';
          return modules.Field({ label: 'Mode', control: box, layout: 'grid' });
        },
      },
      {
        name: 'checkbox/checked-with-hint',
        buildImperative: () => modules.checkbox({ label: 'Enable alerts', checked: true, hint: 'Browser notifications', accessibleName: 'Alerts toggle' }).element,
        renderSolid: () => modules.Checkbox({ label: 'Enable alerts', checked: true, hint: 'Browser notifications', accessibleName: 'Alerts toggle' }),
      },
      {
        name: 'checkbox/radio-disabled',
        buildImperative: () => modules.radio({ label: 'Compact', name: 'density', value: 'compact', disabled: true }).element,
        renderSolid: () => modules.Radio({ label: 'Compact', name: 'density', value: 'compact', disabled: true }),
      },
      {
        name: 'switch/labelled',
        buildImperative: () => modules.switchInput({ label: 'Auto-resume', checked: true, onChange: () => {} }),
        renderSolid: () => modules.Switch({ label: 'Auto-resume', checked: true, onChange: () => {} }),
      },
      {
        name: 'switch/labelledby-disabled',
        buildImperative: () => modules.switchInput({ labelledBy: 'mute-lbl', checked: false, disabled: true, onChange: () => {} }),
        renderSolid: () => modules.Switch({ labelledBy: 'mute-lbl', checked: false, disabled: true, onChange: () => {} }),
      },
      {
        name: 'select/selected-small',
        buildImperative: () => modules.select({
          options: [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }],
          value: 'b',
          size: 'small',
          id: 'mode-sel',
          label: 'Mode',
        }).element,
        renderSolid: () => modules.Select({
          options: [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }],
          value: 'b',
          size: 'small',
          id: 'mode-sel',
          label: 'Mode',
        }),
      },
      {
        name: 'select/missing-blank-disabled',
        buildImperative: () => modules.select({
          options: [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }],
          value: 'missing',
          missingValue: 'blank',
          labelledBy: 'mode-lbl',
          disabled: true,
        }).element,
        renderSolid: () => modules.Select({
          options: [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }],
          value: 'missing',
          missingValue: 'blank',
          labelledBy: 'mode-lbl',
          disabled: true,
        }),
      },
      {
        name: 'segmented/with-icon-fill',
        buildImperative: () => modules.segmented({
          label: 'Layout',
          options: [
            { value: 'grid', label: 'Grid', icon: makeIcon() },
            { value: 'list', label: 'List' },
          ],
          value: 'list',
          width: 'fill',
          size: 'small',
          onChange: () => {},
        }).element,
        renderSolid: () => modules.Segmented({
          label: 'Layout',
          options: [
            { value: 'grid', label: 'Grid', icon: makeIcon() },
            { value: 'list', label: 'List' },
          ],
          value: 'list',
          width: 'fill',
          size: 'small',
          onChange: () => {},
        }),
      },
      {
        name: 'disclosure/closed-lazy',
        buildImperative: () => modules.disclosure({
          summary: 'Advanced',
          marker: 'chevron',
          body: () => {
            const paragraph = document.createElement('p');
            paragraph.textContent = 'Lazy body';
            return paragraph;
          },
        }).element,
        renderSolid: () => modules.Disclosure({
          summary: 'Advanced',
          marker: 'chevron',
          body: () => {
            const paragraph = document.createElement('p');
            paragraph.textContent = 'Lazy body';
            return paragraph;
          },
        }),
      },
      {
        name: 'disclosure/open-lazy',
        buildImperative: () => modules.disclosure({
          summary: 'Diagnostics',
          open: true,
          body: () => {
            const paragraph = document.createElement('p');
            paragraph.textContent = 'Loaded';
            return paragraph;
          },
        }).element,
        renderSolid: () => modules.Disclosure({
          summary: 'Diagnostics',
          open: true,
          body: () => {
            const paragraph = document.createElement('p');
            paragraph.textContent = 'Loaded';
            return paragraph;
          },
        }),
      },
      {
        name: 'disclosure/classes',
        buildImperative: () => modules.disclosure({
          summary: 'Sources',
          marker: 'chevron',
          open: true,
          class: 'packs-sources',
          summaryClass: 'packs-sources-summary',
          bodyClass: 'packs-sources-body',
          body: 'Two sources',
        }).element,
        renderSolid: () => modules.Disclosure({
          summary: 'Sources',
          marker: 'chevron',
          open: true,
          class: 'packs-sources',
          summaryClass: 'packs-sources-summary',
          bodyClass: 'packs-sources-body',
          body: 'Two sources',
        }),
      },
      {
        name: 'disclosure/details-block',
        buildImperative: () => modules.detailsBlock('Error: connection refused'),
        renderSolid: () => modules.DetailsBlock({ text: 'Error: connection refused' }),
      },
      {
        name: 'tag/default',
        buildImperative: () => modules.tag({ text: 'Draft' }),
        renderSolid: () => modules.Tag({ text: 'Draft' }),
      },
      {
        name: 'tag/pill-warning',
        buildImperative: () => modules.tag({ text: 'Stale', tone: 'warning', shape: 'pill' }),
        renderSolid: () => modules.Tag({ text: 'Stale', tone: 'warning', shape: 'pill' }),
      },
      {
        name: 'keycap/neutral',
        buildImperative: () => modules.keycap('Esc'),
        renderSolid: () => modules.Keycap({ text: 'Esc' }),
      },
      {
        name: 'keycap/accent',
        buildImperative: () => modules.keycap('K', { tone: 'accent' }),
        renderSolid: () => modules.Keycap({ text: 'K', tone: 'accent' }),
      },
      {
        name: 'keycap/chord',
        buildImperative: () => modules.keyChord(['Cmd', 'Shift', 'K']),
        renderSolid: () => modules.KeyChord({ keys: ['Cmd', 'Shift', 'K'] }),
      },
      {
        name: 'meter/decorative',
        buildImperative: () => modules.meter({ value: 0.35 }).element,
        renderSolid: () => modules.Meter({ value: 0.35 }),
      },
      {
        name: 'meter/labelled-clamped',
        buildImperative: () => modules.meter({
          value: 1.4,
          label: 'Context window',
          valueText: '100% full',
          tone: 'waiting',
          thickness: 'thick',
        }).element,
        renderSolid: () => modules.Meter({
          value: 1.4,
          label: 'Context window',
          valueText: '100% full',
          tone: 'waiting',
          thickness: 'thick',
        }),
      },
      {
        name: 'empty-state/text-only',
        buildImperative: () => modules.emptyState({ text: 'No sessions yet.' }),
        renderSolid: () => modules.EmptyState({ text: 'No sessions yet.' }),
      },
      {
        name: 'empty-state/boxed-with-action',
        buildImperative: () => modules.emptyState({
          title: 'Nothing running',
          text: 'Start a session to begin.',
          variant: 'boxed',
          actions: [modules.button({ variant: 'primary', label: 'New session' })],
        }),
        renderSolid: () => modules.EmptyState({
          title: 'Nothing running',
          text: 'Start a session to begin.',
          variant: 'boxed',
          actions: [modules.button({ variant: 'primary', label: 'New session' })],
        }),
      },
      {
        name: 'section-heading/h2-with-count-hint-actions',
        buildImperative: () => modules.sectionHeading({
          title: 'Sessions',
          level: 2,
          count: 3,
          tone: 'strong',
          hint: 'Active',
          actions: [modules.button({ variant: 'quiet', size: 'small', label: 'Refresh' })],
        }).element,
        renderSolid: () => modules.SectionHeading({
          title: 'Sessions',
          level: 2,
          count: 3,
          tone: 'strong',
          hint: 'Active',
          actions: [modules.button({ variant: 'quiet', size: 'small', label: 'Refresh' })],
        }),
      },
      {
        name: 'section-heading/none-empty-count',
        buildImperative: () => modules.sectionHeading({
          title: 'Other',
          level: 'none',
        }).element,
        renderSolid: () => modules.SectionHeading({
          title: 'Other',
          level: 'none',
        }),
      },
      {
        name: 'copy-button/default',
        buildImperative: () => modules.copyButton({
          text: () => 'npm test',
          label: 'Copy command',
          accessibleLabel: 'Copy test command',
          action: 'copy-cmd',
          variant: 'quiet',
          size: 'small',
        }).element,
        renderSolid: () => modules.CopyButton({
          text: () => 'npm test',
          label: 'Copy command',
          accessibleLabel: 'Copy test command',
          action: 'copy-cmd',
          variant: 'quiet',
          size: 'small',
        }),
      },
      {
        name: 'notice/hidden',
        buildImperative: () => modules.createNotice({
          id: 'update-notice',
          dismissLabel: 'Dismiss',
          onDismiss: () => {},
        }).element,
        renderSolid: () => modules.Notice({
          id: 'update-notice',
          dismissLabel: 'Dismiss',
          onDismiss: () => {},
        }),
      },
      {
        name: 'notice/shown-with-command-and-meta',
        buildImperative: () => {
          const noticeHandle = modules.createNotice({
            id: 'update-notice',
            dismissLabel: 'Dismiss',
            onDismiss: () => {},
          });
          noticeHandle.show({
            text: 'Update available',
            tone: 'warning',
            actions: [modules.button({ variant: 'secondary', size: 'small', label: 'Reload' })],
            command: 'npm i -g glimmervoid',
            meta: 'v0.67.0',
          });
          return noticeHandle.element;
        },
        renderSolid: () => modules.Notice({
          id: 'update-notice',
          dismissLabel: 'Dismiss',
          onDismiss: () => {},
          shown: true,
          text: 'Update available',
          tone: 'warning',
          actions: [modules.button({ variant: 'secondary', size: 'small', label: 'Reload' })],
          command: 'npm i -g glimmervoid',
          meta: 'v0.67.0',
        }),
      },
    ];

    for (const parityCase of cases) {
      const failure = assertParity(parityCase.name, parityCase.buildImperative, parityCase.renderSolid);
      if (failure) return { ok: false, detail: failure };
    }

    const styledDisclosure = modules.disclosure({
      summary: 'Sources',
      class: 'packs-sources',
      summaryClass: 'packs-sources-summary',
      bodyClass: 'packs-sources-body',
    });
    const disclosureClassNames = [styledDisclosure.element.className, styledDisclosure.summary.className, styledDisclosure.body.className];
    const expectedDisclosureClassNames = ['ui-disclosure packs-sources', 'ui-disclosure-summary packs-sources-summary', 'ui-disclosure-body packs-sources-body'];
    if (JSON.stringify(disclosureClassNames) !== JSON.stringify(expectedDisclosureClassNames)) {
      return { ok: false, detail: `disclosure/classes: expected ${JSON.stringify(expectedDisclosureClassNames)}, got ${JSON.stringify(disclosureClassNames)}` };
    }

    const fixedValueFailure = (() => {
      const docsLink = modules.linkButton({ variant: 'secondary', label: 'Docs', href: 'https://example.com', size: 'small' });
      if (docsLink.tagName !== 'A' || docsLink.getAttribute('target') !== '_blank' || docsLink.getAttribute('rel') !== 'noopener') {
        return `button/link: a link button opens in a new tab without the opener, got ${docsLink.outerHTML}`;
      }
      const passwordManagerOptOut: Record<string, string> = { autocomplete: 'off', 'data-bwignore': '', 'data-1p-ignore': '', 'data-lpignore': 'true', 'data-form-type': 'other' };
      const hostField = modules.textInput({ id: 'host-in', value: 'localhost', placeholder: 'Host', label: 'Host name', size: 'small' });
      for (const [attributeName, expectedValue] of Object.entries(passwordManagerOptOut)) {
        if (hostField.getAttribute(attributeName) !== expectedValue) return `text-input/default: password managers skip a plain text field (${attributeName}="${expectedValue}"), got ${hostField.outerHTML}`;
      }
      const secretField = modules.textInput({ type: 'password', value: 'secret', disabled: true, spellcheck: true });
      if (secretField.getAttribute('autocomplete') !== 'off') return `text-input/password: expected autocomplete="off", got ${secretField.outerHTML}`;
      for (const attributeName of Object.keys(passwordManagerOptOut).filter((name) => name.startsWith('data-'))) {
        if (secretField.hasAttribute(attributeName)) return `text-input/password: password managers may fill a password field, but it carries ${attributeName}`;
      }
      const notesField = modules.textArea({ rows: 5, value: 'notes', placeholder: 'Write', labelledBy: 'notes-lbl' });
      if (notesField.getAttribute('autocomplete') !== 'off') return `text-input/textarea: expected autocomplete="off", got ${notesField.outerHTML}`;
      const unknownLoadMeter = modules.meter({ value: Number.NaN, label: 'Context window' }).element;
      if (unknownLoadMeter.getAttribute('aria-valuenow') !== '0' || unknownLoadMeter.style.getPropertyValue('--meter-value') !== '0') {
        return `meter/not-a-number: an unknown value shows an empty meter, got ${unknownLoadMeter.outerHTML}`;
      }
      return null;
    })();
    if (fixedValueFailure) return { ok: false, detail: fixedValueFailure };

    const tipReportFailure = await (async () => {
      const sentFrameTexts: string[] = [];
      const sendWithoutRecording = WebSocket.prototype.send;
      WebSocket.prototype.send = function recordSentFrame(frame) {
        if (typeof frame === 'string') sentFrameTexts.push(frame);
        sendWithoutRecording.call(this, frame);
      };
      const runMarker = `parity-${Date.now()}`;
      const updateNotice = modules.createNotice({ id: 'update-notice', dismissLabel: 'Dismiss', onDismiss: () => {} });
      const tipNotice = modules.createNotice({ id: 'your-day-notice', dismissLabel: 'Dismiss', onDismiss: () => {}, isTip: true });
      document.body.append(updateNotice.element, tipNotice.element);
      try {
        updateNotice.show({ text: `Update ${runMarker}` });
        tipNotice.show({ text: `Tip ${runMarker}` });
        await new Promise((resolve) => setTimeout(resolve, 200));
        if (!sentFrameTexts.some((frameText) => frameText.includes(`Update ${runMarker}`))) return 'notice/report: a shown notice sent no report, so the tip check proves nothing';
        if (sentFrameTexts.some((frameText) => frameText.includes(`Tip ${runMarker}`))) return 'notice/tip: a shown tip was reported to the server';
        return null;
      } finally {
        WebSocket.prototype.send = sendWithoutRecording;
        updateNotice.element.remove();
        tipNotice.element.remove();
      }
    })();
    if (tipReportFailure) return { ok: false, detail: tipReportFailure };

    const pressKeysOn = (field: HTMLInputElement | HTMLTextAreaElement, entries: string[]): string[] => {
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', shiftKey: true, bubbles: true, cancelable: true }));
      return entries;
    };
    const textFieldKeydownCases = [
      {
        name: 'text-input/keydown',
        buildImperative: () => modules.textInput({ value: 'draft', label: 'Rename' }),
        renderSolid: (onKeyDown: (event: KeyboardEvent) => void) => modules.TextInput({ value: 'draft', label: 'Rename', onKeyDown }),
      },
      {
        name: 'text-input/textarea-keydown',
        buildImperative: () => modules.textArea({ value: 'notes', label: 'Notes' }),
        renderSolid: (onKeyDown: (event: KeyboardEvent) => void) => modules.TextArea({ value: 'notes', label: 'Notes', onKeyDown }),
      },
    ];
    for (const keydownCase of textFieldKeydownCases) {
      const imperativeEntries: string[] = [];
      const solidEntries: string[] = [];
      const recordInto = (entries: string[]) => (event: Event) => {
        if (!(event instanceof KeyboardEvent)) return;
        entries.push(`${event.key}:${event.isComposing}:${event.shiftKey}`);
      };
      let imperativeField: HTMLInputElement | HTMLTextAreaElement | null = null;
      const failure = assertParity(
        keydownCase.name,
        () => {
          const field = keydownCase.buildImperative();
          field.addEventListener('keydown', recordInto(imperativeEntries));
          imperativeField = field;
          return field;
        },
        () => keydownCase.renderSolid(() => {}),
      );
      if (failure) return { ok: false, detail: failure };
      const solidHost = document.createElement('div');
      document.body.append(solidHost);
      const dispose = modules.mountIsland(solidHost, () => keydownCase.renderSolid(recordInto(solidEntries)) as never);
      const solidField = solidHost.querySelector<HTMLInputElement | HTMLTextAreaElement>('input, textarea');
      const solidResult = solidField ? pressKeysOn(solidField, solidEntries) : [];
      dispose();
      solidHost.remove();
      const imperativeResult = imperativeField ? pressKeysOn(imperativeField, imperativeEntries) : [];
      const expectedEntries = ['Enter:false:false', 'Enter:true:false', 'Escape:false:true'];
      if (JSON.stringify(solidResult) !== JSON.stringify(expectedEntries) || JSON.stringify(imperativeResult) !== JSON.stringify(expectedEntries)) {
        return { ok: false, detail: `${keydownCase.name}: keydown mismatch\n  imperative: ${JSON.stringify(imperativeResult)}\n  solid:      ${JSON.stringify(solidResult)}` };
      }
    }

    return { ok: true, detail: `${cases.length} UI primitive parity cases and ${textFieldKeydownCases.length} keydown checks matched` };
  }, MODULE_URLS);

  if (!staticResult.ok) return staticResult;
  const popupMenuResult = await verifyPopupMenuBehavior(page);
  if (!popupMenuResult.ok) return popupMenuResult;
  return { ok: true, detail: `${staticResult.detail}; ${popupMenuResult.detail}` };
}

async function verifyPopupMenuBehavior(page: Page): Promise<UiPrimitivesParityResult> {
  const setupError = await page.evaluate(async (urls: { pressable: string; popupMenu: string }) => {
    const [pressableMod, popupMenuMod] = await Promise.all([
      import(urls.pressable),
      import(urls.popupMenu),
    ]);

    const mountRoot = document.createElement('div');
    mountRoot.id = 'popup-menu-parity-host';
    mountRoot.style.position = 'fixed';
    mountRoot.style.bottom = '80px';
    mountRoot.style.left = '16px';
    mountRoot.style.zIndex = '9999';
    mountRoot.style.display = 'flex';
    mountRoot.style.gap = '24px';
    document.body.append(mountRoot);

    const outsideButton = document.createElement('button');
    outsideButton.id = 'popup-menu-outside';
    outsideButton.type = 'button';
    outsideButton.textContent = 'Outside';
    outsideButton.style.position = 'fixed';
    outsideButton.style.bottom = '16px';
    outsideButton.style.right = '16px';
    outsideButton.style.zIndex = '9999';
    mountRoot.append(outsideButton);

    const labels = ['Alpha', 'Beta', 'Restart', 'Remove', 'Snooze'];
    const imperativeHost = document.createElement('div');
    imperativeHost.id = 'popup-menu-imperative-host';
    imperativeHost.className = 'session-overflow';
    const imperativeTrigger = pressableMod.createPressable('ui-button', 'Imperative menu');
    imperativeTrigger.dataset.action = 'imperative-popup-trigger';
    const imperativeMenu = document.createElement('div');
    imperativeMenu.id = 'imperative-popup-menu-panel';
    const imperativeController = new AbortController();
    const disabledItem = popupMenuMod.buildMenuItem('Readonly', 'visible');
    disabledItem.disabled = true;
    imperativeMenu.append(disabledItem);
    for (const label of labels) {
      const item = popupMenuMod.buildMenuItem(label, 'visible', {
        tone: label === 'Remove' ? 'danger' : label === 'Restart' ? 'warning' : 'neutral',
      });
      imperativeMenu.append(item);
    }
    imperativeHost.append(imperativeTrigger, imperativeMenu);
    mountRoot.append(imperativeHost);
    popupMenuMod.popupMenu({
      trigger: imperativeTrigger,
      menu: imperativeMenu,
      signal: imperativeController.signal,
    });

    mountRoot.addEventListener('popup-menu-cleanup', () => {
      imperativeController.abort();
      mountRoot.remove();
    }, { once: true });
    return null;
  }, {
    pressable: MODULE_URLS.pressable,
    popupMenu: MODULE_URLS.popupMenu,
  });

  if (setupError) return { ok: false, detail: setupError };

  try {
    const readMenuSnapshot = async (triggerSelector: string, menuSelector: string) => page.evaluate(([tSel, mSel]) => {
      const trigger = document.querySelector<HTMLElement>(tSel);
      const menu = document.querySelector<HTMLElement>(mSel);
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      return {
        expanded: trigger?.getAttribute('aria-expanded') ?? null,
        hidden: menu?.hidden ?? null,
        dataState: menu?.dataset.state ?? null,
        popoverOpen: menu ? menu.matches(':popover-open') : false,
        activeText: active?.textContent?.trim() ?? null,
        activeIsTrigger: active === trigger,
        activeId: active?.id ?? null,
      };
    }, [triggerSelector, menuSelector]);

    const impTrigger = 'button[data-action="imperative-popup-trigger"]';
    const impMenu = '#imperative-popup-menu-panel';

    await page.locator(impTrigger).click();
    await page.keyboard.press('r');
    let snap = await readMenuSnapshot(impTrigger, impMenu);
    if (snap.hidden || snap.activeText !== 'Restart') {
      return { ok: false, detail: `popupMenu click-open trigger typeahead (skipping disabled Readonly) failed: ${JSON.stringify(snap)}` };
    }
    await page.keyboard.press('Escape');

    await page.locator(impTrigger).focus();
    await page.keyboard.press('ArrowDown');
    snap = await readMenuSnapshot(impTrigger, impMenu);
    if (snap.hidden || snap.expanded !== 'true' || snap.dataState !== 'open' || snap.activeText !== 'Alpha') {
      return { ok: false, detail: `popupMenu ArrowDown open failed: ${JSON.stringify(snap)}` };
    }

    await page.keyboard.press('End');
    snap = await readMenuSnapshot(impTrigger, impMenu);
    if (snap.activeText !== 'Snooze') return { ok: false, detail: `popupMenu End failed: ${JSON.stringify(snap)}` };

    await page.keyboard.press('Home');
    snap = await readMenuSnapshot(impTrigger, impMenu);
    if (snap.activeText !== 'Alpha') return { ok: false, detail: `popupMenu Home failed: ${JSON.stringify(snap)}` };

    await page.keyboard.press('r');
    snap = await readMenuSnapshot(impTrigger, impMenu);
    if (snap.activeText !== 'Restart') return { ok: false, detail: `popupMenu typeahead r failed: ${JSON.stringify(snap)}` };

    await page.keyboard.press('r');
    snap = await readMenuSnapshot(impTrigger, impMenu);
    if (snap.activeText !== 'Remove') return { ok: false, detail: `popupMenu typeahead repeat r failed: ${JSON.stringify(snap)}` };

    await page.keyboard.press('Escape');
    snap = await readMenuSnapshot(impTrigger, impMenu);
    if (!snap.hidden || !snap.activeIsTrigger) {
      return { ok: false, detail: `popupMenu Escape dismiss + focus return failed: ${JSON.stringify(snap)}` };
    }

    await page.locator(impTrigger).click();
    await page.locator('#popup-menu-outside').click();
    snap = await readMenuSnapshot(impTrigger, impMenu);
    if (!snap.hidden) {
      return { ok: false, detail: `popupMenu light dismiss failed: ${JSON.stringify(snap)}` };
    }

    return { ok: true, detail: 'popupMenu keyboard, typeahead, Escape, and light dismiss passed' };
  } finally {
    await page.evaluate(() => {
      document.getElementById('popup-menu-parity-host')?.dispatchEvent(new Event('popup-menu-cleanup'));
    });
  }
}

async function mountActionMenu(page: Page): Promise<void> {
  await page.evaluate(async (urls: { island: string; actionMenu: string; storeSignal: string }) => {
    const [islandMod, actionMenuMod, storeSignalMod] = await Promise.all([
      import(urls.island),
      import(urls.actionMenu),
      import(urls.storeSignal),
    ]);
    const host = document.createElement('div');
    host.id = 'action-menu-parity-host';
    host.style.cssText = 'position: fixed; top: 120px; left: 240px; z-index: 9999;';
    document.body.append(host);
    const chosenActions: string[] = [];
    const rowsOf = (edit: Record<string, Record<string, unknown> | null>) => [
      { label: 'Chat view', action: 'parity-chat', checked: true },
      { label: 'Question manager', action: 'parity-manager', checked: false },
      { label: 'Pull requests', action: 'parity-prs', opensDialog: true },
      { label: 'Remove session', action: 'parity-remove', tone: 'danger', separatorBefore: true },
    ].flatMap((row) => (edit[row.action] === null ? [] : [{ ...row, ...edit[row.action], onSelect: () => { chosenActions.push(row.action); } }]));
    const items = storeSignalMod.createSyncedSignal(rowsOf({}));
    const isOpen = storeSignalMod.createSyncedSignal(false);
    const dispose = islandMod.mountIsland(host, () => actionMenuMod.ActionMenu({
      label: 'Parity actions',
      action: 'parity-action-menu',
      menuClass: 'popup-menu',
      itemClass: 'popup-menu-item',
      get items() { return items.read(); },
      get open() { return isOpen.read(); },
      onOpenChange: (shouldOpen: boolean) => isOpen.update(shouldOpen),
    }));
    host.addEventListener('action-menu-push', (event) => items.update(rowsOf(event instanceof CustomEvent ? event.detail : {})));
    host.addEventListener('action-menu-cleanup', () => { dispose(); host.remove(); }, { once: true });
    Reflect.set(host, 'chosenActions', chosenActions);
  }, { island: MODULE_URLS.island, actionMenu: MODULE_URLS.actionMenu, storeSignal: MODULE_URLS.storeSignal });
}

async function verifyActionMenuBehavior(page: Page): Promise<UiPrimitivesParityResult> {
  const explainFailure = await startMenuRecord(page);
  await mountActionMenu(page);

  const host = page.locator('#action-menu-parity-host');
  const trigger = host.locator('[data-action="parity-action-menu"]');
  const rowOf = (action: string) => host.locator(`[data-action="${action}"]`);
  const focusedAction = () => page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.dataset.action ?? document.activeElement.getAttribute('role') ?? document.activeElement.tagName : 'none'));
  const push = (edit: Record<string, Record<string, unknown> | null>) => host.evaluate((element, detail) => { element.dispatchEvent(new CustomEvent('action-menu-push', { detail })); }, edit);
  const isWithinASecond = async (read: () => Promise<boolean>) => {
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline) {
      if (await read()) return true;
      await page.evaluate(() => new Promise(requestAnimationFrame));
    }
    return read();
  };
  const isFocusOn = (action: string) => isWithinASecond(async () => await focusedAction() === action);
  const open = async () => {
    await push({});
    await trigger.focus();
    await page.keyboard.press('Enter');
    return doesFocusSettleOn(page, 'parity-chat', 1000);
  };
  const isClosedByEscape = async () => {
    await page.keyboard.press('Escape');
    await host.getByRole('menu').waitFor({ state: 'detached' });
    return isFocusOn('parity-action-menu');
  };
  const failure = async (detail: string): Promise<UiPrimitivesParityResult> => ({ ok: false, detail: await explainFailure(`ActionMenu ${detail}`) });

  try {
    if (!await open()) return await failure(`opens with the focus on ${await focusedAction()}`);
    const marks = await host.getByRole('menu').evaluate((menu) => [...menu.querySelectorAll('[role^="menuitem"], [role="separator"]')].map((row) => [row.getAttribute('role'), row.getAttribute('aria-checked'), row.getAttribute('aria-haspopup')].join(' ')));
    const expectedMarks = ['menuitemcheckbox true ', 'menuitemcheckbox false ', 'menuitem  dialog', 'separator  ', 'menuitem  '];
    if (marks.join('|') !== expectedMarks.join('|')) return await failure(`rows carry ${JSON.stringify(marks)}`);

    await rowOf('parity-prs').focus();
    await page.keyboard.press('ArrowDown');
    if (!await isFocusOn('parity-remove')) return await failure(`ArrowDown does not skip the separator: ${await focusedAction()}`);
    await page.keyboard.press('ArrowUp');
    if (!await isFocusOn('parity-prs')) return await failure(`ArrowUp does not skip the separator: ${await focusedAction()}`);

    await rowOf('parity-manager').focus();
    await push({ 'parity-manager': { label: 'Manager on', checked: true, tone: 'warning' } });
    const isRowRepainted = await isWithinASecond(() => rowOf('parity-manager').evaluate((row) => row.textContent === 'Manager on' && row.getAttribute('aria-checked') === 'true' && row.dataset.tone === 'warning'));
    if (!isRowRepainted) return await failure('does not show a pushed label, tone and checked state');
    if (await focusedAction() !== 'parity-manager') return await failure(`loses the focused row to a push: ${await focusedAction()}`);
    if (!await isClosedByEscape()) return await failure(`Escape after a push left the focus on ${await focusedAction()}`);

    for (const [removedAction, reachableActions] of [['parity-chat', ['parity-manager', 'parity-prs', 'parity-remove']], ['parity-prs', ['parity-chat', 'parity-manager', 'parity-remove']], ['parity-remove', ['parity-chat', 'parity-manager', 'parity-prs']]] as const) {
      if (!await open()) return await failure(`reopens with the focus on ${await focusedAction()}`);
      await rowOf(removedAction).focus();
      await push({ [removedAction]: null });
      await rowOf(removedAction).waitFor({ state: 'detached' });
      const isFocusInMenu = await isWithinASecond(() => host.getByRole('menu').evaluate((menu) => menu.contains(document.activeElement)));
      if (!isFocusInMenu) return await failure(`loses the focus when ${removedAction} leaves under it: ${await focusedAction()}`);
      const actionBeforeArrow = await focusedAction();
      await page.keyboard.press('ArrowDown');
      const isArrowAlive = await isWithinASecond(async () => { const focused = await focusedAction(); return reachableActions.some((action) => action === focused && action !== actionBeforeArrow); });
      if (!isArrowAlive) return await failure(`arrows are dead after ${removedAction} leaves: ${await focusedAction()}`);
      if (!await isClosedByEscape()) return await failure(`Escape after ${removedAction} left put the focus on ${await focusedAction()}`);
    }

    for (const action of ['parity-chat', 'parity-manager']) {
      for (const press of ['click', 'Enter', ' ']) {
        if (!await open()) return await failure(`reopens with the focus on ${await focusedAction()}`);
        if (press === 'click') await rowOf(action).click();
        if (press !== 'click') {
          await rowOf(action).focus();
          await page.keyboard.press(press);
        }
        await host.getByRole('menu').waitFor({ state: 'detached' });
        const isChosenOnce = await isWithinASecond(() => host.evaluate((element, expected) => {
          const chosen: unknown = Reflect.get(element, 'chosenActions');
          return Array.isArray(chosen) && chosen.join() === expected;
        }, action));
        if (!isChosenOnce) return await failure(`${action} by ${press} did not run its action once`);
        if (!await isWithinASecond(async () => await focusedAction() === 'parity-action-menu')) return await failure(`${action} by ${press} left the focus on ${await focusedAction()}`);
        await host.evaluate((element) => { const chosen: unknown = Reflect.get(element, 'chosenActions'); if (Array.isArray(chosen)) chosen.length = 0; });
      }
    }
    await host.dispatchEvent('action-menu-cleanup');
    await mountActionMenu(page);
    if (!await open()) return await failure(`opens after a remount with the focus on ${await focusedAction()}`);
    await push({ 'parity-prs': { label: 'Rename session' } });
    const isRenamed = await isWithinASecond(() => rowOf('parity-prs').evaluate((row) => row.textContent === 'Rename session'));
    if (!isRenamed) return await failure('does not show a pushed label before typing');
    await page.keyboard.type('ren');
    if (!await isFocusOn('parity-prs')) return await failure(`typing ren left the focus on ${await focusedAction()}`);
    if (!await isClosedByEscape()) return await failure(`Escape after typing left the focus on ${await focusedAction()}`);
    return { ok: true, detail: 'ActionMenu rows, pushes while open, focus, presses and typing passed' };
  } catch (error) {
    throw new Error(await explainFailure(error), { cause: error });
  } finally {
    await host.dispatchEvent('action-menu-cleanup');
  }
}

async function verifyPressableSpanBehavior(page: Page): Promise<UiPrimitivesParityResult> {
  await page.evaluate(async (urls: { island: string; pressableSpan: string }) => {
    const [islandMod, pressableSpanMod] = await Promise.all([import(urls.island), import(urls.pressableSpan)]);
    const host = document.createElement('div');
    host.id = 'pressable-span-parity-host';
    host.draggable = true;
    host.style.cssText = 'position: fixed; top: 120px; left: 40px; z-index: 9999; display: flex; gap: 16px; padding: 16px;';
    const before = document.createElement('button');
    before.textContent = 'Before';
    const dropTarget = document.createElement('div');
    dropTarget.dataset.part = 'drop';
    dropTarget.style.cssText = 'position: fixed; top: 260px; left: 40px; width: 120px; height: 60px; z-index: 9999;';
    const child = document.createElement('input');
    child.style.width = '60px';
    const seen: string[] = [];
    let spanRef: HTMLElement | null = null;
    host.addEventListener('dragstart', (event) => {
      seen.push('dragstart');
      event.dataTransfer?.setData('text/plain', 'parity');
    });
    host.append(before);
    document.body.append(host, dropTarget);
    const mountPart = (part: string, props: Record<string, unknown>): (() => void) => {
      const slot = document.createElement('div');
      host.append(slot);
      const dispose = islandMod.mountIsland(slot, () => pressableSpanMod.PressableSpan({ 'data-part': part, class: 'parity-span', onClick: () => { seen.push(part); }, ...props }));
      return () => { dispose(); slot.remove(); };
    };
    const disposals: Record<string, () => void> = {
      plain: mountPart('plain', { children: 'Session name', 'aria-label': 'Rename', ref: (element: HTMLElement) => { spanRef = element; } }),
      taken: mountPart('taken', { children: 'Taken', onKeyDown: (event: KeyboardEvent) => { if (event.key === 'Enter') event.preventDefault(); } }),
      parent: mountPart('parent', { children: child }),
      empty: mountPart('empty', {}),
    };
    Reflect.set(host, 'takeSeen', () => seen.splice(0).join());
    Reflect.set(host, 'isRefTheSpan', () => spanRef === host.querySelector('[data-part="plain"]'));
    Reflect.set(host, 'unmountPart', (part: string) => disposals[part]());
    host.addEventListener('pressable-span-cleanup', () => {
      for (const dispose of [disposals.taken, disposals.parent, disposals.empty]) dispose();
      host.remove();
      dropTarget.remove();
    }, { once: true });
  }, { island: MODULE_URLS.island, pressableSpan: MODULE_URLS.pressableSpan });

  const host = page.locator('#pressable-span-parity-host');
  const partOf = (part: string) => page.locator(`[data-part="${part}"]`);
  const call = (method: string, argument?: string) => host.evaluate((element, request) => {
    const member: unknown = Reflect.get(element, request.method);
    return typeof member === 'function' ? String(member(request.argument)) : 'missing';
  }, { method, argument });
  const failure = (detail: string): UiPrimitivesParityResult => ({ ok: false, detail: `PressableSpan ${detail}` });
  const pageErrors: string[] = [];
  const onPageError = (error: Error): void => { pageErrors.push(error.message); };
  page.on('pageerror', onPageError);

  try {
    const marks = await partOf('plain').evaluate((span) => [span.tagName, span.getAttribute('role'), span.getAttribute('tabindex'), span.getAttribute('class'), span.getAttribute('style'), span.getAttribute('type'), span.getAttribute('draggable'), span.getAttribute('aria-label'), span.innerHTML].join('|'));
    if (marks !== 'SPAN|button|0|parity-span||||Rename|Session name') return failure(`renders ${marks}`);
    if (await call('isRefTheSpan') !== 'true') return failure('does not hand its element to the ref');
    if (!await partOf('empty').evaluate((span) => span.matches(':empty'))) return failure('is not empty without children');

    await host.locator('button').focus();
    await page.keyboard.press('Tab');
    if (!await partOf('plain').evaluate((span) => span === document.activeElement)) return failure('is not reached by Tab');
    for (const key of ['Enter', ' ']) {
      await page.keyboard.down(key);
      await page.keyboard.down(key);
      await page.keyboard.up(key);
      const presses = await call('takeSeen');
      if (presses !== 'plain') return failure(`held ${JSON.stringify(key)} pressed ${JSON.stringify(presses)}`);
    }
    await partOf('plain').click();
    const pointerPresses = await call('takeSeen');
    if (pointerPresses !== 'plain') return failure(`one pointer press pressed ${JSON.stringify(pointerPresses)}`);

    await partOf('taken').focus();
    await page.keyboard.press('Enter');
    const takenPresses = await call('takeSeen');
    if (takenPresses !== '') return failure('presses on a key its caller took');
    await page.keyboard.press(' ');
    const spacePresses = await call('takeSeen');
    if (spacePresses !== 'taken') return failure(`Space its caller left pressed ${JSON.stringify(spacePresses)}`);

    const childInput = partOf('parent').locator('input');
    await childInput.focus();
    await page.keyboard.type('a b');
    await page.keyboard.press('Enter');
    const typed = await childInput.inputValue();
    const childPresses = await call('takeSeen');
    if (typed !== 'a b' || childPresses !== '') return failure(`took keys from a child input: ${JSON.stringify({ typed, childPresses })}`);

    await partOf('plain').dragTo(partOf('drop'));
    const dragEvents = await call('takeSeen');
    if (dragEvents !== 'dragstart') return failure(`a drag started on it gave ${JSON.stringify(dragEvents)}`);

    await partOf('plain').focus();
    await call('unmountPart', 'plain');
    if (await partOf('plain').count() !== 0 || pageErrors.length > 0) return failure(`unmounting it while focused failed: ${pageErrors.join('; ')}`);
    return { ok: true, detail: 'PressableSpan keys, press, child keys, drag and unmount passed' };
  } finally {
    page.off('pageerror', onPageError);
    await host.dispatchEvent('pressable-span-cleanup');
  }
}
