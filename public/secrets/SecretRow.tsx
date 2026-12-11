import type { JSX } from '@solidjs/web';

export function SecretRow(props: { name: string; description: string; children: JSX.Element }): JSX.Element {
  return (
    <article class="settings-view-setting">
      <div class="settings-view-setting-text">
        <div class="settings-view-setting-heading"><h2 class="settings-view-setting-title">{props.name}</h2></div>
        <p class="settings-view-setting-description">{props.description}</p>
      </div>
      <div class="settings-view-setting-control">{props.children}</div>
    </article>
  );
}
