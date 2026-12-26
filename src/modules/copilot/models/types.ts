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
  | "completed"
  | "failed"
  | "rejected";

export interface CopilotProposal {
  id: string;
  scopeKey: string;
  mainThreadId?: string;
  route: CopilotRoute;
  stage: LeadStage;
  reason: string;
  prompt?: string;
  planPath?: string;
  planTitle?: string;
  status: CopilotProposalStatus;
  targetThreadId?: string;
  handoffTaskId?: string;
  summary?: string;
  error?: string;
  createdAt: number;
  updatedAt: number;
}

export interface LeadCycleState {
  currentStage: LeadStage;
  completedStages: LeadStage[];
  updatedAt: number;
}

export interface CopilotState {
  scopeKey: string;
  mode: CopilotMode;
  activeHint: CopilotHint | null;
  seenFingerprints: string[];
  lastCheckedTurnKey?: string;
  checking?: boolean;
  leadCycle?: LeadCycleState;
  proposals?: CopilotProposal[];
  aifChatAvailable?: boolean;
  updatedAt: number;
}

export type WatchWorkerDecision =
  | { action: "silent"; reason?: string }
  | { action: "hint"; kind: CopilotHintKind; message: string; suggestedPrompt?: string };

export interface ObserverModelTriple {
  providerId: string;
  model: string;
  reasoningLevel: string;
}

export const COPILOT_MODE_PREFIX = "copilot:mode:";
export const COPILOT_STATE_PREFIX = "copilot:state:";
export const MAX_SEEN_HINT_FINGERPRINTS = 30;
