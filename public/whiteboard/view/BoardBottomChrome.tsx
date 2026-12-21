import type { JSX } from '@solidjs/web';
import { CLOSE_ICON_PATH, createLineIcon } from '../../svg-dom.ts';
import { Button } from '../../ui/Button.tsx';
import { Pressable } from '../../ui/Pressable.tsx';

export interface PairedSessionDisplay {
  isShown: boolean;
  isIdle: boolean;
  text: string;
  isDisconnectShown: boolean;
  disconnectLabel: string;
}

export interface AgentChangeDisplay {
  isShown: boolean;
  text: string;
}

interface BoardBottomChromeProps {
  agentChange: AgentChangeDisplay;
  pairedSession: PairedSessionDisplay;
  onGoToAgentChange: () => void;
  onDismissAgentChange: () => void;
  onDisconnectPairedSession: () => void;
}

export function BoardBottomChrome(props: BoardBottomChromeProps): JSX.Element {
  return (
    <div class="wb-bottom-left">
      <div
        class="wb-island wb-island-agent-change"
        role="toolbar"
        aria-label="Agent change"
        hidden={!props.agentChange.isShown}
      >
        <span class="wb-agent-change-text">{props.agentChange.text}</span>
        <Button
          variant="secondary"
          size="small"
          label="Show me"
          action="go-to-agent-change"
          onClick={props.onGoToAgentChange}
        />
        <Button
          variant="icon"
          size="small"
          label="Dismiss"
          icon={createLineIcon(CLOSE_ICON_PATH)}
          action="dismiss-agent-change"
          onClick={props.onDismissAgentChange}
        />
      </div>
      <div
        class="wb-island wb-island-agent"
        role="toolbar"
        aria-label="Session"
        hidden={!props.pairedSession.isShown}
        data-idle={props.pairedSession.isIdle ? '' : undefined}
      >
        <span class="wb-session-queued">{props.pairedSession.text}</span>
        <Pressable
          class="wb-presence-disconnect"
          hidden={!props.pairedSession.isDisconnectShown}
          aria-label={props.pairedSession.disconnectLabel}
          onClick={props.onDisconnectPairedSession}
        >
          {createLineIcon(CLOSE_ICON_PATH)}
        </Pressable>
      </div>
    </div>
  );
}
