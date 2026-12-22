import type { JSX } from '@solidjs/web';
import { Disclosure } from '../ui/Disclosure.tsx';

export function HooksSectionDisclosure(props: { title: string; hint: string; children: JSX.Element }): JSX.Element {
  return (
    <Disclosure
      class="hooks-builtin"
      summaryClass="hooks-builtin-summary"
      summary={
        <>
          <span class="ui-label hooks-builtin-title">{props.title}</span>
          <span class="hooks-builtin-hint">{props.hint}</span>
        </>
      }
    >
      {props.children}
    </Disclosure>
  );
}
