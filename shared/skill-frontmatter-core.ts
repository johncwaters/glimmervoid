const FRONTMATTER_FENCE = '---';
const FOLDED_SCALAR = /^[>|][+-]?$/;

function frontmatterLines(markdown: string): string[] | null {
  const lines = markdown.replace(/^﻿/, '').split(/\r?\n/);
  if (lines[0]?.trim() !== FRONTMATTER_FENCE) return null;
  const closingIndex = lines.indexOf(FRONTMATTER_FENCE, 1);
  if (closingIndex === -1) return null;
  return lines.slice(1, closingIndex);
}

function renameSkillFrontmatter(markdown: string, name: string): string {
  const withoutByteOrderMark = markdown.replace(/^﻿/, '');
  const lineBreak = withoutByteOrderMark.includes('\r\n') ? '\r\n' : '\n';
  const nameLine = `name: ${name}`;
  const fencedLines = frontmatterLines(withoutByteOrderMark);
  if (fencedLines === null) return [FRONTMATTER_FENCE, nameLine, FRONTMATTER_FENCE, withoutByteOrderMark].join(lineBreak);
  const bodyLines = withoutByteOrderMark.split(/\r?\n/).slice(fencedLines.length + 2);
  const keptLines = withoutNameEntry(fencedLines);
  return [FRONTMATTER_FENCE, nameLine, ...keptLines, FRONTMATTER_FENCE, ...bodyLines].join(lineBreak);
}

function withoutNameEntry(lines: string[]): string[] {
  const nameIndex = lines.findIndex((line) => line.startsWith('name:'));
  if (nameIndex === -1) return lines;
  const isFolded = FOLDED_SCALAR.test(lines[nameIndex].slice('name:'.length).trim());
  let entryEnd = nameIndex + 1;
  while (isFolded && entryEnd < lines.length && (/^\s/.test(lines[entryEnd]) || lines[entryEnd].trim() === '')) entryEnd += 1;
  return [...lines.slice(0, nameIndex), ...lines.slice(entryEnd)];
}

const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export { SKILL_NAME_PATTERN, renameSkillFrontmatter };
