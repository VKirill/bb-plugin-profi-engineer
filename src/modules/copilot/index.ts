export {
  COPILOT_MODE_PREFIX,
  COPILOT_STATE_PREFIX,
  MAX_SEEN_HINT_FINGERPRINTS,
  type CopilotHint,
  type CopilotHintKind,
  type CopilotMode,
  type CopilotProposal,
  type CopilotProposalStatus,
  type CopilotRoute,
  type CopilotState,
  type LeadCycleState,
  type LeadStage,
  type ObserverModelTriple,
  type WatchWorkerDecision,
} from "./models/types.ts";

export {
  appendSuggestionToComposer,
  buildHintFingerprint,
  isRepeatedHint,
  normalizeCopilotMode,
  normalizeCopilotState,
  parseWatchWorkerOutput,
  resolveObserverModelTriple,
  type ComposerInsertableLike,
} from "./models/mode-state.ts";

export {
  buildWatchDraftCheckPrompt,
  buildWatchIdlePrompt,
  buildWatchWorkerInstructions,
  type WatchDraftCheckPromptInput,
  type WatchDraftMessage,
  type WatchIdlePromptInput,
} from "./models/watch-prompts.ts";

export {
  LEAD_STAGES,
  advanceLeadStage,
  canConfirmProposal,
  completeLeadStage,
  createDefaultLeadCycleState,
  formatLeadReturnSummary,
  mapHandoffStatusToLeadStage,
  parseLeadSummaryOutput,
  validateRelativePlanPath,
  type ConfirmProposalCheckResult,
  type LeadReturnSummaryInput,
  type LeadSummaryFallback,
  type ParsedLeadSummary,
  type ValidateRelativePlanPathResult,
} from "./models/lead-state.ts";

export {
  buildLeadModeInstructions,
  buildLeadSummaryPrompt,
  type LeadModeInstructionsInput,
  type LeadSummaryPromptInput,
} from "./models/lead-prompts.ts";
