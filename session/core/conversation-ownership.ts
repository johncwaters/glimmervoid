import type { HookPayload } from "../../shared/contracts/index.ts";

interface ConversationReport {
  conversationId: unknown;
  event: string;
  signal: string | null;
  payload: HookPayload;
}

interface ConversationOwnership {
  admits(report: ConversationReport): boolean;
  claim(conversationId: string): void;
  endTurn(): void;
}

const TOOL_CALL_EVENTS: ReadonlySet<string> = new Set(["pretooluse", "posttooluse"]);

function createConversationOwnership(): ConversationOwnership {
  const foreignConversationIds = new Set<string>();
  const formerOwnerIds = new Set<string>();
  let ownerConversationId: string | null = null;
  let isTurnOpen = false;

  function claim(conversationId: string): void {
    foreignConversationIds.delete(conversationId);
    if (conversationId === ownerConversationId) return;
    if (ownerConversationId !== null) formerOwnerIds.add(ownerConversationId);
    ownerConversationId = conversationId;
    isTurnOpen = false;
  }

  function reclaim(conversationId: string): void {
    const displacedOwnerId = ownerConversationId;
    const wasDisplacedMidTurn = isTurnOpen;
    claim(conversationId);
    if (displacedOwnerId === null || !wasDisplacedMidTurn) return;
    formerOwnerIds.delete(displacedOwnerId);
    foreignConversationIds.add(displacedOwnerId);
  }

  function canTakeOver(conversationId: string, signal: string | null, source: string): boolean {
    if (ownerConversationId === null) return true;
    if (signal === "session-start" && source === "clear") return true;
    if (isTurnOpen || foreignConversationIds.has(conversationId)) return false;
    return signal === "resume" || (signal === "session-start" && source !== "compact");
  }

  function takesOwnership(conversationId: string, signal: string | null, source: string): boolean {
    if (conversationId === ownerConversationId) return true;
    if (signal === "resume" && formerOwnerIds.has(conversationId)) {
      reclaim(conversationId);
      return true;
    }
    if (canTakeOver(conversationId, signal, source)) {
      claim(conversationId);
      return true;
    }
    if (isTurnOpen && !formerOwnerIds.has(conversationId)) foreignConversationIds.add(conversationId);
    return false;
  }

  function admits({ conversationId, event, signal, payload }: ConversationReport): boolean {
    if (typeof conversationId !== "string" || conversationId === "") return true;
    if (!takesOwnership(conversationId, signal, String(payload.source || "").toLowerCase())) return false;
    const isOwnToolCall = TOOL_CALL_EVENTS.has(event.toLowerCase()) && !payload.agent_id;
    if (signal === "resume" || isOwnToolCall) isTurnOpen = true;
    if (signal === "ready" || signal === "session-end") isTurnOpen = false;
    return true;
  }

  return { admits, claim, endTurn: () => { isTurnOpen = false; } };
}

export { createConversationOwnership };
export type { ConversationOwnership };
