import { For } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { SessionRow } from '../SessionRow.tsx';
import type { SessionRowView } from '../SessionRow.tsx';
import { sessionName, sessionUIs } from '../session-card/card-registry.ts';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import type { LinkedLiveSession } from './github-store-core.ts';

type MyPrSessionPillsProps = {
  linkedSessions: readonly LinkedLiveSession[];
  onOpen: (sessionId: string) => void;
};

const sessionStateNotices = createSyncedSignal(0);

export function repaintMyPrSessionPills(): void {
  sessionStateNotices.update((count) => count + 1);
}

function pillViewOf(session: LinkedLiveSession): SessionRowView {
  const ui = sessionUIs.get(session.id);
  return { variant: 'pill', key: `pill:${session.id}`, sessionId: session.id, name: ui ? sessionName(ui) || session.id : session.title, ui };
}

function MyPrSessionPills(props: MyPrSessionPillsProps): JSX.Element {
  return (
    <For each={props.linkedSessions} keyed={(session) => session.id}>
      {(session) => {
        const view = () => {
          sessionStateNotices.read();
          return pillViewOf(session());
        };
        return <SessionRow view={view()} onPress={() => props.onOpen(session().id)} />;
      }}
    </For>
  );
}

export function mountMyPrSessionPills(host: HTMLElement, linkedSessions: readonly LinkedLiveSession[], onOpen: (sessionId: string) => void): void {
  mountIsland(host, () => <MyPrSessionPills linkedSessions={linkedSessions} onOpen={onOpen} />);
}
