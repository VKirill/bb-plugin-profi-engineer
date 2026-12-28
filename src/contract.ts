import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { MAX_GLOSSARY_IMPORT_BATCH } from "./modules/glossary/index.ts";

export const PREFS_CHANGED_EVENT = "prefs-changed";
export const COMPANION_CHANGED_EVENT = "companion-changed";
export const GLOSSARY_CHANGED_EVENT = "glossary-changed";
export const PERSONA_CHANGED_EVENT = "persona-changed";
export const PROMPTS_CHANGED_EVENT = "prompts-changed";
export const COPILOT_CHANGED_EVENT = "profi:copilot-changed";
export const CONTINUE_OFFER_CHANGED_EVENT = "profi:continue-offer-changed";

const personaLensSchema = z.object({
  mode: z.enum(["auto", "manual"]),
  role: z.string(),
  domain: z.string(),
  vocabularyFocus: z.string(),
  qualityCriteria: z.array(z.string()).optional(),
  redFlags: z.array(z.string()).optional(),
  craftTerms: z.array(z.string()).optional(),
  contextSnapshot: z.string().optional(),
  compiledBy: z.string().optional(),
  status: z.enum(["loading", "ready", "error"]).optional(),
  updatedAt: z.number(),
});

const domainMasterySchema = z.object({
  domain: z.string(),
  level: z.enum(["novice", "learning", "confident"]),
  levelLabel: z.string(),
  totalTerms: z.number(),
  masteredCount: z.number(),
  usedTotal: z.number(),
  knownTerms: z.array(z.string()),
  learningTerms: z.array(z.string()),
  guidance: z.string(),
});

const storedRoleProfileSchema = z.object({
  id: z.string(),
  role: z.string(),
  domain: z.string(),
  vocabularyFocus: z.string(),
  qualityCriteria: z.array(z.string()),
  redFlags: z.array(z.string()),
  craftTerms: z.array(z.string()),
  aliases: z.array(z.string()).optional(),
  evolutionCount: z.number().optional(),
  compiledBy: z.string().optional(),
  usedCount: z.number(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const cardGlossaryEntrySchema = z.object({
  term: z.string(),
  en: z.string().optional(),
  meaning: z.string(),
  action: z.string().optional(),
  domain: z.string().optional(),
});

const storedGlossaryItemSchema = cardGlossaryEntrySchema.extend({
  id: z.string(),
  domain: z.string(),
  role: z.string(),
  usedCount: z.number(),
  mastered: z.boolean().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const storedPromptItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  prompt: z.string(),
  category: z.string(),
  note: z.string().optional(),
  pinned: z.boolean(),
  source: z.enum(["user", "agent"]),
  usedCount: z.number(),
  titleIsTemporary: z.boolean().optional(),
  categoryIsDefault: z.boolean().optional(),
  autofillStatus: z.enum(["pending", "failed"]).optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const prefsSchema = z.object({
  providerId: z.string(),
  model: z.string(),
  reasoningLevel: z.string(),
  glossaryProviderId: z.string(),
  glossaryModel: z.string(),
  glossaryReasoningLevel: z.string(),
  copilotProviderId: z.string(),
  copilotModel: z.string(),
  copilotReasoningLevel: z.string(),
  userProfile: z.string(),
  geminiKeyCatalog: z.string(),
  hasManualGeminiKey: z.boolean(),
  liveModel: z.enum([
    "gemini-3.8-live",
    "gemini-4-live",
    "gemini-3.8-live-extended-thinking",
    "gemini-2.5-flash-native-audio-latest",
  ]),
  voiceName: z.enum(["Charon", "Puck", "Fenrir", "Kore", "Aoede"]),
  autoOpenOnNewThread: z.boolean(),
  defaultSendMode: z.enum(["draft", "send"]),
  contextMessagesLimit: z.number(),
  watchMandateMaxMessages: z.number(),
  uiLocale: z.enum(["auto", "en", "ru"]),
});

const termItemSchema = z.object({
  name: z.string(),
  en: z.string().optional(),
  desc: z.string(),
  recommended: z.boolean().optional(),
  mockupHtml: z.string().optional(),
  visualQuery: z.string().optional(),
  svgKey: z.string().optional(),
  imageUrl: z.string().optional(),
  imageCaption: z.string().optional(),
});

const styleVariantSchema = z.object({
  title: z.string(),
  tag: z.string().optional(),
  desc: z.string(),
  recommended: z.boolean().optional(),
  mockupHtml: z.string().optional(),
  visualQuery: z.string().optional(),
  svgKey: z.string().optional(),
  imageUrl: z.string().optional(),
  imageCaption: z.string().optional(),
  prompt: z.string(),
});

const leadStageSchema = z.enum(["explore", "plan", "improve", "implement", "verify", "commit"]);

const copilotRouteSchema = z.enum(["self", "left-thread", "new-thread", "handoff"]);

const cardProposalSchema = z.object({
  proposalId: z.string(),
  scopeKey: z.string(),
  route: copilotRouteSchema,
  stage: leadStageSchema,
  reason: z.string(),
  prompt: z.string().optional(),
  planPath: z.string().optional(),
  planTitle: z.string().optional(),
  aifChatAvailable: z.boolean().optional(),
});

const cardSchema = z.object({
  id: z.string(),
  kind: z.enum([
    "style-gallery",
    "term-picker",
    "before-after",
    "visual-card",
    "prompt-bridge",
    "critic",
    "route-proposal",
  ]),
  title: z.string(),
  subtitle: z.string().optional(),
  mainThreadId: z.string().nullable().optional(),
  role: z.string().optional(),
  domain: z.string().optional(),
  glossary: z.array(cardGlossaryEntrySchema).optional(),
  repeatGlossary: z.array(cardGlossaryEntrySchema).optional(),
  glossaryStatus: z.enum(["loading", "done", "error"]).optional(),
  glossaryModelLabel: z.string().optional(),
  variants: z.array(styleVariantSchema).optional(),
  terms: z.array(termItemSchema).optional(),
  prompt: z.string().optional(),
  before: z.string().optional(),
  after: z.string().optional(),
  svgKey: z.string().optional(),
  imageUrl: z.string().optional(),
  imageCaption: z.string().optional(),
  mockupHtml: z.string().optional(),
  score: z.number().optional(),
  weaknesses: z.array(z.string()).optional(),
  proposal: cardProposalSchema.optional(),
  speechText: z.string().optional(),
  createdAt: z.number(),
});

const composerRequestSchema = z
  .object({
    projectId: z.string().min(1),
    providerId: z.string().min(1),
    model: z.string().min(1),
    reasoningLevel: z.string().min(1),
    permissionMode: z.string().min(1),
    serviceTier: z.string().optional(),
    sessionOptions: z.record(z.string(), z.unknown()).optional(),
    executionInputSources: z.record(z.string(), z.unknown()).optional(),
    environment: z.unknown(),
    input: z.array(z.unknown()),
    sendAt: z.number().optional(),
    pluginSubmission: z
      .object({
        pluginId: z.string(),
        data: z.unknown(),
      })
      .optional(),
  })
  .passthrough();

export const companionHistoryGroupSchema = z.enum([
  "this-thread",
  "this-section",
  "whole-project",
]);

export const leadConflictActionSchema = z.enum(["stop-tracking"]);

export const leadBlockingRunSchema = z.object({
  proposalId: z.string(),
  scopeKey: z.string(),
  mainThreadId: z.string().nullable().optional(),
  stage: z.string(),
  route: z.string(),
  status: z.string(),
  title: z.string().optional(),
  handoffTaskId: z.string().optional(),
});

export const continueOfferSchema = z.object({
  scopeKey: z.string(),
  companionThreadId: z.string(),
  companionTitle: z.string(),
  sourceScopeKey: z.string().nullable().optional(),
  cardId: z.string().nullable().optional(),
  createdAt: z.number(),
  expiresAt: z.number(),
});

export const getContinueOfferInputSchema = z.object({
  scopeKey: z.string().min(1),
});

export const getContinueOfferOutputSchema = z.object({
  offer: continueOfferSchema.nullable(),
});

export const registerContinueOfferInputSchema = z.object({
  scopeKey: z.string().min(1),
  companionThreadId: z.string().min(1),
  companionTitle: z.string().optional(),
  sourceScopeKey: z.string().nullable().optional(),
  cardId: z.string().nullable().optional(),
  submittedAt: z.number().optional(),
  promptPreview: z.string().optional(),
});

export const registerContinueOfferOutputSchema = z.object({
  offer: continueOfferSchema.nullable(),
});

export const dismissContinueOfferInputSchema = z.object({
  scopeKey: z.string().min(1),
});

export const dismissContinueOfferOutputSchema = z.object({
  ok: z.boolean(),
});

const companionSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  createdAt: z.number(),
  isActive: z.boolean(),
  updatedAt: z.number().optional(),
  group: companionHistoryGroupSchema.optional(),
  boundScopeKey: z.string().nullable().optional(),
  boundMainThreadId: z.string().nullable().optional(),
  boundMainTitle: z.string().nullable().optional(),
  sectionId: z.string().nullable().optional(),
  legacyLifecycleOwnerId: z.string().nullable().optional(),
});

const copilotModeSchema = z.enum(["off", "watch", "lead"]);

const copilotHintKindSchema = z.enum(["risk", "correction", "tip"]);

const copilotHintSchema = z.object({
  id: z.string(),
  kind: copilotHintKindSchema,
  message: z.string(),
  suggestedPrompt: z.string().optional(),
  fingerprint: z.string(),
  createdAt: z.number(),
  source: z.enum(["idle", "draft-check"]),
  turnKey: z.string().optional(),
});

const copilotProposalStatusSchema = z.enum([
  "pending",
  "launching",
  "running",
  "awaiting_decision",
  "completed",
  "failed",
  "rejected",
]);

const copilotProposalSchema = z.object({
  id: z.string(),
  scopeKey: z.string(),
  mainThreadId: z.string().optional(),
  companionThreadId: z.string().optional(),
  route: copilotRouteSchema,
  stage: leadStageSchema,
  reason: z.string(),
  prompt: z.string().optional(),
  planPath: z.string().optional(),
  planTitle: z.string().optional(),
  status: copilotProposalStatusSchema,
  targetThreadId: z.string().optional(),
  queuedMessageId: z.string().optional(),
  dispatchedMessageId: z.string().optional(),
  leftTurn: z.object({ afterSeq: z.number(), messageSequence: z.number().optional() }).optional(),
  handoffTaskId: z.string().optional(),
  pauseReason: z.string().optional(),
  activePauseKey: z.string().optional(),
  lastPauseNoticeKey: z.string().optional(),
  summary: z.string().optional(),
  error: z.string().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const leadCycleStateSchema = z.object({
  currentStage: leadStageSchema,
  completedStages: z.array(leadStageSchema),
  updatedAt: z.number(),
});

const watchMandateSummarySchema = z.object({
  done: z.string(),
  verified: z.string(),
  remaining: z.string(),
});

const watchMandateStateSchema = z.object({
  mandateId: z.string(),
  scopeKey: z.string(),
  mainThreadId: z.string(),
  companionThreadId: z.string(),
  bindingEpoch: z.number(),
  status: z.enum(["active", "paused", "completed", "stopped"]),
  goal: z.string(),
  doneCriteria: z.string(),
  ownerRequestText: z.string(),
  activatedInMixedTurn: z.boolean().optional(),
  allowedSensitiveActions: z.array(z.string()).optional(),
  sentCount: z.number(),
  maxMessages: z.number(),
  lastSentForTurnKey: z.string().optional(),
  currentTriggerTurnKey: z.string().optional(),
  pendingQueuedMessageId: z.string().optional(),
  recentQueuedMessageIds: z.array(z.string()).optional(),
  sentMessageSequences: z.array(z.number()).optional(),
  lastSentAt: z.number().optional(),
  pauseReason: z
    .enum([
      "owner_intervened",
      "companion_rebound",
      "thread_closed",
      "watch_disabled",
      "needs_owner",
      "owner_paused",
      "left_failed",
      "left_interrupted",
      "send_failed",
    ])
    .optional(),
  pauseDetail: z.string().optional(),
  stopReason: z.enum(["owner_stopped", "limit_reached", "agent_stopped"]).optional(),
  summary: watchMandateSummarySchema.optional(),
  ownerInterventionNotified: z.boolean().optional(),
  lastNotifiedInteractionId: z.string().optional(),
  lastDirectTellAt: z.number().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const copilotStateSchema = z.object({
  scopeKey: z.string(),
  mode: copilotModeSchema,
  activeHint: copilotHintSchema.nullable(),
  seenFingerprints: z.array(z.string()),
  lastCheckedTurnKey: z.string().optional(),
  checking: z.boolean().optional(),
  checkingSource: copilotHintSchema.shape.source.optional(),
  watchPendingCount: z.number().optional(),
  watchRelayedTurnKeys: z.array(z.string()).optional(),
  watchEnabledAt: z.number().optional(),
  watchMandate: watchMandateStateSchema.optional(),
  leadCycle: leadCycleStateSchema.optional(),
  proposals: z.array(copilotProposalSchema).optional(),
  aifChatAvailable: z.boolean().optional(),
  updatedAt: z.number(),
});

export const rpcContract = defineRpcContract({
  getPrefs: {
    input: z.object({}),
    output: prefsSchema,
    tags: () => ["prefs"],
  },
  setPrefs: {
    input: z.object({
      providerId: z.string().optional(),
      model: z.string().optional(),
      reasoningLevel: z.string().optional(),
      glossaryProviderId: z.string().optional(),
      glossaryModel: z.string().optional(),
      glossaryReasoningLevel: z.string().optional(),
      copilotProviderId: z.string().optional(),
      copilotModel: z.string().optional(),
      copilotReasoningLevel: z.string().optional(),
      userProfile: z.string().optional(),
      geminiKeyCatalog: z.string().optional(),
      manualGeminiKey: z.string().optional(),
      clearManualGeminiKey: z.boolean().optional(),
      liveModel: z
        .enum([
          "gemini-3.8-live",
          "gemini-4-live",
          "gemini-3.8-live-extended-thinking",
          "gemini-2.5-flash-native-audio-latest",
        ])
        .optional(),
      voiceName: z.enum(["Charon", "Puck", "Fenrir", "Kore", "Aoede"]).optional(),
      autoOpenOnNewThread: z.boolean().optional(),
      defaultSendMode: z.enum(["draft", "send"]).optional(),
      contextMessagesLimit: z.number().optional(),
      watchMandateMaxMessages: z.number().int().min(1).max(200).optional(),
      uiLocale: z.enum(["auto", "en", "ru"]).optional(),
    }),
    output: prefsSchema,
  },
  listSetupOptions: {
    input: z.object({}),
    output: z.object({
      envCatalogAvailable: z.boolean(),
      envCatalogKeys: z.array(z.string()),
      geminiKeyReady: z.boolean(),
      geminiKeySource: z.string(),
    }),
    tags: () => ["setup"],
  },
  getCompanion: {
    input: z.object({
      scopeKey: z.string(),
      mainThreadId: z.string().nullable().optional(),
    }),
    output: z.object({
      companionThreadId: z.string().nullable(),
    }),
    tags: (input) => ["companion", `companion:${input.scopeKey}`],
  },
  listCompanions: {
    input: z.object({
      scopeKey: z.string(),
      mainThreadId: z.string().nullable().optional(),
      projectId: z.string().nullable().optional(),
      sectionId: z.string().nullable().optional(),
    }),
    output: z.object({
      items: z.array(companionSummarySchema),
    }),
    tags: (input) => ["companion", `companion:${input.scopeKey}`, `history:${input.scopeKey}`],
  },
  selectCompanion: {
    input: z.object({
      scopeKey: z.string(),
      companionThreadId: z.string().min(1),
      projectId: z.string().nullable().optional(),
      sectionId: z.string().nullable().optional(),
      leadConflictAction: leadConflictActionSchema.optional(),
    }),
    output: z.object({
      companionThreadId: z.string().nullable(),
      status: z.enum(["selected", "blocked_by_lead"]).optional(),
      transferredFromScopeKey: z.string().nullable().optional(),
      companionBusy: z.boolean().optional(),
      legacyLifecycleWarning: z.boolean().optional(),
      blockingRuns: z.array(leadBlockingRunSchema).optional(),
    }),
  },
  startCompanion: {
    input: z.object({
      scopeKey: z.string(),
      mainThreadId: z.string().nullable(),
      projectId: z.string().nullable(),
      sectionId: z.string().nullable().optional(),
      prompt: z.string().min(1).optional(),
      composerRequest: composerRequestSchema.optional(),
      mainDraftText: z.string().optional(),
      forceFresh: z.boolean().optional(),
      leadConflictAction: leadConflictActionSchema.optional(),
    }),
    output: z.object({
      companionThreadId: z.string().nullable(),
      status: z.enum(["started", "blocked_by_lead"]).optional(),
      blockingRuns: z.array(leadBlockingRunSchema).optional(),
    }),
  },
  resetCompanion: {
    input: z.object({
      scopeKey: z.string(),
      leadConflictAction: leadConflictActionSchema.optional(),
    }),
    output: z.object({
      ok: z.boolean(),
      status: z.enum(["reset", "blocked_by_lead"]).optional(),
      blockingRuns: z.array(leadBlockingRunSchema).optional(),
    }),
  },
  archiveCompanion: {
    input: z.object({
      companionThreadId: z.string().min(1),
      leadConflictAction: leadConflictActionSchema.optional(),
    }),
    output: z.object({
      ok: z.boolean(),
      status: z.enum(["archived", "blocked_by_lead"]),
      companionThreadId: z.string(),
      blockingRuns: z.array(leadBlockingRunSchema).optional(),
    }),
  },
  getContinueOffer: {
    input: getContinueOfferInputSchema,
    output: getContinueOfferOutputSchema,
    tags: (input) => ["continue-offer", `continue-offer:${input.scopeKey}`],
  },
  registerContinueOffer: {
    input: registerContinueOfferInputSchema,
    output: registerContinueOfferOutputSchema,
  },
  dismissContinueOffer: {
    input: dismissContinueOfferInputSchema,
    output: dismissContinueOfferOutputSchema,
  },
  syncMainDraft: {
    input: z.object({
      companionThreadId: z.string().min(1),
      mainDraftText: z.string(),
      scopeKey: z.string().optional(),
    }),
    output: z.object({ ok: z.boolean() }),
  },
  getCard: {
    input: z.object({
      cardId: z.string(),
    }),
    output: z.object({
      card: cardSchema.nullable(),
    }),
    tags: (input) => [`card:${input.cardId}`],
  },
  createLiveSession: {
    input: z.object({
      mainThreadId: z.string().nullable(),
      projectId: z.string().nullable().optional(),
      mainDraftText: z.string().optional(),
      projectName: z.string().optional(),
    }),
    output: z.object({
      ok: z.boolean(),
      error: z.string().optional(),
      token: z.string().optional(),
      model: z.string().optional(),
      voiceName: z.string().optional(),
      systemInstruction: z.string().optional(),
      defaultSendMode: z.enum(["draft", "send"]).optional(),
    }),
  },
  synthesizeTts: {
    input: z.object({
      text: z.string().min(1),
    }),
    output: z.object({
      ok: z.boolean(),
      error: z.string().optional(),
      audioBase64: z.string().optional(),
      mimeType: z.string().optional(),
    }),
  },
  searchTermImage: {
    input: z.object({
      query: z.string().min(1),
    }),
    output: z.object({
      imageUrl: z.string().nullable(),
      caption: z.string().nullable(),
    }),
  },
  getPersona: {
    input: z.object({
      scopeKey: z.string(),
      companionThreadId: z.string().nullable().optional(),
    }),
    output: z.object({
      persona: personaLensSchema.nullable(),
    }),
    tags: (input) => [`persona:${input.scopeKey}`],
  },
  setPersona: {
    input: z.object({
      scopeKey: z.string(),
      companionThreadId: z.string().nullable().optional(),
      mode: z.enum(["auto", "manual"]),
      role: z.string().optional(),
      domain: z.string().optional(),
      vocabularyFocus: z.string().optional(),
      qualityCriteria: z.array(z.string()).optional(),
      redFlags: z.array(z.string()).optional(),
      craftTerms: z.array(z.string()).optional(),
      compileRubric: z.boolean().optional(),
    }),
    output: z.object({
      persona: personaLensSchema.nullable(),
    }),
  },
  prepareSessionBrief: {
    input: z.object({
      scopeKey: z.string(),
      mainThreadId: z.string().nullable(),
      projectId: z.string().nullable().optional(),
      companionThreadId: z.string().nullable().optional(),
      mainDraftText: z.string().optional(),
      force: z.boolean().optional(),
    }),
    output: z.object({
      status: z.enum(["loading", "ready", "skipped"]),
      persona: personaLensSchema.nullable(),
    }),
  },
  getDomainMastery: {
    input: z.object({
      domain: z.string().nullable().optional(),
    }),
    output: z.object({
      mastery: domainMasterySchema,
    }),
    tags: () => ["glossary"],
  },
  listRoles: {
    input: z.object({}),
    output: z.object({
      items: z.array(storedRoleProfileSchema),
    }),
    tags: () => ["roles"],
  },
  selectSavedRole: {
    input: z.object({
      scopeKey: z.string(),
      companionThreadId: z.string().nullable().optional(),
      roleId: z.string().min(1),
    }),
    output: z.object({
      persona: personaLensSchema.nullable(),
    }),
  },
  deleteSavedRole: {
    input: z.object({
      id: z.string().min(1),
    }),
    output: z.object({ ok: z.boolean() }),
  },
  consolidateRoles: {
    input: z.object({}),
    output: z.object({
      mergedCount: z.number(),
      totalRoles: z.number(),
    }),
  },
  listGlossary: {
    input: z.object({}),
    output: z.object({
      items: z.array(storedGlossaryItemSchema),
    }),
    tags: () => ["glossary"],
  },
  toggleGlossaryMastered: {
    input: z.object({
      id: z.string().min(1),
      mastered: z.boolean(),
    }),
    output: z.object({ ok: z.boolean() }),
  },
  deleteGlossaryTerm: {
    input: z.object({
      id: z.string().min(1),
    }),
    output: z.object({ ok: z.boolean() }),
  },
  updateGlossaryTerm: {
    input: z.object({
      id: z.string().min(1),
      term: z.string().min(1).optional(),
      en: z.string().optional(),
      meaning: z.string().min(1).optional(),
      action: z.string().optional(),
      domain: z.string().min(1).optional(),
    }),
    output: z.object({ ok: z.boolean() }),
  },
  recordGlossaryUse: {
    input: z.object({
      terms: z.array(z.string().min(1)),
    }),
    output: z.object({ ok: z.boolean() }),
  },
  importGlossary: {
    input: z.object({
      items: z.array(storedGlossaryItemSchema).max(MAX_GLOSSARY_IMPORT_BATCH),
    }),
    output: z.object({
      inserted: z.number(),
      updated: z.number(),
      skipped: z.number(),
      duplicates: z.array(
        z.object({
          droppedId: z.string(),
          keptId: z.string(),
          term: z.string(),
        }),
      ),
      total: z.number(),
    }),
  },
  listPrompts: {
    input: z.object({}),
    output: z.object({
      items: z.array(storedPromptItemSchema),
    }),
    tags: () => ["prompts"],
  },
  savePrompt: {
    input: z.object({
      id: z.string().min(1).optional(),
      title: z.string().optional(),
      prompt: z.string().min(1),
      category: z.string().optional(),
      note: z.string().optional(),
      pinned: z.boolean().optional(),
      source: z.enum(["user", "agent"]).optional(),
      autoFill: z.boolean().optional(),
      projectId: z.string().optional(),
    }),
    output: z.object({
      item: storedPromptItemSchema,
      created: z.boolean(),
    }),
  },
  autofillPrompt: {
    input: z.object({
      id: z.string().min(1),
      projectId: z.string().optional(),
    }),
    output: z.object({
      ok: z.boolean(),
      started: z.boolean(),
      reason: z
        .enum(["not-found", "nothing-to-fill", "no-fast-model", "no-project", "already-pending"])
        .optional(),
      item: storedPromptItemSchema.optional(),
    }),
  },
  deletePrompt: {
    input: z.object({
      id: z.string().min(1),
    }),
    output: z.object({ ok: z.boolean() }),
  },
  togglePromptPinned: {
    input: z.object({
      id: z.string().min(1),
      pinned: z.boolean(),
    }),
    output: z.object({ ok: z.boolean() }),
  },
  recordPromptUse: {
    input: z.object({
      id: z.string().min(1),
    }),
    output: z.object({ ok: z.boolean() }),
  },
  getCopilotState: {
    input: z.object({
      scopeKey: z.string().min(1),
    }),
    output: copilotStateSchema,
    tags: ({ scopeKey }) => ["copilot", `copilot:${scopeKey}`],
  },
  setCopilotMode: {
    input: z.object({
      scopeKey: z.string().min(1),
      mode: copilotModeSchema,
      mainThreadId: z.string().optional(),
    }),
    output: copilotStateSchema,
  },
  dismissCopilotHint: {
    input: z.object({
      scopeKey: z.string().min(1),
      hintId: z.string().optional(),
    }),
    output: copilotStateSchema,
  },
  checkCopilotDraft: {
    input: z.object({
      scopeKey: z.string().min(1),
      mainThreadId: z.string().min(1),
      draftText: z.string().min(1).max(16000),
      locale: z.enum(["en", "ru"]).optional(),
    }),
    output: z.object({
      ok: z.boolean(),
      outcome: z.enum(["clean", "hint", "duplicate", "error"]).optional(),
      state: copilotStateSchema,
      error: z.string().optional(),
    }),
  },
  confirmCopilotProposal: {
    input: z.object({
      scopeKey: z.string().min(1),
      proposalId: z.string().min(1),
      locale: z.enum(["en", "ru"]).optional(),
    }),
    output: z.object({
      ok: z.boolean(),
      alreadyLaunched: z.boolean().optional(),
      proposal: copilotProposalSchema.optional(),
      state: copilotStateSchema,
      error: z.string().optional(),
    }),
  },
  rejectCopilotProposal: {
    input: z.object({
      scopeKey: z.string().min(1),
      proposalId: z.string().min(1),
    }),
    output: z.object({
      ok: z.boolean(),
      proposal: copilotProposalSchema.optional(),
      state: copilotStateSchema,
      error: z.string().optional(),
    }),
  },
  setLeadStage: {
    input: z.object({
      scopeKey: z.string().min(1),
      stage: leadStageSchema,
    }),
    output: copilotStateSchema,
  },
  getCopilotProposalStatus: {
    input: z.object({
      scopeKey: z.string().min(1),
      proposalId: z.string().min(1),
    }),
    output: z.object({
      proposal: copilotProposalSchema.nullable(),
      state: copilotStateSchema,
    }),
    tags: ({ scopeKey }) => ["copilot", `copilot:${scopeKey}`],
  },
  stopWatchMandate: {
    input: z.object({
      scopeKey: z.string().min(1),
    }),
    output: z.object({
      ok: z.boolean(),
      cancelledQueuedCount: z.number(),
      state: copilotStateSchema,
    }),
  },
});
