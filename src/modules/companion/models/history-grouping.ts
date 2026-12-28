import type { CompanionHistoryGroup, CompanionSummary } from "./types.ts";

export interface CompanionCandidate {
  id: string;
  title: string;
  createdAt: number;
  updatedAt?: number;
  projectId?: string | null;
  sectionId?: string | null;
  boundScopeKey?: string | null;
  boundMainThreadId?: string | null;
  boundMainTitle?: string | null;
  legacyLifecycleOwnerId?: string | null;
  archived?: boolean;
  isWorker?: boolean;
}

export interface GroupAndSortCompanionsOptions {
  candidates: readonly CompanionCandidate[];
  currentScopeKey: string;
  currentMainThreadId: string | null;
  currentProjectId: string | null;
  currentSectionId: string | null;
  activeCompanionId: string | null;
  scopeHistoryIds: ReadonlySet<string>;
}

const GROUP_ORDER: readonly CompanionHistoryGroup[] = [
  "this-thread",
  "this-section",
  "whole-project",
];

const GROUP_RANK: Record<CompanionHistoryGroup, number> = {
  "this-thread": 0,
  "this-section": 1,
  "whole-project": 2,
};

function candidateRecency(candidate: CompanionCandidate): number {
  return Math.max(candidate.updatedAt ?? 0, candidate.createdAt);
}

function candidateRichness(candidate: CompanionCandidate): number {
  let score = 0;
  if (candidate.title.trim()) score += 1;
  if (candidate.updatedAt != null) score += 1;
  if (candidate.projectId != null) score += 1;
  if (candidate.sectionId != null) score += 1;
  if (candidate.boundScopeKey != null) score += 1;
  if (candidate.boundMainThreadId != null) score += 1;
  if (candidate.boundMainTitle != null) score += 1;
  if (candidate.legacyLifecycleOwnerId != null) score += 1;
  return score;
}

function pickString(primary?: string | null, fallback?: string | null): string | null | undefined {
  if (primary != null && primary !== "") return primary;
  if (fallback != null && fallback !== "") return fallback;
  return primary !== undefined ? primary : fallback;
}

function mergeCandidates(existing: CompanionCandidate, incoming: CompanionCandidate): CompanionCandidate {
  const existingRecency = candidateRecency(existing);
  const incomingRecency = candidateRecency(incoming);
  const preferIncoming =
    incomingRecency > existingRecency ||
    (incomingRecency === existingRecency &&
      candidateRichness(incoming) >= candidateRichness(existing));

  const primary = preferIncoming ? incoming : existing;
  const secondary = preferIncoming ? existing : incoming;

  const updatedAtValues = [existing.updatedAt, incoming.updatedAt].filter(
    (v): v is number => typeof v === "number" && Number.isFinite(v),
  );
  const mergedUpdatedAt =
    updatedAtValues.length > 0 ? Math.max(...updatedAtValues) : undefined;

  const mergedCreatedAt =
    primary.createdAt > 0
      ? primary.createdAt
      : secondary.createdAt;

  const mergedTitle = primary.title.trim() ? primary.title : secondary.title;

  const merged: CompanionCandidate = {
    id: primary.id,
    title: mergedTitle,
    createdAt: mergedCreatedAt,
  };

  if (mergedUpdatedAt !== undefined) merged.updatedAt = mergedUpdatedAt;

  const projectId = pickString(primary.projectId, secondary.projectId);
  if (projectId !== undefined) merged.projectId = projectId;

  const sectionId = pickString(primary.sectionId, secondary.sectionId);
  if (sectionId !== undefined) merged.sectionId = sectionId;

  const boundScopeKey = pickString(primary.boundScopeKey, secondary.boundScopeKey);
  if (boundScopeKey !== undefined) merged.boundScopeKey = boundScopeKey;

  const boundMainThreadId = pickString(primary.boundMainThreadId, secondary.boundMainThreadId);
  if (boundMainThreadId !== undefined) merged.boundMainThreadId = boundMainThreadId;

  const boundMainTitle = pickString(primary.boundMainTitle, secondary.boundMainTitle);
  if (boundMainTitle !== undefined) merged.boundMainTitle = boundMainTitle;

  const legacyLifecycleOwnerId = pickString(
    primary.legacyLifecycleOwnerId,
    secondary.legacyLifecycleOwnerId,
  );
  if (legacyLifecycleOwnerId !== undefined) merged.legacyLifecycleOwnerId = legacyLifecycleOwnerId;

  if (existing.archived || incoming.archived) merged.archived = true;
  if (existing.isWorker || incoming.isWorker) merged.isWorker = true;

  return merged;
}

export function groupAndSortCompanions(
  opts: GroupAndSortCompanionsOptions,
): CompanionSummary[] {
  const deduped = new Map<string, CompanionCandidate>();

  for (const candidate of opts.candidates) {
    if (!candidate.id || !candidate.id.trim()) continue;
    const prev = deduped.get(candidate.id);
    deduped.set(candidate.id, prev ? mergeCandidates(prev, candidate) : candidate);
  }

  const hasCurrentProject =
    opts.currentProjectId != null && opts.currentProjectId !== "";
  const hasCurrentSection =
    opts.currentSectionId != null && opts.currentSectionId !== "";

  const summaries: CompanionSummary[] = [];

  for (const candidate of deduped.values()) {
    if (candidate.isWorker === true) continue;
    if (candidate.archived === true) continue;
    if (
      hasCurrentProject &&
      candidate.projectId != null &&
      candidate.projectId !== "" &&
      candidate.projectId !== opts.currentProjectId
    ) {
      continue;
    }

    const isActive = opts.activeCompanionId !== null && candidate.id === opts.activeCompanionId;
    const inThisThread =
      isActive ||
      candidate.boundScopeKey === opts.currentScopeKey ||
      opts.scopeHistoryIds.has(candidate.id);

    let group: CompanionHistoryGroup;
    if (inThisThread) {
      group = "this-thread";
    } else if (hasCurrentSection && candidate.sectionId === opts.currentSectionId) {
      group = "this-section";
    } else {
      group = "whole-project";
    }

    const summary: CompanionSummary = {
      id: candidate.id,
      title: candidate.title,
      createdAt: candidate.createdAt,
      isActive,
      group,
    };

    if (candidate.updatedAt !== undefined) summary.updatedAt = candidate.updatedAt;
    if (candidate.boundScopeKey !== undefined) summary.boundScopeKey = candidate.boundScopeKey;
    if (candidate.boundMainThreadId !== undefined) {
      summary.boundMainThreadId = candidate.boundMainThreadId;
    }
    if (candidate.boundMainTitle !== undefined) summary.boundMainTitle = candidate.boundMainTitle;
    if (candidate.sectionId !== undefined) summary.sectionId = candidate.sectionId;
    if (candidate.legacyLifecycleOwnerId !== undefined) {
      summary.legacyLifecycleOwnerId = candidate.legacyLifecycleOwnerId;
    }

    summaries.push(summary);
  }

  summaries.sort((a, b) => {
    const groupA = a.group ?? "whole-project";
    const groupB = b.group ?? "whole-project";
    const rankDiff = GROUP_RANK[groupA] - GROUP_RANK[groupB];
    if (rankDiff !== 0) return rankDiff;

    if (groupA === "this-thread" && a.isActive !== b.isActive) {
      return a.isActive ? -1 : 1;
    }

    const recencyA = Math.max(a.updatedAt ?? 0, a.createdAt);
    const recencyB = Math.max(b.updatedAt ?? 0, b.createdAt);
    if (recencyB !== recencyA) return recencyB - recencyA;

    return a.id.localeCompare(b.id);
  });

  return summaries;
}

export function filterGroupedCompanions(
  items: readonly CompanionSummary[],
  query: string,
): CompanionSummary[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...items];

  return items.filter((item) => {
    const title = item.title.toLowerCase();
    const boundTitle = (item.boundMainTitle ?? "").toLowerCase();
    return title.includes(normalized) || boundTitle.includes(normalized);
  });
}

export function partitionCompanionGroups(
  items: readonly CompanionSummary[],
): Array<{ group: CompanionHistoryGroup; items: CompanionSummary[] }> {
  const buckets: Record<CompanionHistoryGroup, CompanionSummary[]> = {
    "this-thread": [],
    "this-section": [],
    "whole-project": [],
  };

  for (const item of items) {
    const group = item.group ?? "whole-project";
    buckets[group].push(item);
  }

  const result: Array<{ group: CompanionHistoryGroup; items: CompanionSummary[] }> = [];
  for (const group of GROUP_ORDER) {
    if (buckets[group].length > 0) {
      result.push({ group, items: buckets[group] });
    }
  }
  return result;
}
