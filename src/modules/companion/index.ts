export {
  BRIEF_SCOUT_TITLE_PREFIX,
  COMPANION_LOG,
  COMPANION_OWNER_PREFIX,
  COMPANION_PREFIX,
  COMPANION_REBIND_LOG,
  CONTINUE_OFFER_PREFIX,
  CONTINUE_OFFER_TTL_MS,
  EVENT_PAGE_SIZE,
  GLOSSARY_WORKER_TITLE_PREFIX,
  HISTORY_PREFIX,
  LEAD_EXECUTOR_ROLE,
  LEAD_SUMMARY_WORKER_TITLE_PREFIX,
  PROMPT_AUTOFILL_WORKER_TITLE_PREFIX,
  WATCH_WORKER_TITLE_PREFIX,
  MAX_COMPANION_CACHE,
  MAX_EVENT_PAGES,
  MAX_HISTORY_ENTRIES,
  RUBRIC_SCOUT_TITLE_PREFIX,
  extractFirstTextFromInput,
  formatMessagesForContext,
  hasCompanionMarker,
  isArchivedThreadRow,
  isProfiThreadRow,
  isProfiWorkerRow,
  unwrapMetadata,
  type AgentConfigureContextDeps,
  type CompanionHistoryGroup,
  type CompanionModeContextProvider,
  type CompanionOwnerBinding,
  type CompanionScoutLaunchArgs,
  type CompanionSummary,
  type ComposerRequestInput,
  type ContinueOffer,
  type ExtraWorkerRoleConfig,
  type ExtraWorkerRoleResult,
  type LeadBlockingRunSummary,
  type LeadConflictAction,
  type MainThreadContextInfo,
  type MainThreadReadResult,
  type RebindNoticeMetadata,
  type ResetCompanionResult,
  type SelectCompanionResult,
  type StartCompanionInput,
  type StartCompanionResult,
  type StoredHistoryEntry,
} from "./models/types.ts";
export {
  filterGroupedCompanions,
  groupAndSortCompanions,
  partitionCompanionGroups,
  type CompanionCandidate,
  type GroupAndSortCompanionsOptions,
} from "./models/history-grouping.ts";
export {
  buildAgentRebindNoticeMessage,
  formatRebindPromptBlock,
  type BuildAgentRebindNoticeParams,
} from "./models/rebind-notice.ts";
export {
  createCompanionRepository,
  type CompanionRepository,
} from "./server/repositories/companion-repository.ts";
export {
  createContinueOfferRepository,
  type ContinueOfferRepository,
  type SetContinueOfferInput,
} from "./server/repositories/continue-offer-repository.ts";
export {
  createMainThreadReader,
  type MainThreadReader,
  type ThreadSummaryInfo,
} from "./server/services/main-thread-reader.ts";
export {
  createCompanionLifecycleService,
  type CompanionLifecycleService,
  type CompanionLifecycleServiceDeps,
} from "./server/services/companion-lifecycle-service.ts";
export { createAgentConfigHandler } from "./server/services/agent-config-service.ts";
