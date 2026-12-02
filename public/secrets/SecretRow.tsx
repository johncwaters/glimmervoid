import type { JSX } from '@solidjs/web';
import { Button } from '../ui/Button.tsx';

export function SecretRow(props: { name: string; description: string; label: string; action: string; onPress: () => void }): JSX.Element {
  return (
    <article class="settings-view-setting">
      <div class="settings-view-setting-text">
        <div class="settings-view-setting-heading"><h2 class="settings-view-setting-title">{props.name}</h2></div>
        <p class="settings-view-setting-description">{props.description}</p>
      </div>
      <div class="settings-view-setting-control">
        <Button variant="secondary" label={props.label} action={props.action} onClick={() => props.onPress()} />
      </div>
    </article>
  );
}
