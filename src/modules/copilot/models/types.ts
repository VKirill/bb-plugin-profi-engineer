export type { LeadBlockingRunSummary } from "../../companion/index.ts";

export type CopilotMode = "off" | "watch" | "lead";

export type CopilotHintKind = "risk" | "correction" | "tip";

export interface CopilotHint {
  id: string;
  kind: CopilotHintKind;
  message: string;
  suggestedPrompt?: string;
  fingerprint: string;
  createdAt: number;
  source: "idle" | "draft-check";
  turnKey?: string;
}

export type LeadStage = "explore" | "plan" | "improve" | "implement" | "verify" | "commit";

export type CopilotRoute = "self" | "left-thread" | "new-thread" | "handoff";

export type CopilotProposalStatus =
  | "pending"
  | "launching"
  | "running"
  | "awaiting_decision"
  | "completed"
  | "failed"
  | "rejected";

export interface CopilotProposal {
  id: string;
  scopeKey: string;
  mainThreadId?: string;
  companionThreadId?: string;
  route: CopilotRoute;
  stage: LeadStage;
  reason: string;
  prompt?: string;
  planPath?: string;
  planTitle?: string;
  status: CopilotProposalStatus;
  targetThreadId?: string;
  queuedMessageId?: string;
  /** Matched queue row, retained after dispatch when a mixed turn has no common plugin origin. */
  dispatchedMessageId?: string;
  /** Bound the request search when BB queued the message or returned a null sequence. */
  leftTurn?: { afterSeq: number; messageSequence?: number };
  handoffTaskId?: string;
  /** Plain-language pause reason shown while Handoff waits for an owner decision. */
  pauseReason?: string;
  /** Key of the currently active Handoff pause episode (cleared on resume). */
  activePauseKey?: string;
  /** Key of the pause episode already reported to the right chat (prevents duplicates across polls & reloads). */
  lastPauseNoticeKey?: string;
  summary?: string;
  /** Persisted until the companion accepts the return summary. */
  summaryPending?: boolean;
  error?: string;
  createdAt: number;
  updatedAt: number;
}

export interface LeadCycleState {
  currentStage: LeadStage;
  completedStages: LeadStage[];
  updatedAt: number;
}

export type WatchMessageSource = "owner" | "agent" | "system" | "profi-mandate";

export type WatchMandateStatus = "active" | "paused" | "completed" | "stopped";

export type WatchMandatePauseReason =
  | "owner_intervened"
  | "companion_rebound"
  | "thread_closed"
  | "watch_disabled"
  | "needs_owner"
  | "owner_paused"
  | "left_failed"
  | "left_interrupted"
  | "send_failed";

export type WatchMandateStopReason = "owner_stopped" | "limit_reached" | "agent_stopped";

export interface WatchMandateSummary {
  done: string;
  verified: string;
  remaining: string;
}

export interface WatchMandateState {
  mandateId: string;
  scopeKey: string;
  mainThreadId: string;
  companionThreadId: string;
  bindingEpoch: number;
  status: WatchMandateStatus;
  goal: string;
  doneCriteria: string;
  /** Exact visible text from the owner's own row(s) that started or resumed this mandate. */
  ownerRequestText: string;
  /** True when activation happened in a mixed queued dispatch containing non-owner rows. */
  activatedInMixedTurn?: boolean;
  /** Sensitive actions explicitly allowed by the owner in a pure (non-mixed) owner turn. */
  allowedSensitiveActions?: string[];
  sentCount: number;
  maxMessages: number;
  /** Turn key for which the last left-chat message was sent (enforces <= 1 message per turn). */
  lastSentForTurnKey?: string;
  /** Current trigger turn key eligible for sending (owner turn key or latest relayed left turn key). */
  currentTriggerTurnKey?: string;
  /** Queued message ID currently waiting in the left thread's queue. */
  pendingQueuedMessageId?: string;
  /** Recent queued message IDs created by this mandate (for reliable cancellation on Stop). */
  recentQueuedMessageIds?: string[];
  /** Recent message sequences sent to the left thread by this mandate. */
  sentMessageSequences?: number[];
  lastSentAt?: number;
  pauseReason?: WatchMandatePauseReason;
  pauseDetail?: string;
  stopReason?: WatchMandateStopReason;
  summary?: WatchMandateSummary;
  /** Tracks whether a post-owner-intervention pause notice was already relayed to Profi. */
  ownerInterventionNotified?: boolean;
  /** Last pending interaction ID already reported to the right chat (prevents duplicates across reloads). */
  lastNotifiedInteractionId?: string;
  /** Timestamp of the last direct bb thread tell from left chat that already unlocked a trigger turn. */
  lastDirectTellAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface WatchPendingTurn {
  turnKey: string;
  ownerMessage: string;
  messageSource?: WatchMessageSource;
  ownerTruncated?: boolean;
  agentReply: string;
  replyTruncated?: boolean;
  turnStartedAt?: number;
  turnEndedAt?: number;
  capturedAt: number;
}

export interface CopilotState {
  scopeKey: string;
  mode: CopilotMode;
  activeHint: CopilotHint | null;
  seenFingerprints: string[];
  lastCheckedTurnKey?: string;
  checking?: boolean;
  checkingSource?: CopilotHint["source"];
  watchPendingTurns?: WatchPendingTurn[];
  watchPendingCount?: number;
  watchRelayedTurnKeys?: string[];
  watchEnabledAt?: number;
  watchMandate?: WatchMandateState;
  leadCycle?: LeadCycleState;
  proposals?: CopilotProposal[];
  aifChatAvailable?: boolean;
  updatedAt: number;
}

// Only fixed diagnostics may reach the Watch logs.
export type WatchSilentReason =
  | "all_good"
  | "empty_output"
  | "malformed_json"
  | "invalid_payload"
  | "unknown_action"
  | "invalid_kind"
  | "empty_message";

export type WatchDraftCheckOutcome = "clean" | "hint" | "duplicate" | "error";

export type WatchWorkerDecision =
  | { action: "silent"; reason?: WatchSilentReason }
  | { action: "hint"; kind: CopilotHintKind; message: string; suggestedPrompt?: string };

export interface ObserverModelTriple {
  providerId: string;
  model: string;
  reasoningLevel: string;
}

export interface WatchRelayReceipt {
  scopeKey: string;
  threadId: string;
  queuedMessageId: string;
  turnKeys: string[];
  createdAt: number;
}

export const COPILOT_MODE_PREFIX = "copilot:mode:";
export const COPILOT_STATE_PREFIX = "copilot:state:";
export const WATCH_RECEIPTS_PREFIX = "copilot:watch-receipts:";
export const WATCH_MANDATE_PREFIX = "copilot:mandate:";
export const MAX_WATCH_MANDATE_RECENT_QUEUE_IDS = 12;
export const MAX_WATCH_MANDATE_SENT_SEQUENCES = 24;
export const MAX_WATCH_RELAY_RECEIPTS = 20;
export const MAX_SEEN_HINT_FINGERPRINTS = 30;
export const MAX_WATCH_PENDING_TURNS = 20;
/** Keep pending queue well inside BB's 256 KB per-key KV value cap alongside proposals & metadata. */
export const MAX_WATCH_PENDING_BYTES = 96 * 1024;
export const MAX_WATCH_RELAYED_TURN_KEYS = 30;
