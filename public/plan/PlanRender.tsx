import { For, Match, Show, Switch, createRoot, flush } from 'solid-js';
import { Dynamic, insert } from '@solidjs/web';
import type { JSX } from '@solidjs/web';
import { planCodeLanguageClassOf, planHeadingTagOf, planOrderedListStartOf } from './plan-markdown-core.ts';
import type { PlanBlock, PlanInline } from './plan-markdown-core.ts';

const PLAN_LINK_TARGET = '_blank';
const PLAN_LINK_REL = 'noopener noreferrer';

export function PlanInlineNodes(props: { nodes: readonly PlanInline[]; linkClass?: string }): JSX.Element {
  return (
    <For each={props.nodes}>
      {(node) => (
        <Switch>
          <Match when={node.type === 'text' ? node : undefined}>{(textNode) => <>{textNode().text}</>}</Match>
          <Match when={node.type === 'code' ? node : undefined}>
            {(codeNode) => <code class="plan-inline-code">{codeNode().text}</code>}
          </Match>
          <Match when={node.type === 'fileRef' ? node : undefined}>
            {(fileNode) => <span class="plan-file-ref">{fileNode().text}</span>}
          </Match>
          <Match when={node.type === 'emphasis' ? node : undefined}>
            {(emphasisNode) => <em><PlanInlineNodes nodes={emphasisNode().children} linkClass={props.linkClass} /></em>}
          </Match>
          <Match when={node.type === 'strong' ? node : undefined}>
            {(strongNode) => <strong><PlanInlineNodes nodes={strongNode().children} linkClass={props.linkClass} /></strong>}
          </Match>
          <Match when={node.type === 'link' ? node : undefined}>
            {(linkNode) => (
              <a class={props.linkClass ?? 'plan-link'} href={linkNode().href} target={PLAN_LINK_TARGET} rel={PLAN_LINK_REL}>
                <PlanInlineNodes nodes={linkNode().children} linkClass={props.linkClass} />
              </a>
            )}
          </Match>
        </Switch>
      )}
    </For>
  );
}

function PlanBlockList(props: { blocks: readonly PlanBlock[] }): JSX.Element {
  return (
    <For each={props.blocks}>
      {(block) => (
        <Switch fallback={<hr class="plan-rule" />}>
          <Match when={block.type === 'heading' ? block : undefined}>
            {(heading) => (
              <Dynamic component={planHeadingTagOf(heading().level)} class="plan-heading" id={heading().id}>
                <PlanInlineNodes nodes={heading().children} />
              </Dynamic>
            )}
          </Match>
          <Match when={block.type === 'paragraph' ? block : undefined}>
            {(paragraph) => (
              <p class="plan-paragraph">
                <PlanInlineNodes nodes={paragraph().children} />
              </p>
            )}
          </Match>
          <Match when={block.type === 'list' ? block : undefined}>
            {(list) => (
              <Show
                when={list().ordered}
                fallback={
                  <ul class="plan-list">
                    <For each={list().items}>{(item) => <li><PlanBlockList blocks={item.children} /></li>}</For>
                  </ul>
                }
              >
                <ol class="plan-list" start={planOrderedListStartOf(list().ordered, list().start)}>
                  <For each={list().items}>{(item) => <li><PlanBlockList blocks={item.children} /></li>}</For>
                </ol>
              </Show>
            )}
          </Match>
          <Match when={block.type === 'code' ? block : undefined}>
            {(code) => (
              <pre class="plan-code">
                <code class={planCodeLanguageClassOf(code().language)}>{code().text}</code>
              </pre>
            )}
          </Match>
          <Match when={block.type === 'table' ? block : undefined}>
            {(table) => (
              <div class="plan-table-wrap">
                <table class="plan-table">
                  <thead>
                    <tr>
                      <For each={table().header}>{(cell) => <th><PlanInlineNodes nodes={cell} /></th>}</For>
                    </tr>
                  </thead>
                  <tbody>
                    <For each={table().rows}>
                      {(row) => (
                        <tr>
                          <For each={row}>{(cell) => <td><PlanInlineNodes nodes={cell} /></td>}</For>
                        </tr>
                      )}
                    </For>
                  </tbody>
                </table>
              </div>
            )}
          </Match>
          <Match when={block.type === 'blockquote' ? block : undefined}>
            {(quote) => (
              <blockquote class="plan-blockquote">
                <PlanBlockList blocks={quote().blocks} />
              </blockquote>
            )}
          </Match>
        </Switch>
      )}
    </For>
  );
}

export function PlanDocument(props: { blocks: readonly PlanBlock[] }): JSX.Element {
  return (
    <div class="plan-document">
      <PlanBlockList blocks={props.blocks} />
    </div>
  );
}

export function renderPlanBlocks(blocks: readonly PlanBlock[]): HTMLElement {
  const root = document.createElement('div');
  root.className = 'plan-document';
  let disposeRoot: (() => void) | undefined;
  createRoot((dispose) => {
    disposeRoot = dispose;
    insert(root, () => <PlanBlockList blocks={blocks} />);
  });
  flush();
  disposeRoot?.();
  return root;
}
