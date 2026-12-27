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
  type WatchDraftCheckOutcome,
  type WatchSilentReason,
  type WatchWorkerDecision,
} from "./models/types.ts";

export {
  appendSuggestionToComposer,
  buildHintFingerprint,
  isRepeatedHint,
  isWatchParseErrorReason,
  matchesCheckedDraft,
  normalizeCopilotMode,
  normalizeCopilotState,
  parseWatchWorkerOutput,
  resolveDraftBoundValue,
  resolveObserverModelTriple,
  runOptimisticDismiss,
  visibleWatchHint,
  type ComposerInsertableLike,
  type DraftBoundValue,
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
  formatHandoffManualReviewReason,
  formatLeadPauseNotice,
  formatLeadReturnSummary,
  formatRetryAfterLabel,
  mapHandoffStatusToLeadStage,
  parseLeadSummaryOutput,
  progressLeadStage,
  validateRelativePlanPath,
  type ConfirmProposalCheckResult,
  type LeadPauseNoticeInput,
  type LeadReturnSummaryInput,
  type LeadSummaryFallback,
  type ParsedLeadSummary,
  type ValidateRelativePlanPathResult,
} from "./models/lead-state.ts";

export {
  buildLeadModeInstructions,
  buildLeadSummaryPrompt,
  buildLiveLeadActivationMessage,
  type LeadModeInstructionsInput,
  type LeadSummaryPromptInput,
} from "./models/lead-prompts.ts";

export { createCopilotModeService } from "./server/services/copilot-mode-service.ts";
