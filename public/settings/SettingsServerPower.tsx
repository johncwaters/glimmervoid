import type { JSX } from '@solidjs/web';
import { confirmServerRestart, confirmServerShutdown, trackShutdownButton } from '../server-power.ts';
import { Button } from '../ui/Button.tsx';

export function SettingsServerPower(): JSX.Element {
  return (
    <>
      <Button variant="secondary" label="Restart server" action="restart-server" onClick={confirmServerRestart} />
      <Button variant="danger" label="Shut down" action="shutdown-server" onClick={confirmServerShutdown} ref={trackShutdownButton} />
    </>
  );
}
