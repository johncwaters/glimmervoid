const INVISIBLE_CHARACTERS = /[\p{Cf}\p{Zl}\p{Zp}]/gu;
const EDGE_MARKUP = /(?<![\p{L}\p{N}])[*_~`]+|[*_~`]+(?![\p{L}\p{N}])/gu;
const LINK_JOINTS = /(?<=[./:@#])(?=\S)/gu;
const ZERO_WIDTH_SPACE = String.fromCharCode(0x200b);

function unlinkedText(text: string): string {
  return text.replace(INVISIBLE_CHARACTERS, '').replace(EDGE_MARKUP, '').replace(LINK_JOINTS, ZERO_WIDTH_SPACE).trim();
}

function alertedNameOf(machineName: string, sessionName: string): string {
  return `${unlinkedText(machineName)}: ${unlinkedText(sessionName) || 'a session'}`;
}

export { alertedNameOf, unlinkedText };
