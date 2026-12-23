import { Transform } from 'node:stream';

import type { PagePathRewrite } from './core/machine-proxy-core.ts';

function lengthOfPathStartAtEnd(text: string, machinePath: string): number {
  for (let length = Math.min(text.length, machinePath.length - 1); length > 0; length -= 1) {
    if (text.endsWith(machinePath.slice(0, length))) return length;
  }
  return 0;
}

function createPagePathRewriter({ machinePath, framedPath }: PagePathRewrite): Transform {
  let unsentText = '';
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      const piecesBetweenPaths = (unsentText + chunk.toString('latin1')).split(machinePath);
      const lastPiece = piecesBetweenPaths.pop() ?? '';
      const heldLength = lengthOfPathStartAtEnd(lastPiece, machinePath);
      unsentText = lastPiece.slice(lastPiece.length - heldLength);
      done(null, Buffer.from([...piecesBetweenPaths, lastPiece.slice(0, lastPiece.length - heldLength)].join(framedPath), 'latin1'));
    },
    flush(done) {
      done(null, Buffer.from(unsentText, 'latin1'));
    },
  });
}

export { createPagePathRewriter };
