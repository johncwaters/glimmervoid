import type { JSX } from '@solidjs/web';
import { parsePlanInline } from '../plan/plan-markdown-core.ts';
import { PlanInlineNodes } from '../plan/PlanRender.tsx';

export function LinkedText(props: { text: string }): JSX.Element {
  return <PlanInlineNodes nodes={parsePlanInline(props.text)} linkClass="display-link" />;
}
