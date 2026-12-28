import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { COPILOT_CHANGED_EVENT } from "../../../../events.ts";
import { createDefaultLeadCycleState, progressLeadStage } from "../../models/lead-state.ts";
import { normalizeCopilotMode, normalizeCopilotState } from "../../models/mode-state.ts";
import {
  COPILOT_MODE_PREFIX,
  COPILOT_STATE_PREFIX,
  MAX_SEEN_HINT_FINGERPRINTS,
  MAX_WATCH_RELAYED_TURN_KEYS,
  type CopilotMode,
  type CopilotProposal,
  type CopilotState,
  type LeadCycleState,
} from "../../models/types.ts";

const RESTORE_LOG = "[FIX:verify-lead-cold-start-instructions] [copilot.lead]";
const MAX_STORED_PROPOSALS = 30;
const RETENTION_LOG = "[FIX:verify-active-proposal-eviction] [copilot.lead]";
const WATCH_RELOAD_LOG = "[FIX:verify-watch-reload-checking] [copilot.watch]";

function trimProposalHistory(proposals: CopilotProposal[]): CopilotProposal[] {
  let excess = proposals.length - MAX_STORED_PROPOSALS;
  if (excess <= 0) return proposals;
  // Never lose a launch, its result awaiting delivery, or the just-created card.
  // Allow temporary overflow when every older entry is still in use.
  return proposals.filter((proposal, index) => {
    if (excess <= 0 || index === proposals.length - 1) return true;
    if (
      proposal.status === "launching" ||
      proposal.status === "running" ||
      proposal.status === "awaiting_decision" ||
      proposal.summaryPending
    ) {
      return true;
    }
    excess--;
    return false;
  });
}

export interface ActivationReceipt {
  scopeKey: string;
  threadId: string;
  queuedMessageId: string;
}

// A successful external launch cannot be replayed. Keep its minimal receipt
// separate from the scope snapshot until the running state is durable.
type HandoffReceipt = { targetThreadId: string; handoffTaskId: string };
const handoffReceiptKey = (scopeKey: string, proposalId: string) =>
  `copilot:handoff-receipt:${encodeURIComponent(scopeKey)}:${encodeURIComponent(proposalId)}`;

const SHARED_HANDOFF_PREFIX = "copilot:shared-handoff:";
const ACTIVATION_PREFIX = "copilot:activation:";
const activationKey = ({ threadId, queuedMessageId }: ActivationReceipt) =>
  `${ACTIVATION_PREFIX}${encodeURIComponent(threadId)}:${encodeURIComponent(queuedMessageId)}`;

export interface CopilotRepository {
  saveHandoffReceipt(scopeKey: string, proposalId: string, receipt: HandoffReceipt): Promise<void>;
  removeHandoffReceipt(scopeKey: string, proposalId: string): Promise<void>;
  listSharedHandoffs(): Promise<string[]>;
  markSharedHandoff(threadId: string): Promise<void>;
  listActivations(): Promise<ActivationReceipt[]>;
  saveActivation(receipt: ActivationReceipt): Promise<void>;
  removeActivation(receipt: ActivationReceipt): Promise<void>;
  getActiveLeadCycle(scopeKey: string): LeadCycleState | null;
  getCachedMode(scopeKey: string): CopilotMode | null;
  listStateScopes(): Promise<string[]>;
  getState(scopeKey: string): Promise<CopilotState>;
  restoreLeadState(scopes?: readonly string[], startup?: boolean): Promise<{
    proposals: CopilotProposal[];
    retiredHandoffTargets: string[];
    failedScopes: string[];
  }>;
  setMode(
    scopeKey: string,
    mode: CopilotMode,
    options?: { watchBaseline?: { baselineTurnKey?: string | null; enabledAt: number } },
  ): Promise<CopilotState>;
  saveState(state: CopilotState): Promise<CopilotState>;
  updateState(
    scopeKey: string,
    updater: (current: CopilotState) => CopilotState | null,
  ): Promise<{ updated: boolean; state: CopilotState }>;
  dismissHint(scopeKey: string, hintId?: string): Promise<CopilotState>;
  setChecking(scopeKey: string, checking: boolean): Promise<CopilotState>;
  upsertProposal(scopeKey: string, proposal: CopilotProposal): Promise<CopilotState>;
  getProposal(
    scopeKey: string,
    proposalId: string,
  ): Promise<{ state: CopilotState; proposal: CopilotProposal | null }>;
  setLeadCycle(scopeKey: string, leadCycle: LeadCycleState): Promise<CopilotState>;
}

function stripUndefined<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function clampFingerprints(fingerprints: readonly string[]): string[] {
  const deduped: string[] = [];
  for (const item of fingerprints) {
    const trimmed = typeof item === "string" ? item.trim() : "";
    if (!trimmed) continue;
    const existingIdx = deduped.indexOf(trimmed);
    if (existingIdx >= 0) {
      deduped.splice(existingIdx, 1);
    }
    deduped.push(trimmed);
  }
  return deduped.length > MAX_SEEN_HINT_FINGERPRINTS
    ? deduped.slice(-MAX_SEEN_HINT_FINGERPRINTS)
    : deduped;
}

export function createCopilotRepository(bb: BbPluginApi): CopilotRepository {
  // agents.configure is synchronous: an active Lead scope cannot be evicted by other chats.
  const activeLeadCycles = new Map<string, LeadCycleState>();
  const cachedModes = new Map<string, CopilotMode>();
  const scopeLocks = new Map<string, Promise<unknown>>();

  const withScopeLock = <T>(scopeKey: string, fn: () => Promise<T>): Promise<T> => {
    const prev = scopeLocks.get(scopeKey) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    scopeLocks.set(scopeKey, tail);
    void tail.finally(() => {
      if (scopeLocks.get(scopeKey) === tail) {
        scopeLocks.delete(scopeKey);
      }
    });
    return next;
  };

  const syncLeadCycle = (state: CopilotState): void => {
    cachedModes.set(state.scopeKey, state.mode);
    if (state.mode === "lead") {
      activeLeadCycles.set(state.scopeKey, state.leadCycle ?? createDefaultLeadCycleState());
    } else {
      activeLeadCycles.delete(state.scopeKey);
    }
  };

  const notifyChanged = (state: CopilotState): void => {
    bb.rpc.experimental_invalidate(["copilot", `copilot:${state.scopeKey}`]);
    const payload = {
      scopeKey: state.scopeKey,
      mode: state.mode,
      hasActiveHint: state.activeHint !== null,
      checking: Boolean(state.checking),
      updatedAt: state.updatedAt,
    };
    if (bb.realtime && typeof bb.realtime.publish === "function") {
      bb.realtime.publish(COPILOT_CHANGED_EVENT, payload);
    }
    const eventsWithEmit = bb.events as unknown as {
      emit?: (event: string, data?: unknown) => void;
    };
    if (eventsWithEmit && typeof eventsWithEmit.emit === "function") {
      eventsWithEmit.emit(COPILOT_CHANGED_EVENT, payload);
    }
  };

  const getState = async (scopeKey: string, restoring = false): Promise<CopilotState> => {
    const rawState = await bb.storage.kv.get<Partial<CopilotState> & { modeCommitted?: boolean }>(
      `${COPILOT_STATE_PREFIX}${scopeKey}`,
    );
    let modeOverride: CopilotMode | undefined;
    if (!rawState?.modeCommitted) {
      const rawMode = await bb.storage.kv.get<unknown>(`${COPILOT_MODE_PREFIX}${scopeKey}`).catch((error) => {
        if (!restoring) throw error;
        // Don't enable Lead on an uncertain mode, but still recover running proposals.
        bb.log.warn(`${RESTORE_LOG} mode-read-failed scope=${scopeKey}`);
        return "off";
      });
      if (rawMode != null) modeOverride = normalizeCopilotMode(rawMode);
    }
    let normalized = normalizeCopilotState(scopeKey, rawState, modeOverride);
    // No worker survives a reload. Repair only its claim, not unrelated data or mode overrides.
    if (restoring && normalized.checking) {
      const log = `${WATCH_RELOAD_LOG} scope=${scopeKey} source=${normalized.checkingSource ?? "legacy"}`;
      const recovered = { ...rawState, checking: false };
      delete recovered.checkingSource;
      // Idle claims the cursor before spawning. A draft never owns the reply cursor.
      if (normalized.checkingSource !== "draft-check") delete recovered.lastCheckedTurnKey;
      try {
        await bb.storage.kv.set(`${COPILOT_STATE_PREFIX}${scopeKey}`, recovered);
        normalized = normalizeCopilotState(scopeKey, recovered, modeOverride);
        notifyChanged(normalized);
        bb.log.debug(`${log} released-interrupted-check`);
      } catch {
        bb.log.warn(`${log} recovery-failed`);
      }
    }
    syncLeadCycle(normalized);
    return normalized;
  };

  const listLeadScopes = async () => {
    const [stateKeys, modeKeys] = await Promise.all([
      bb.storage.kv.list(COPILOT_STATE_PREFIX),
      bb.storage.kv.list(COPILOT_MODE_PREFIX).catch(() => {
        bb.log.warn(`${RESTORE_LOG} mode-list-failed`);
        return [];
      }),
    ]);
    return [...new Set([
      ...stateKeys.map((key) => key.slice(COPILOT_STATE_PREFIX.length)),
      ...modeKeys.map((key) => key.slice(COPILOT_MODE_PREFIX.length)),
    ])];
  };

  const removeHandoffReceipt = async (scopeKey: string, proposalId: string) => {
    try {
      await bb.storage.kv.delete(handoffReceiptKey(scopeKey, proposalId));
    } catch {
      bb.log.warn(`${RESTORE_LOG} receipt-cleanup-failed proposalId=${proposalId}`);
    }
  };

  // Called under the scope lock before new confirmations are allowed. A lost
  // launch response is ambiguous: retire the claim, never retry the external call.
  const recoverHandoffClaims = async (state: CopilotState): Promise<CopilotState> => {
    const { scopeKey } = state;
    for (const claim of state.proposals ?? []) {
      if (claim.scopeKey !== scopeKey || claim.route !== "handoff" || claim.status !== "launching") continue;
      const receipt = await bb.storage.kv.get<HandoffReceipt>(handoffReceiptKey(scopeKey, claim.id));
      const targetThreadId = receipt?.targetThreadId ?? claim.targetThreadId;
      const handoffTaskId = receipt?.handoffTaskId ?? claim.handoffTaskId;
      const outcome: CopilotProposal = targetThreadId && handoffTaskId
        ? { ...claim, targetThreadId, handoffTaskId, status: "running", updatedAt: Date.now() }
        : { ...claim, status: "failed", error: "handoff-launch-unconfirmed", updatedAt: Date.now() };
      state = await persistState({
        ...state,
        proposals: state.proposals?.map(p => p.id === claim.id ? outcome : p),
        ...(outcome.status === "running" && state.mode === "lead"
          ? { leadCycle: progressLeadStage(state.leadCycle, claim.stage) } : {}),
      });
      if (receipt) await removeHandoffReceipt(scopeKey, claim.id);
      bb.log.info(`${RESTORE_LOG} recovered-handoff proposalId=${claim.id} status=${outcome.status}`);
    }
    return state;
  };

  // Retry only unread snapshots: successful rows may already have active observers.
  const restoreLeadState: CopilotRepository["restoreLeadState"] = async (retryScopes, startup = true) => {
    const scopes = retryScopes ?? await listLeadScopes();
    const failedScopes: string[] = [];
    bb.log.debug(`${RESTORE_LOG} restoring scopes=${scopes.length}`);
    const outstanding: CopilotProposal[] = [];
    const retiredHandoffTargets = new Set<string>();
    const batchSize = 16;
    for (let i = 0; i < scopes.length; i += batchSize) {
      const batch = scopes.slice(i, i + batchSize);
      // A late retry must not release a live Watch worker's claim.
      const rows = await Promise.allSettled(batch.map((scopeKey) =>
        withScopeLock(scopeKey, async () => recoverHandoffClaims(await getState(scopeKey, startup))),
      ));
      for (const [index, row] of rows.entries()) {
        const scopeKey = batch[index];
        if (row.status === "rejected") {
          failedScopes.push(scopeKey);
          bb.log.warn(`${RESTORE_LOG} state-read-failed scope=${scopeKey}`);
          continue;
        }
        const { proposals } = row.value;
        for (const proposal of proposals ?? []) {
          if (proposal.scopeKey !== scopeKey) continue;
          // Previous versions only marked simultaneous launches. A finished card
          // can be the sole evidence of earlier use when upgrading.
          if (proposal.route === "handoff" && proposal.targetThreadId &&
              (proposal.status === "completed" || proposal.status === "failed")) {
            retiredHandoffTargets.add(proposal.targetThreadId);
          }
          if (
            proposal.summaryPending ||
            ((proposal.status === "running" || proposal.status === "awaiting_decision") &&
              proposal.targetThreadId)
          ) {
            outstanding.push(proposal);
          }
        }
      }
    }
    bb.log.debug(`${RESTORE_LOG} restored active=${activeLeadCycles.size}`);
    return { proposals: outstanding, retiredHandoffTargets: [...retiredHandoffTargets], failedScopes };
  };

  const persistState = async (state: CopilotState, writeMode = false): Promise<CopilotState> => {
    const clampedFingerprints = clampFingerprints(state.seenFingerprints);
    const boundedProposals = state.proposals && trimProposalHistory(state.proposals);
    const normalized = stripUndefined(
      normalizeCopilotState(
        state.scopeKey,
        {
          ...state,
          seenFingerprints: clampedFingerprints,
          ...(boundedProposals !== undefined ? { proposals: boundedProposals } : {}),
          updatedAt: Date.now(),
        },
        state.mode,
      ),
    );
    // One commit point for mode and state. Only legacy snapshots use the separate
    // mode key as an override; a stale compatibility mirror must never undo a commit.
    await bb.storage.kv.set(`${COPILOT_STATE_PREFIX}${normalized.scopeKey}`, {
      ...normalized, modeCommitted: true,
    });
    if (writeMode) {
      await bb.storage.kv.set(`${COPILOT_MODE_PREFIX}${normalized.scopeKey}`, normalized.mode).catch(() => {
        bb.log.warn(`[copilot] mode-mirror-failed scope=${normalized.scopeKey}`);
      });
    }
    if (state.proposals && boundedProposals !== state.proposals) {
      bb.log.debug(`${RETENTION_LOG} scope=${state.scopeKey} before=${state.proposals.length} retained=${boundedProposals?.length}`);
    }
    syncLeadCycle(normalized);
    try {
      notifyChanged(normalized);
    } catch {
      bb.log.warn(`[copilot] notify-failed scope=${normalized.scopeKey}`);
    }
    return normalized;
  };

  const setMode = (
    scopeKey: string,
    mode: CopilotMode,
    options?: { watchBaseline?: { baselineTurnKey?: string | null; enabledAt: number } },
  ): Promise<CopilotState> =>
    withScopeLock(scopeKey, async () => {
      const nextMode = normalizeCopilotMode(mode);
      const current = await getState(scopeKey);
      const base: CopilotState = {
        ...current,
        mode: nextMode,
        ...(nextMode === "off" ? { activeHint: null, checking: false } : {}),
        ...(nextMode === "lead" && !current.leadCycle
          ? { leadCycle: createDefaultLeadCycleState() }
          : {}),
        updatedAt: Date.now(),
      };
      if (nextMode !== "watch") {
        delete base.watchPendingTurns;
      } else if (options?.watchBaseline) {
        delete base.watchPendingTurns;
        if (base.activeHint?.source === "idle") {
          base.activeHint = null;
        }
        base.watchEnabledAt = options.watchBaseline.enabledAt;
        const baselineKey = options.watchBaseline.baselineTurnKey?.trim();
        if (baselineKey) {
          const nextKeys = [...(current.watchRelayedTurnKeys ?? [])];
          const existingIdx = nextKeys.indexOf(baselineKey);
          if (existingIdx >= 0) nextKeys.splice(existingIdx, 1);
          nextKeys.push(baselineKey);
          base.watchRelayedTurnKeys =
            nextKeys.length > MAX_WATCH_RELAYED_TURN_KEYS
              ? nextKeys.slice(-MAX_WATCH_RELAYED_TURN_KEYS)
              : nextKeys;
        }
      }
      return persistState(base, true);
    });

  const saveState = (state: CopilotState): Promise<CopilotState> =>
    withScopeLock(state.scopeKey, () => persistState(state, true));

  const updateState = (
    scopeKey: string,
    updater: (current: CopilotState) => CopilotState | null,
  ): Promise<{ updated: boolean; state: CopilotState }> =>
    withScopeLock(scopeKey, async () => {
      const current = await getState(scopeKey);
      const next = updater(current);
      if (!next) {
        return { updated: false, state: current };
      }
      const saved = await persistState({
        ...next,
        scopeKey,
      });
      return { updated: true, state: saved };
    });

  const dismissHint = (scopeKey: string, hintId?: string): Promise<CopilotState> =>
    withScopeLock(scopeKey, async () => {
      const current = await getState(scopeKey);
      if (!current.activeHint) return current;
      if (hintId && current.activeHint.id !== hintId) return current;
      const nextFingerprints = clampFingerprints([
        ...current.seenFingerprints,
        current.activeHint.fingerprint,
      ]);
      return persistState({
        ...current,
        activeHint: null,
        seenFingerprints: nextFingerprints,
      });
    });

  const setChecking = (scopeKey: string, checking: boolean): Promise<CopilotState> =>
    withScopeLock(scopeKey, async () => {
      const current = await getState(scopeKey);
      if (current.checking === checking) return current;
      return persistState({
        ...current,
        checking,
      });
    });

  const upsertProposal = (
    scopeKey: string,
    proposal: CopilotProposal,
  ): Promise<CopilotState> =>
    withScopeLock(scopeKey, async () => {
      const current = await getState(scopeKey);
      const existing = [...(current.proposals ?? [])];
      const idx = existing.findIndex((item) => item.id === proposal.id);
      if (idx >= 0) {
        existing[idx] = proposal;
      } else {
        existing.push(proposal);
      }
      return persistState({ ...current, proposals: existing });
    });

  const getProposal = async (
    scopeKey: string,
    proposalId: string,
  ): Promise<{ state: CopilotState; proposal: CopilotProposal | null }> => {
    const state = await getState(scopeKey);
    const proposal = state.proposals?.find((item) => item.id === proposalId) ?? null;
    return { state, proposal };
  };

  const setLeadCycle = (
    scopeKey: string,
    leadCycle: LeadCycleState,
  ): Promise<CopilotState> =>
    withScopeLock(scopeKey, async () => {
      const current = await getState(scopeKey);
      return persistState({
        ...current,
        leadCycle,
      });
    });

  return {
    saveHandoffReceipt: (scopeKey, proposalId, receipt) =>
      bb.storage.kv.set(handoffReceiptKey(scopeKey, proposalId), receipt),
    removeHandoffReceipt,
    async listSharedHandoffs() {
      const keys = await bb.storage.kv.list(SHARED_HANDOFF_PREFIX);
      return keys.map(key => key.slice(SHARED_HANDOFF_PREFIX.length));
    },
    markSharedHandoff: (threadId) => bb.storage.kv.set(SHARED_HANDOFF_PREFIX + threadId, true),
    // Immutable receipt keys keep a late cancellation from deleting a newer activation.
    async listActivations() {
      const keys = await bb.storage.kv.list(ACTIVATION_PREFIX);
      const rows = await Promise.all(keys.map(key => bb.storage.kv.get<ActivationReceipt>(key)));
      return rows.filter((row): row is ActivationReceipt => Boolean(row?.scopeKey && row.threadId && row.queuedMessageId));
    },
    saveActivation: (receipt) => bb.storage.kv.set(activationKey(receipt), receipt),
    removeActivation: async (receipt) => { await bb.storage.kv.delete(activationKey(receipt)); },
    getActiveLeadCycle: (scopeKey) => activeLeadCycles.get(scopeKey) ?? null,
    getCachedMode: (scopeKey) => cachedModes.get(scopeKey) ?? null,
    listStateScopes: listLeadScopes,
    getState,
    restoreLeadState,
    setMode,
    saveState,
    updateState,
    dismissHint,
    setChecking,
    upsertProposal,
    getProposal,
    setLeadCycle,
  };
}
