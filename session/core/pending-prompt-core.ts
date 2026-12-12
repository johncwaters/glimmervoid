function nextPendingPromptToolName(
  currentKind: string | null,
  currentToolName: string | null,
  nextKind: string | null,
  incomingToolName: string | null,
  mayInheritCurrentToolName: boolean,
): string | null {
  if (nextKind !== "permission") return null;
  if (incomingToolName) return incomingToolName;
  if (mayInheritCurrentToolName && currentKind === "permission") return currentToolName;
  return null;
}

export { nextPendingPromptToolName };
