import { sendControlMsg } from './control-ws.ts';
import { getTerminalTheme } from './theme.ts';

export function reportTerminalColors() {
  const { foreground } = getTerminalTheme();
  const backgroundInEveryLayout = getComputedStyle(document.documentElement).getPropertyValue('--bg-card').trim();
  if (!backgroundInEveryLayout || !foreground) return;
  sendControlMsg({ type: 'terminal-colors', background: backgroundInEveryLayout, foreground });
}
