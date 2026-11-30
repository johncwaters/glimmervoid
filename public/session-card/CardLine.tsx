import type { JSX } from '@solidjs/web';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';

export interface CardLine<Model> {
  peek: () => Model;
  show: (model: Model) => void;
  close: () => void;
}

export function mountCardLine<Model extends object | string>(className: string, nextSibling: HTMLElement, initialModel: Model, content: (read: () => Model) => JSX.Element): CardLine<Model> {
  const model = createSyncedSignal(initialModel);
  const host = document.createElement('div');
  host.className = className;
  host.role = 'status';
  nextSibling.before(host);
  const disposeIsland = mountIsland(host, () => content(model.read), { lifecycleHost: document.body });
  return {
    peek: model.peek,
    show: (nextModel) => { model.update(() => nextModel); },
    close: () => {
      disposeIsland();
      host.remove();
    },
  };
}
