import { SECRET_MASK } from '../../shared/secret-patterns.ts';

const replacement = Buffer.from(SECRET_MASK);

function matcherFor(value: string) {
  const bytes = Buffer.from(value);
  const fallback = new Uint32Array(bytes.length);
  for (let index = 1, length = 0; index < bytes.length; index += 1) {
    while (length > 0 && bytes[index] !== bytes[length]) length = fallback[length - 1];
    if (bytes[index] === bytes[length]) length += 1;
    fallback[index] = length;
  }
  return { bytes, fallback, matched: 0 };
}

export function createOutputMask(values: readonly string[]) {
  const patterns = [...new Set(values.filter(Boolean))].map(matcherFor);
  const capacity = patterns.reduce((max, pattern) => Math.max(max, pattern.bytes.length), 0);
  const pending = Buffer.alloc(capacity);
  const spans = new Uint32Array(capacity);
  let written = 0;
  let received = 0;
  let maskedUntil = -1;

  function emitThrough(limit: number, output: number[]): void {
    while (written < limit) {
      const slot = written % capacity;
      if (spans[slot] > 0) {
        if (written > maskedUntil) output.push(...replacement);
        maskedUntil = Math.max(maskedUntil, written + spans[slot]);
        spans[slot] = 0;
      }
      if (written >= maskedUntil) output.push(pending[slot]);
      written += 1;
    }
  }

  function write(chunk: Buffer): Buffer {
    if (!capacity) return chunk;
    const output: number[] = [];
    for (const byte of chunk) {
      pending[received % capacity] = byte;
      received += 1;
      let held = 0;
      for (const pattern of patterns) {
        const { bytes, fallback } = pattern;
        let length = pattern.matched;
        while (length > 0 && bytes[length] !== byte) length = fallback[length - 1];
        if (bytes[length] === byte) length += 1;
        if (length === bytes.length) {
          const start = (received - length) % capacity;
          spans[start] = Math.max(spans[start], length);
          length = fallback[length - 1];
        }
        pattern.matched = length;
        held = Math.max(held, length);
      }
      emitThrough(received - held, output);
    }
    return Buffer.from(output);
  }

  function end(): Buffer {
    const output: number[] = [];
    emitThrough(received, output);
    return Buffer.from(output);
  }

  return { write, end };
}
