import { Match, Switch, createEffect, createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import antigravityIcon from '../agent-icons/antigravity.svg?raw';
import claudeCodeIcon from '../agent-icons/claude-code.svg?raw';
import codexIcon from '../agent-icons/codex.svg?raw';
import copilotIcon from '../agent-icons/copilot.svg?raw';
import cursorIcon from '../agent-icons/cursor.svg?raw';
import geminiIcon from '../agent-icons/gemini.svg?raw';
import gooseIcon from '../agent-icons/goose.svg?raw';
import grokIcon from '../agent-icons/grok.svg?raw';
import kimiIcon from '../agent-icons/kimi.svg?raw';
import opencodeIcon from '../agent-icons/opencode.svg?raw';
import piIcon from '../agent-icons/pi.svg?raw';
import qwenIcon from '../agent-icons/qwen.svg?raw';
import { monogramFor } from '../avatar-core.ts';
import { agentBrandColorReference } from '../brand-colors.ts';
import { createLineIcon, TERMINAL_ICON_PATH } from '../svg-dom.ts';
import { SHELL_AGENT_ID } from './agent-core.ts';

const AGENT_ICON_SVG_BY_ID: ReadonlyMap<string, string> = new Map([
  ['antigravity', antigravityIcon],
  ['claude-code', claudeCodeIcon],
  ['codex', codexIcon],
  ['copilot', copilotIcon],
  ['cursor', cursorIcon],
  ['gemini', geminiIcon],
  ['goose', gooseIcon],
  ['grok', grokIcon],
  ['kimi', kimiIcon],
  ['opencode', opencodeIcon],
  ['pi', piIcon],
  ['qwen', qwenIcon],
]);

interface AgentMarkState {
  dataAgent: string;
  hidden: boolean;
  brandColor: string | null;
  kind: 'none' | 'shell' | 'svg' | 'monogram';
  shownAgentId: string | null;
  monogramText: string;
}

function agentMarkStateOf(
  agentId: string | null,
  label: string | null | undefined,
  showShell: boolean | undefined,
): AgentMarkState {
  if (showShell && agentId === SHELL_AGENT_ID) {
    return {
      dataAgent: SHELL_AGENT_ID,
      hidden: false,
      brandColor: null,
      kind: 'shell',
      shownAgentId: SHELL_AGENT_ID,
      monogramText: '',
    };
  }
  const shownAgentId = agentId === SHELL_AGENT_ID ? null : agentId;
  if (shownAgentId === null) {
    return {
      dataAgent: '',
      hidden: true,
      brandColor: null,
      kind: 'none',
      shownAgentId: null,
      monogramText: '',
    };
  }
  const hasSvg = AGENT_ICON_SVG_BY_ID.has(shownAgentId);
  return {
    dataAgent: shownAgentId,
    hidden: false,
    brandColor: agentBrandColorReference(shownAgentId),
    kind: hasSvg ? 'svg' : 'monogram',
    shownAgentId,
    monogramText: hasSvg ? '' : monogramFor(label ?? shownAgentId),
  };
}

function createAgentIconSvg(agentId: string): Node | null {
  const rawSvg = AGENT_ICON_SVG_BY_ID.get(agentId);
  if (rawSvg === undefined) return null;
  const template = document.createElement('template');
  template.innerHTML = rawSvg;
  return template.content.firstElementChild;
}

export function AgentMark(props: {
  agentId: string | null;
  label?: string | null;
  showShell?: boolean;
  class?: string;
}): JSX.Element {
  const state = createMemo(() => agentMarkStateOf(props.agentId, props.label, props.showShell));
  let markElement: HTMLSpanElement | undefined;

  createEffect(
    () => state().brandColor,
    (brandColor) => {
      if (!markElement) return;
      if (brandColor === null) {
        markElement.style.removeProperty('--agent-brand');
        return;
      }
      markElement.style.setProperty('--agent-brand', brandColor);
    },
  );

  return (
    <span
      class={['agent-mark', props.class]}
      aria-hidden="true"
      hidden={state().hidden}
      data-agent={state().dataAgent}
      data-monogram={state().kind === 'monogram' ? '' : undefined}
      ref={(element) => { markElement = element; }}
    >
      <Switch>
        <Match when={state().kind === 'shell'}>{createLineIcon(TERMINAL_ICON_PATH)}</Match>
        <Match when={state().kind === 'svg'}>{createAgentIconSvg(state().shownAgentId ?? '')}</Match>
        <Match when={state().kind === 'monogram'}>{state().monogramText}</Match>
      </Switch>
    </span>
  );
}
