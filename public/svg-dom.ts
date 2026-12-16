const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

export function createSvgShape(tag: string, attributes: Record<string, string>): SVGElement {
  const shape = document.createElementNS(SVG_NAMESPACE, tag);
  for (const [name, value] of Object.entries(attributes)) shape.setAttribute(name, value);
  return shape;
}

export function createSvgIcon(width: number, height: number): SVGSVGElement {
  const icon = document.createElementNS(SVG_NAMESPACE, 'svg');
  icon.setAttribute('width', String(width));
  icon.setAttribute('height', String(height));
  icon.setAttribute('viewBox', `0 0 ${width} ${height}`);
  icon.setAttribute('aria-hidden', 'true');
  return icon;
}

export const CLOSE_ICON_PATH = 'M4 4L12 12M12 4L4 12';
export const CHECK_ICON_PATH = 'M3 8.5L6.5 12L13 4';
export const UNDO_ICON_PATH = 'M5.5 3.5l-3 3l3 3 M2.5 6.5h7a3.5 3.5 0 0 1 0 7H7';
export const REDO_ICON_PATH = 'M10.5 3.5l3 3l-3 3 M13.5 6.5h-7a3.5 3.5 0 0 0 0 7H9';
export const PIN_ICON_PATH = 'M5.5 2.5h5 M6.5 2.5v4l-2.5 3h8l-2.5-3v-4 M8 9.5v4.5';
export const PLUS_ICON_PATH = 'M8 3v10M3 8h10';
export const SWITCH_ICON_PATH = 'M3 5.5h9.5M10 3l2.5 2.5L10 8 M13 10.5H3.5M6 8l-2.5 2.5L6 13';
export const BACK_ICON_PATH = 'M10 3L5 8L10 13';
export const HELP_ICON_PATH = 'M5.1 5.3a3 3 0 1 1 4.2 2.9c-0.8 0.3-1.3 1-1.3 1.8v0.6 M8 13.3h0.01';
export const MUSIC_NOTE_ICON_PATH = 'M9.5 11.5a2.25 2.25 0 1 1-4.5 0a2.25 2.25 0 1 1 4.5 0z M9.5 11.5V2 M9.5 2c0.6 1.6 3 2.2 3 4.5';
export const TROPHY_ICON_PATH = 'M4.5 2h7v3.5a3.5 3.5 0 0 1-7 0z M4.5 3.5H2.5a2 2 0 0 0 2 2.5 M11.5 3.5h2a2 2 0 0 1-2 2.5 M8 9v3 M5.5 14h5';
export const HAND_ICON_PATH = 'M5 9V4.2a1 1 0 0 1 2 0V7.5 M7 7.5V2.7a1 1 0 0 1 2 0V7.5 M9 7.5V3.4a1 1 0 0 1 2 0V8 M11 8V5.2a1 1 0 0 1 2 0V9.5a4.5 4.5 0 0 1-4.5 4.5h-0.3a4.5 4.5 0 0 1-3.7-2L2.6 9.2a1 1 0 0 1 1.6-1.2L5 9';
export const CAMERA_ICON_PATH = 'M1.5 5h3l1.5-2h4l1.5 2h3v8h-13z M5.5 8.75a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0 -5 0z';
export const MORE_ICON_PATH = 'M3 8h0.01M8 8h0.01M13 8h0.01';
export const CHANGES_ICON_PATH = 'M8 2.5v6M5 5.5h6M5 12.5h6';
export const DISPLAY_ICON_PATH = 'M1.5 2.5h13 M3 2.5v7.5h10V2.5 M8 10v1.5 M5 14l3-2.5l3 2.5';
export const PAPERCLIP_ICON_PATH = 'M13.5 7.5L8 13a3.2 3.2 0 0 1-4.5-4.5l5.7-5.7a2.1 2.1 0 0 1 3 3L6.6 11.4a1 1 0 0 1-1.5-1.5L10 5';
export const TERMINAL_ICON_PATH = 'M3 4.5L6.5 8L3 11.5 M8.5 11.5h4.5';
export const USAGE_ICON_PATH = 'M3 13V9M8 13V3M13 13V6.5';
export const FOCUS_ICON_PATH = 'M2.5 5.5v-3h3 M10.5 2.5h3v3 M13.5 10.5v3h-3 M5.5 13.5h-3v-3 M8 5c0.3 1.6 1.4 2.7 3 3c-1.6 0.3-2.7 1.4-3 3c-0.3-1.6-1.4-2.7-3-3c1.6-0.3 2.7-1.4 3-3z';
export const PANE_TOGGLE_ICON_PATHS = {
  left: { collapse: 'M2 3h12v10H2z M6 3v10 M11 6l-2 2l2 2', expand: 'M2 3h12v10H2z M6 3v10 M9 6l2 2l-2 2' },
  right: { collapse: 'M2 3h12v10H2z M10 3v10 M5 6l2 2l-2 2', expand: 'M2 3h12v10H2z M10 3v10 M7 6l-2 2l2 2' },
} as const;
export const BOARDS_ICON_PATH = 'M3 1.5v12.5 M3 1.5h4a2.75 2.75 0 0 1 0 5.5H3 M3 7h5a3 3 0 0 1 0 6H5 M6.75 11.25L5 13l1.75 1.75';
export const REVIEWS_ICON_PATH = 'M5 13V3M2.5 5.5L5 3l2.5 2.5 M11 3v10M8.5 10.5L11 13l2.5-2.5';
export const RADAR_ICON_PATH = 'M2.5 8a5.5 5.5 0 1 0 11 0a5.5 5.5 0 1 0 -11 0z M8 8L11.5 4.5';
export const COMMENT_ICON_PATH = 'M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z';
export const TRACE_ICON_PATH = 'M2 8.5h3l2 -5l2 9l2 -4h3';
export const ARENA_ICON_PATH = 'M3.5 9a4.5 4.5 0 1 0 9 0a4.5 4.5 0 1 0 -9 0z M8 9V6.5 M6.5 2h3';
export const PACKS_ICON_PATH = 'M2.5 5L8 2.5l5.5 2.5v6L8 13.5L2.5 11z M2.5 5L8 7.5l5.5-2.5 M8 7.5v6';
export const KEYBOARD_ICON_PATH = 'M1.5 4h13v8h-13z M4.5 6.5h0.01M8 6.5h0.01M11.5 6.5h0.01 M5 9.5h6';
export const KEY_ICON_PATH = 'M2 8a3 3 0 1 0 6 0a3 3 0 1 0 -6 0z M8 8h6 M11.5 8v2.5 M14 8v2';
export const SETTINGS_ICON_PATH = 'M2.5 5h11 M2.5 11h11 M6 3v4 M10 9v4';

export function createLineIcon(strokePath: string, strokeWidth = '2'): SVGSVGElement {
  const icon = createSvgIcon(16, 16);
  icon.classList.add('line-icon');
  icon.append(createSvgShape('path', {
    d: strokePath,
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': strokeWidth,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
  }));
  return icon;
}
