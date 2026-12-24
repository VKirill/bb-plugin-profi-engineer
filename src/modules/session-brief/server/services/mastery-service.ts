import type { StoredGlossaryItem } from "../../../../types.ts";
import type { DomainMasterySummary, MasteryLevel } from "../../models/types.ts";

function normalizeDomain(raw?: string | null): string {
  return (raw ?? "").trim().toLowerCase();
}

function isTermMastered(item: StoredGlossaryItem): boolean {
  return Boolean(item.mastered) || (item.usedCount ?? 0) >= 3;
}

/**
 * Explainable User Modeling (ExUM): computes a transparent, deterministic mastery profile
 * for a given domain directly from the user's personal dictionary (mastered flags + usage counts).
 * No opaque ML black box — every label maps to visible facts the user can inspect and override.
 */
export function computeDomainMastery(
  glossary: readonly StoredGlossaryItem[],
  domain?: string | null,
): DomainMasterySummary {
  const cleanDomain = (domain ?? "").trim();
  const targetNorm = normalizeDomain(cleanDomain);

  const scoped = targetNorm
    ? glossary.filter((item) => {
        const d = normalizeDomain(item.domain);
        return d === targetNorm || d.includes(targetNorm) || targetNorm.includes(d);
      })
    : [...glossary];

  const totalTerms = scoped.length;
  let masteredCount = 0;
  let usedTotal = 0;
  const knownTerms: string[] = [];
  const learningTerms: string[] = [];

  for (const item of scoped) {
    usedTotal += item.usedCount ?? 0;
    const label = item.en && item.en.toLowerCase() !== item.term.toLowerCase()
      ? `${item.term} (${item.en})`
      : item.term;
    if (isTermMastered(item)) {
      masteredCount += 1;
      if (knownTerms.length < 8) knownTerms.push(label);
    } else if (learningTerms.length < 8) {
      learningTerms.push(label);
    }
  }

  let level: MasteryLevel;
  let levelLabel: string;
  let guidance: string;

  if (masteredCount >= 6 || (totalTerms >= 6 && masteredCount / totalTerms >= 0.65)) {
    level = "confident";
    levelLabel = "Уверенный";
    guidance =
      "User is confident in this domain: skip explaining basic/known terms, focus on trade-offs, edge cases, and architectural precision.";
  } else if (masteredCount >= 2 || usedTotal >= 3 || totalTerms >= 4) {
    level = "learning";
    levelLabel = "Осваиваю";
    guidance =
      "User knows fundamentals in this domain but is actively learning: keep explanations plain and crisp, skip already-known terms, and clarify new jargon briefly.";
  } else {
    level = "novice";
    levelLabel = "Новичок";
    guidance =
      "User is new to this domain: explain concepts in plain everyday analogies, spell out risks explicitly, and avoid unexplained jargon or abbreviations.";
  }

  return {
    domain: cleanDomain || "Общее",
    level,
    levelLabel,
    totalTerms,
    masteredCount,
    usedTotal,
    knownTerms,
    learningTerms,
    guidance,
  };
}
