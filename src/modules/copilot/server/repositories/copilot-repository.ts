import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { COPILOT_CHANGED_EVENT } from "../../../../events.ts";
import { createDefaultLeadCycleState } from "../../models/lead-state.ts";
import { normalizeCopilotMode, normalizeCopilotState } from "../../models/mode-state.ts";
import {
  COPILOT_MODE_PREFIX,
  COPILOT_STATE_PREFIX,
  MAX_SEEN_HINT_FINGERPRINTS,
  type CopilotMode,
  type CopilotProposal,
  type CopilotState,
  type LeadCycleState,
} from "../../models/types.ts";

const MAX_MODE_CACHE = 200;
const MAX_STORED_PROPOSALS = 30;

export interface CopilotRepository {
  getCachedMode(scopeKey: string): CopilotMode;
  getCachedLeadCycle(scopeKey: string): LeadCycleState | null;
  getState(scopeKey: string): Promise<CopilotState>;
  setMode(scopeKey: string, mode: CopilotMode): Promise<CopilotState>;
  saveState(state: CopilotState): Promise<CopilotState>;
  dismissHint(scopeKey: string, hintId?: string): Promise<CopilotState>;
  setChecking(scopeKey: string, checking: boolean): Promise<CopilotState>;
  upsertProposal(scopeKey: string, proposal: CopilotProposal): Promise<CopilotState>;
  getProposal(
    scopeKey: string,
    proposalId: string,
  ): Promise<{ state: CopilotState; proposal: CopilotProposal | null }>;
  setLeadCycle(scopeKey: string, leadCycle: LeadCycleState): Promise<CopilotState>;
}

function setBoundedEntry<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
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
  const modeCache = new Map<string, CopilotMode>();
  const leadCycleCache = new Map<string, LeadCycleState | null>();

  const cacheMode = (scopeKey: string, mode: CopilotMode): void => {
    setBoundedEntry(modeCache, scopeKey, mode, MAX_MODE_CACHE);
  };

  const cacheLeadCycle = (scopeKey: string, leadCycle: LeadCycleState | undefined): void => {
    setBoundedEntry(leadCycleCache, scopeKey, leadCycle ?? null, MAX_MODE_CACHE);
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

  const getCachedMode = (scopeKey: string): CopilotMode => {
    return modeCache.get(scopeKey) ?? "off";
  };

  const getCachedLeadCycle = (scopeKey: string): LeadCycleState | null => {
    return leadCycleCache.get(scopeKey) ?? null;
  };

  const getState = async (scopeKey: string): Promise<CopilotState> => {
    const [rawMode, rawState] = await Promise.all([
      bb.storage.kv.get<unknown>(`${COPILOT_MODE_PREFIX}${scopeKey}`),
      bb.storage.kv.get<unknown>(`${COPILOT_STATE_PREFIX}${scopeKey}`),
    ]);
    const modeOverride =
      rawMode !== undefined && rawMode !== null ? normalizeCopilotMode(rawMode) : undefined;
    const normalized = normalizeCopilotState(scopeKey, rawState, modeOverride);
    cacheMode(scopeKey, normalized.mode);
    cacheLeadCycle(scopeKey, normalized.leadCycle);
    return normalized;
  };

  const persistState = async (state: CopilotState): Promise<CopilotState> => {
    const clampedFingerprints = clampFingerprints(state.seenFingerprints);
    const boundedProposals =
      state.proposals && state.proposals.length > MAX_STORED_PROPOSALS
        ? state.proposals.slice(-MAX_STORED_PROPOSALS)
        : state.proposals;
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
    await Promise.all([
      bb.storage.kv.set(`${COPILOT_MODE_PREFIX}${normalized.scopeKey}`, normalized.mode),
      bb.storage.kv.set(`${COPILOT_STATE_PREFIX}${normalized.scopeKey}`, normalized),
    ]);
    cacheMode(normalized.scopeKey, normalized.mode);
    cacheLeadCycle(normalized.scopeKey, normalized.leadCycle);
    notifyChanged(normalized);
    return normalized;
  };

  const setMode = async (scopeKey: string, mode: CopilotMode): Promise<CopilotState> => {
    const nextMode = normalizeCopilotMode(mode);
    const current = await getState(scopeKey);
    const next: CopilotState = {
      ...current,
      mode: nextMode,
      ...(nextMode === "off" ? { activeHint: null, checking: false } : {}),
      ...(nextMode === "lead" && !current.leadCycle
        ? { leadCycle: createDefaultLeadCycleState() }
        : {}),
      updatedAt: Date.now(),
    };
    return persistState(next);
  };

  const saveState = async (state: CopilotState): Promise<CopilotState> => {
    return persistState(state);
  };

  const dismissHint = async (scopeKey: string, hintId?: string): Promise<CopilotState> => {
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
  };

  const setChecking = async (scopeKey: string, checking: boolean): Promise<CopilotState> => {
    const current = await getState(scopeKey);
    if (current.checking === checking) return current;
    return persistState({
      ...current,
      checking,
    });
  };

  const upsertProposal = async (
    scopeKey: string,
    proposal: CopilotProposal,
  ): Promise<CopilotState> => {
    const current = await getState(scopeKey);
    const existing = [...(current.proposals ?? [])];
    const idx = existing.findIndex((item) => item.id === proposal.id);
    if (idx >= 0) {
      existing[idx] = proposal;
    } else {
      existing.push(proposal);
    }
    const bounded =
      existing.length > MAX_STORED_PROPOSALS ? existing.slice(-MAX_STORED_PROPOSALS) : existing;
    return persistState({
      ...current,
      proposals: bounded,
    });
  };

  const getProposal = async (
    scopeKey: string,
    proposalId: string,
  ): Promise<{ state: CopilotState; proposal: CopilotProposal | null }> => {
    const state = await getState(scopeKey);
    const proposal = state.proposals?.find((item) => item.id === proposalId) ?? null;
    return { state, proposal };
  };

  const setLeadCycle = async (
    scopeKey: string,
    leadCycle: LeadCycleState,
  ): Promise<CopilotState> => {
    const current = await getState(scopeKey);
    return persistState({
      ...current,
      leadCycle,
    });
  };

  return {
    getCachedMode,
    getCachedLeadCycle,
    getState,
    setMode,
    saveState,
    dismissHint,
    setChecking,
    upsertProposal,
    getProposal,
    setLeadCycle,
  };
}
