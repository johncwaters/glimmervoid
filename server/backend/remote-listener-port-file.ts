import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { glimmervoidHomeDir } from '../config-store.ts';
import { remoteListenerPortPath } from '../core/remote-config.ts';

function createRemoteListenerPortFile(localPort: number) {
  const filePath = remoteListenerPortPath(glimmervoidHomeDir(), localPort);
  const owner = `${process.pid}-${crypto.randomUUID()}`;
  return {
    publish(boundPort: number): void {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, `${boundPort}\n${owner}\n`);
    },
    stop(): void {
      const publishedText = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
      if (publishedText.split('\n')[1] === owner) fs.rmSync(filePath, { force: true });
    },
  };
}

export { createRemoteListenerPortFile };
