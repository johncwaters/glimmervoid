import type { ThemePalette } from '#shared/contracts/theme-palette.ts';

type ThemeMode = ThemePalette['mode'];

const AGENT_BRAND_COLOR_BY_AGENT_ID: ReadonlyMap<string, Record<ThemeMode, string>> = new Map([
  ['claude-code', { dark: '#d97757', light: '#c66647' }],
  ['gemini', { dark: '#3186ff', light: '#287ef6' }],
]);

function agentBrandProperty(agentId: string): string {
  return `--agent-brand-${agentId}`;
}

export function brandCssColors(mode: ThemeMode): Record<string, string> {
  const agentColors = [...AGENT_BRAND_COLOR_BY_AGENT_ID].map(([agentId, colorByMode]) => [agentBrandProperty(agentId), colorByMode[mode]]);
  return Object.fromEntries([...agentColors, ['--brand-light-share', mode === 'light' ? '100%' : '0%']]);
}

export function agentBrandColorReference(agentId: string): string {
  return `var(${agentBrandProperty(agentId)}, var(--text-head))`;
}
