import { parseUnifiedDiff } from '../../shared/unified-diff.ts';

const FILE_HEADER_START = '\ndiff --git ';
const HUNK_START = '\n@@';

function fileSectionsOf(patch: string): string[] {
  const sections: string[] = [];
  let sectionStart = 0;
  for (;;) {
    const nextHeaderAt = patch.indexOf(FILE_HEADER_START, sectionStart);
    if (nextHeaderAt === -1) {
      sections.push(patch.slice(sectionStart));
      return sections;
    }
    sections.push(patch.slice(sectionStart, nextHeaderAt + 1));
    sectionStart = nextHeaderAt + 1;
  }
}

function pathOfSection(section: string): string | null {
  const firstHunkAt = section.indexOf(HUNK_START);
  const header = firstHunkAt === -1 ? section : section.slice(0, firstHunkAt + 1);
  return parseUnifiedDiff(header)[0]?.path ?? null;
}

export function serializedBytesOf(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

function serializedTextBytesOf(text: string): number {
  return serializedBytesOf(text) - 2;
}

export function boundPatchForWire(patch: string, budgetBytes: number): { patch: string; omittedPaths: string[] } {
  if (serializedTextBytesOf(patch) <= budgetBytes) return { patch, omittedPaths: [] };
  const keptSections: string[] = [];
  const omittedPaths: string[] = [];
  let keptBytes = 0;
  for (const section of fileSectionsOf(patch)) {
    const sectionBytes = serializedTextBytesOf(section);
    if (omittedPaths.length === 0 && keptBytes + sectionBytes <= budgetBytes) {
      keptSections.push(section);
      keptBytes += sectionBytes;
      continue;
    }
    const omittedPath = pathOfSection(section);
    if (omittedPath === null) continue;
    omittedPaths.push(omittedPath);
  }
  return { patch: keptSections.join(''), omittedPaths };
}
