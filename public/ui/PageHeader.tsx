import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';

type PageHeaderProps = {
  title: string;
  badge?: JSX.Element;
  meta?: string;
  hasMetaFailure?: boolean;
  description?: string;
  actions?: JSX.Element;
  titleRef?: (title: HTMLHeadingElement) => void;
};

export function PageHeader(props: PageHeaderProps): JSX.Element {
  return (
    <header class="ui-page-header">
      <div class="ui-page-header-row">
        <h1 class="ui-page-header-title" tabindex="-1" ref={(title) => props.titleRef?.(title)}>{props.title}</h1>
        {props.badge}
        <Show when={props.meta}>
          <span class="ui-page-header-meta" data-tone={props.hasMetaFailure ? 'error' : undefined}>{props.meta}</span>
        </Show>
        <Show when={props.actions}><div class="ui-page-header-actions">{props.actions}</div></Show>
      </div>
      <Show when={props.description}><p class="ui-page-header-description">{props.description}</p></Show>
    </header>
  );
}
