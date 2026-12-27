export {
  BRIEF_SCOUT_TITLE_PREFIX,
  COMPANION_PREFIX,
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
  isProfiThreadRow,
  isProfiWorkerRow,
  unwrapMetadata,
  type AgentConfigureContextDeps,
  type CompanionModeContextProvider,
  type CompanionScoutLaunchArgs,
  type CompanionSummary,
  type ComposerRequestInput,
  type ExtraWorkerRoleConfig,
  type ExtraWorkerRoleResult,
  type MainThreadContextInfo,
  type MainThreadReadResult,
  type StartCompanionInput,
  type StoredHistoryEntry,
} from "./models/types.ts";
export {
  createCompanionRepository,
  type CompanionRepository,
} from "./server/repositories/companion-repository.ts";
export {
  createMainThreadReader,
  type MainThreadReader,
} from "./server/services/main-thread-reader.ts";
export {
  createCompanionLifecycleService,
  type CompanionLifecycleService,
  type CompanionLifecycleServiceDeps,
} from "./server/services/companion-lifecycle-service.ts";
export { createAgentConfigHandler } from "./server/services/agent-config-service.ts";
