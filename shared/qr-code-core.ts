type QrModules = boolean[][];

const MAX_VERSION = 10;
const ECC_CODEWORDS_PER_BLOCK_AT_LEVEL_M = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
const ECC_BLOCK_COUNT_AT_LEVEL_M = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5];
const ECC_LEVEL_M_FORMAT_BITS = 0;
const BYTE_MODE_INDICATOR = 0b0100;
const PAD_BYTES = [0xec, 0x11];
const MASK_COUNT = 8;

const MASK_RULES: readonly ((column: number, row: number) => boolean)[] = [
  (column, row) => (column + row) % 2 === 0,
  (_column, row) => row % 2 === 0,
  (column) => column % 3 === 0,
  (column, row) => (column + row) % 3 === 0,
  (column, row) => (Math.floor(column / 3) + Math.floor(row / 2)) % 2 === 0,
  (column, row) => ((column * row) % 2) + ((column * row) % 3) === 0,
  (column, row) => (((column * row) % 2) + ((column * row) % 3)) % 2 === 0,
  (column, row) => (((column + row) % 2) + ((column * row) % 3)) % 2 === 0,
];

function isBitSet(value: number, bitIndex: number): boolean {
  return ((value >>> bitIndex) & 1) !== 0;
}

function sizeOfVersion(version: number): number {
  return version * 4 + 17;
}

function rawDataModuleCount(version: number): number {
  const baseCount = (16 * version + 128) * version + 64;
  if (version < 2) return baseCount;
  const alignmentCount = Math.floor(version / 7) + 2;
  const withoutAlignment = baseCount - ((25 * alignmentCount - 10) * alignmentCount - 55);
  return version >= 7 ? withoutAlignment - 36 : withoutAlignment;
}

function dataCodewordCount(version: number): number {
  return Math.floor(rawDataModuleCount(version) / 8) - ECC_CODEWORDS_PER_BLOCK_AT_LEVEL_M[version - 1] * ECC_BLOCK_COUNT_AT_LEVEL_M[version - 1];
}

function characterCountBits(version: number): number {
  return version <= 9 ? 8 : 16;
}

function smallestVersionFor(byteCount: number): number | null {
  for (let version = 1; version <= MAX_VERSION; version += 1) {
    if (4 + characterCountBits(version) + byteCount * 8 <= dataCodewordCount(version) * 8) return version;
  }
  return null;
}

function appendBits(bits: number[], value: number, length: number): void {
  for (let bitIndex = length - 1; bitIndex >= 0; bitIndex -= 1) bits.push(isBitSet(value, bitIndex) ? 1 : 0);
}

function dataCodewordsFor(bytes: Uint8Array, version: number): number[] {
  const capacityBits = dataCodewordCount(version) * 8;
  const bits: number[] = [];
  appendBits(bits, BYTE_MODE_INDICATOR, 4);
  appendBits(bits, bytes.length, characterCountBits(version));
  for (const byte of bytes) appendBits(bits, byte, 8);
  appendBits(bits, 0, Math.min(4, capacityBits - bits.length));
  appendBits(bits, 0, (8 - (bits.length % 8)) % 8);
  for (let padIndex = 0; bits.length < capacityBits; padIndex += 1) appendBits(bits, PAD_BYTES[padIndex % 2], 8);
  const codewords: number[] = [];
  for (let start = 0; start < bits.length; start += 8) codewords.push(bits.slice(start, start + 8).reduce((byte, bit) => (byte << 1) | bit, 0));
  return codewords;
}

function multiplyInGaloisField(first: number, second: number): number {
  let product = 0;
  for (let bitIndex = 7; bitIndex >= 0; bitIndex -= 1) {
    product = (product << 1) ^ ((product >>> 7) * 0x11d);
    product ^= ((second >>> bitIndex) & 1) * first;
  }
  return product;
}

function reedSolomonDivisor(degree: number): number[] {
  const divisor = new Array<number>(degree).fill(0);
  divisor[degree - 1] = 1;
  let root = 1;
  for (let step = 0; step < degree; step += 1) {
    for (let index = 0; index < divisor.length; index += 1) {
      divisor[index] = multiplyInGaloisField(divisor[index], root);
      if (index + 1 < divisor.length) divisor[index] ^= divisor[index + 1];
    }
    root = multiplyInGaloisField(root, 0x02);
  }
  return divisor;
}

function reedSolomonRemainder(blockData: readonly number[], divisor: readonly number[]): number[] {
  const remainder = new Array<number>(divisor.length).fill(0);
  for (const codeword of blockData) {
    const factor = codeword ^ (remainder.shift() ?? 0);
    remainder.push(0);
    divisor.forEach((coefficient, index) => { remainder[index] ^= multiplyInGaloisField(coefficient, factor); });
  }
  return remainder;
}

function interleavedCodewords(dataCodewords: readonly number[], version: number): number[] {
  const blockCount = ECC_BLOCK_COUNT_AT_LEVEL_M[version - 1];
  const eccLength = ECC_CODEWORDS_PER_BLOCK_AT_LEVEL_M[version - 1];
  const rawCodewords = Math.floor(rawDataModuleCount(version) / 8);
  const shortBlockCount = blockCount - (rawCodewords % blockCount);
  const shortBlockLength = Math.floor(rawCodewords / blockCount);
  const divisor = reedSolomonDivisor(eccLength);
  const blocks: number[][] = [];
  let consumed = 0;
  for (let blockIndex = 0; blockIndex < blockCount; blockIndex += 1) {
    const blockDataLength = shortBlockLength - eccLength + (blockIndex < shortBlockCount ? 0 : 1);
    const blockData = dataCodewords.slice(consumed, consumed + blockDataLength);
    consumed += blockDataLength;
    const ecc = reedSolomonRemainder(blockData, divisor);
    const paddedData = blockIndex < shortBlockCount ? [...blockData, 0] : blockData;
    blocks.push([...paddedData, ...ecc]);
  }
  const interleaved: number[] = [];
  for (let position = 0; position < blocks[0].length; position += 1) {
    blocks.forEach((block, blockIndex) => {
      const isShortBlockPadding = position === shortBlockLength - eccLength && blockIndex < shortBlockCount;
      if (!isShortBlockPadding) interleaved.push(block[position]);
    });
  }
  return interleaved;
}

function alignmentPositions(version: number): number[] {
  if (version === 1) return [];
  const alignmentCount = Math.floor(version / 7) + 2;
  const step = Math.ceil((version * 4 + 4) / (alignmentCount * 2 - 2)) * 2;
  const positions = [6];
  for (let position = version * 4 + 10; positions.length < alignmentCount; position -= step) positions.splice(1, 0, position);
  return positions;
}

function formatBits(mask: number): number {
  const formatData = (ECC_LEVEL_M_FORMAT_BITS << 3) | mask;
  let remainder = formatData;
  for (let step = 0; step < 10; step += 1) remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537);
  return ((formatData << 10) | remainder) ^ 0x5412;
}

function versionBits(version: number): number {
  let remainder = version;
  for (let step = 0; step < 12; step += 1) remainder = (remainder << 1) ^ ((remainder >>> 11) * 0x1f25);
  return (version << 12) | remainder;
}

type QrCanvas = { size: number; modules: QrModules; isFunction: boolean[][] };

function blankCanvas(size: number): QrCanvas {
  const blankGrid = () => Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  return { size, modules: blankGrid(), isFunction: blankGrid() };
}

function setFunctionModule(canvas: QrCanvas, column: number, row: number, isDark: boolean): void {
  canvas.modules[row][column] = isDark;
  canvas.isFunction[row][column] = true;
}

function drawFinder(canvas: QrCanvas, centerColumn: number, centerRow: number): void {
  for (let rowOffset = -4; rowOffset <= 4; rowOffset += 1) {
    for (let columnOffset = -4; columnOffset <= 4; columnOffset += 1) {
      const column = centerColumn + columnOffset;
      const row = centerRow + rowOffset;
      if (column < 0 || column >= canvas.size || row < 0 || row >= canvas.size) continue;
      const ring = Math.max(Math.abs(columnOffset), Math.abs(rowOffset));
      setFunctionModule(canvas, column, row, ring !== 2 && ring !== 4);
    }
  }
}

function drawAlignment(canvas: QrCanvas, centerColumn: number, centerRow: number): void {
  for (let rowOffset = -2; rowOffset <= 2; rowOffset += 1) {
    for (let columnOffset = -2; columnOffset <= 2; columnOffset += 1) setFunctionModule(canvas, centerColumn + columnOffset, centerRow + rowOffset, Math.max(Math.abs(columnOffset), Math.abs(rowOffset)) !== 1);
  }
}

function drawFormatBits(canvas: QrCanvas, mask: number): void {
  const bits = formatBits(mask);
  const size = canvas.size;
  for (let index = 0; index <= 5; index += 1) setFunctionModule(canvas, 8, index, isBitSet(bits, index));
  setFunctionModule(canvas, 8, 7, isBitSet(bits, 6));
  setFunctionModule(canvas, 8, 8, isBitSet(bits, 7));
  setFunctionModule(canvas, 7, 8, isBitSet(bits, 8));
  for (let index = 9; index < 15; index += 1) setFunctionModule(canvas, 14 - index, 8, isBitSet(bits, index));
  for (let index = 0; index < 8; index += 1) setFunctionModule(canvas, size - 1 - index, 8, isBitSet(bits, index));
  for (let index = 8; index < 15; index += 1) setFunctionModule(canvas, 8, size - 15 + index, isBitSet(bits, index));
  setFunctionModule(canvas, 8, size - 8, true);
}

function drawVersionBits(canvas: QrCanvas, version: number): void {
  if (version < 7) return;
  const bits = versionBits(version);
  for (let index = 0; index < 18; index += 1) {
    const far = canvas.size - 11 + (index % 3);
    const near = Math.floor(index / 3);
    setFunctionModule(canvas, far, near, isBitSet(bits, index));
    setFunctionModule(canvas, near, far, isBitSet(bits, index));
  }
}

function drawFunctionPatterns(canvas: QrCanvas, version: number): void {
  for (let index = 0; index < canvas.size; index += 1) {
    setFunctionModule(canvas, 6, index, index % 2 === 0);
    setFunctionModule(canvas, index, 6, index % 2 === 0);
  }
  drawFinder(canvas, 3, 3);
  drawFinder(canvas, canvas.size - 4, 3);
  drawFinder(canvas, 3, canvas.size - 4);
  const positions = alignmentPositions(version);
  const lastIndex = positions.length - 1;
  positions.forEach((rowCenter, rowIndex) => {
    positions.forEach((columnCenter, columnIndex) => {
      const overlapsFinder = (rowIndex === 0 && columnIndex === 0) || (rowIndex === 0 && columnIndex === lastIndex) || (rowIndex === lastIndex && columnIndex === 0);
      if (!overlapsFinder) drawAlignment(canvas, columnCenter, rowCenter);
    });
  });
  drawFormatBits(canvas, 0);
  drawVersionBits(canvas, version);
}

function drawCodewords(canvas: QrCanvas, codewords: readonly number[]): void {
  const totalBits = codewords.length * 8;
  let bitIndex = 0;
  for (let rightColumn = canvas.size - 1; rightColumn >= 1; rightColumn -= 2) {
    if (rightColumn === 6) rightColumn = 5;
    const isUpward = ((rightColumn + 1) & 2) === 0;
    for (let step = 0; step < canvas.size; step += 1) {
      const row = isUpward ? canvas.size - 1 - step : step;
      for (let offset = 0; offset < 2; offset += 1) {
        const column = rightColumn - offset;
        if (canvas.isFunction[row][column] || bitIndex >= totalBits) continue;
        canvas.modules[row][column] = isBitSet(codewords[bitIndex >>> 3], 7 - (bitIndex & 7));
        bitIndex += 1;
      }
    }
  }
}

function applyMask(canvas: QrCanvas, mask: number): void {
  const rule = MASK_RULES[mask];
  for (let row = 0; row < canvas.size; row += 1) {
    for (let column = 0; column < canvas.size; column += 1) {
      if (!canvas.isFunction[row][column] && rule(column, row)) canvas.modules[row][column] = !canvas.modules[row][column];
    }
  }
}

const FINDER_LIKE_PATTERNS = [
  [true, false, true, true, true, false, true, false, false, false, false],
  [false, false, false, false, true, false, true, true, true, false, true],
];

function linePenalty(line: readonly boolean[]): number {
  let penalty = 0;
  let runLength = 1;
  for (let index = 1; index <= line.length; index += 1) {
    if (index < line.length && line[index] === line[index - 1]) {
      runLength += 1;
      continue;
    }
    if (runLength >= 5) penalty += 3 + (runLength - 5);
    runLength = 1;
  }
  for (let start = 0; start + 11 <= line.length; start += 1) {
    if (FINDER_LIKE_PATTERNS.some((pattern) => pattern.every((isDark, offset) => line[start + offset] === isDark))) penalty += 40;
  }
  return penalty;
}

function penaltyScore(modules: QrModules): number {
  const size = modules.length;
  let penalty = 0;
  for (let index = 0; index < size; index += 1) {
    penalty += linePenalty(modules[index]);
    penalty += linePenalty(modules.map((moduleRow) => moduleRow[index]));
  }
  for (let row = 0; row + 1 < size; row += 1) {
    for (let column = 0; column + 1 < size; column += 1) {
      const isDark = modules[row][column];
      if (modules[row][column + 1] === isDark && modules[row + 1][column] === isDark && modules[row + 1][column + 1] === isDark) penalty += 3;
    }
  }
  const darkCount = modules.reduce((count, moduleRow) => count + moduleRow.filter(Boolean).length, 0);
  const totalCount = size * size;
  return penalty + (Math.ceil(Math.abs(darkCount * 20 - totalCount * 10) / totalCount) - 1) * 10;
}

function encodeQrCode(text: string): QrModules | null {
  const bytes = new TextEncoder().encode(text);
  const version = smallestVersionFor(bytes.length);
  if (version === null) return null;
  const canvas = blankCanvas(sizeOfVersion(version));
  drawFunctionPatterns(canvas, version);
  drawCodewords(canvas, interleavedCodewords(dataCodewordsFor(bytes, version), version));
  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < MASK_COUNT; mask += 1) {
    applyMask(canvas, mask);
    drawFormatBits(canvas, mask);
    const penalty = penaltyScore(canvas.modules);
    if (penalty < bestPenalty) {
      bestMask = mask;
      bestPenalty = penalty;
    }
    applyMask(canvas, mask);
  }
  applyMask(canvas, bestMask);
  drawFormatBits(canvas, bestMask);
  return canvas.modules;
}

export { encodeQrCode };
