import type { StandardSchemaV1 } from "@get-bb/plugin-sdk/app";
import type {
  ArchiveCompanionResult,
  CompanionHistoryGroup,
  CompanionSummary,
  ContinueOffer,
  LeadBlockingRunSummary,
} from "./modules/companion/models/types";
import type { CopilotProposal, CopilotState } from "./modules/copilot/models/types";
import type { StoredPromptItem } from "./modules/prompts/models/types";
import type { DomainMasterySummary, StoredRoleProfile } from "./modules/session-brief/models/types";
import type { PersonaLens, ProfiCardPayload, ProfiPrefs, StoredGlossaryItem } from "./types";

function pass<T>(): StandardSchemaV1<T, T> {
  return {
    "~standard": {
      version: 1,
      vendor: "profi-engineer",
      validate: (value) => ({ value: value as T }),
    },
  };
}

export interface SetupOptionsData {
  envCatalogAvailable: boolean;
  envCatalogKeys: string[];
  geminiKeyReady: boolean;
  geminiKeySource: string;
}

export type {
  ArchiveCompanionResult,
  CompanionHistoryGroup,
  CompanionSummary,
  ContinueOffer,
  LeadBlockingRunSummary,
};

/**
 * Zero-dependency Standard Schema V1 read contract for frontend `experimental_useRpcQuery`.
 * Avoids bundling 198 KB of Zod into the browser while preserving exact TS types and BB cache tags.
 * Full Zod validation runs on the server via `src/contract.ts`.
 */
export const clientReadContract = {
  getPrefs: {
    input: pass<Record<string, never>>(),
    output: pass<ProfiPrefs>(),
    tags: () => ["prefs"] as const,
  },
  listSetupOptions: {
    input: pass<Record<string, never>>(),
    output: pass<SetupOptionsData>(),
    tags: () => ["setup"] as const,
  },
  getCompanion: {
    input: pass<{ scopeKey: string; mainThreadId?: string | null }>(),
    output: pass<{ companionThreadId: string | null }>(),
    tags: (input: { scopeKey: string }) => ["companion", `companion:${input.scopeKey}`] as const,
  },
  listCompanions: {
    input: pass<{
      scopeKey: string;
      mainThreadId?: string | null;
      projectId?: string | null;
      sectionId?: string | null;
    }>(),
    output: pass<{ items: CompanionSummary[] }>(),
    tags: (input: { scopeKey: string }) =>
      ["companion", `companion:${input.scopeKey}`, `history:${input.scopeKey}`] as const,
  },
  getContinueOffer: {
    input: pass<{ scopeKey: string }>(),
    output: pass<{ offer: ContinueOffer | null }>(),
    tags: (input: { scopeKey: string }) =>
      ["continue-offer", `continue-offer:${input.scopeKey}`] as const,
  },
  getCard: {
    input: pass<{ cardId: string }>(),
    output: pass<{ card: ProfiCardPayload | null }>(),
    tags: (input: { cardId: string }) => [`card:${input.cardId}`] as const,
  },
  getPersona: {
    input: pass<{ scopeKey: string; companionThreadId?: string | null }>(),
    output: pass<{ persona: PersonaLens | null }>(),
    tags: (input: { scopeKey: string }) => [`persona:${input.scopeKey}`] as const,
  },
  getDomainMastery: {
    input: pass<{ domain?: string | null }>(),
    output: pass<{ mastery: DomainMasterySummary }>(),
    tags: () => ["glossary"] as const,
  },
  listRoles: {
    input: pass<Record<string, never>>(),
    output: pass<{ items: StoredRoleProfile[] }>(),
    tags: () => ["roles"] as const,
  },
  listGlossary: {
    input: pass<Record<string, never>>(),
    output: pass<{ items: StoredGlossaryItem[] }>(),
    tags: () => ["glossary"] as const,
  },
  listPrompts: {
    input: pass<Record<string, never>>(),
    output: pass<{ items: StoredPromptItem[] }>(),
    tags: () => ["prompts"] as const,
  },
  getCopilotState: {
    input: pass<{ scopeKey: string }>(),
    output: pass<CopilotState>(),
    tags: (input: { scopeKey: string }) => ["copilot", `copilot:${input.scopeKey}`] as const,
  },
  getCopilotProposalStatus: {
    input: pass<{ scopeKey: string; proposalId: string }>(),
    output: pass<{ proposal: CopilotProposal | null; state: CopilotState }>(),
    tags: (input: { scopeKey: string }) => ["copilot", `copilot:${input.scopeKey}`] as const,
  },
} as const;
