interface AgentCapabilities {
  hooks: boolean;
  awaitingInput: boolean;
  backgroundAgents: boolean;
  resume: boolean;
  planLimits: boolean;
  saneYolo: boolean;
  compactQuiet: boolean;
  headless: boolean;
  subagentTurnStops?: boolean;
  announcesFinishedBackgroundWork?: boolean;
  ptyInitialPrompt?: boolean;
  toolHookContext?: boolean;
  resumeNoteByHook?: boolean;
}

export type { AgentCapabilities };
