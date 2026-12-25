import type { StoredRoleProfile } from "../../models/types.ts";
import { normalizeRoleCacheKey } from "./scout-prompt-service.ts";

export const MAX_EVOLVED_CRITERIA = 8;
export const MAX_EVOLVED_RED_FLAGS = 8;
export const MAX_EVOLVED_CRAFT_TERMS = 12;
export const MAX_ROLE_ALIASES = 6;

const STOPWORDS = new Set([
  // RU
  "и", "в", "во", "на", "по", "для", "с", "со", "из", "к", "ко", "о", "об", "от", "до",
  "за", "при", "про", "без", "над", "под", "как", "или", "но", "не", "ни", "а", "то",
  "это", "этот", "эта", "эти", "что", "все", "всё", "свой", "своя", "свои", "его", "её", "их",
  "только", "если", "когда", "через", "между", "после", "перед", "вместо", "чтобы", "должен",
  "должна", "должны", "быть", "есть", "нет", "где", "у", "же", "бы",
  // EN
  "and", "or", "the", "a", "an", "of", "for", "in", "on", "to", "with", "by", "from", "at",
  "as", "is", "are", "be", "not", "no", "into", "over", "under", "without", "only", "that",
  "this", "it", "its", "their", "your", "our",
]);

/**
 * Generic job-title prefixes/modifiers that often vary across paraphrases of the SAME craft
 * (e.g. "Инженер платёжных систем" vs "Бэкенд-разработчик платёжных систем" vs "Специалист по надёжности платежей").
 * Giving them lower weight lets domain-bearing craft roots dominate the similarity score.
 */
const LOW_WEIGHT_TITLE_STEMS = new Set([
  "разработч",
  "инженер",
  "специалист",
  "эксперт",
  "мастер",
  "консультант",
  "руководител",
  "ведущ",
  "старш",
  "главн",
  "senior",
  "lead",
  "staff",
  "principal",
  "engineer",
  "developer",
  "specialist",
  "expert",
  "consultant",
  "manager",
  "бэкенд",
  "backend",
  "фронтенд",
  "frontend",
  "систем",
  "system",
  "автоматиз",
  "automation",
  "работ",
  "задач",
  "проект",
]);

const MEDIUM_WEIGHT_TITLE_STEMS = new Set([
  "архитектор",
  "architect",
  "дизайнер",
  "designer",
  "режиссер",
  "director",
  "редактор",
  "editor",
  "аналитик",
  "analyst",
  "веб",
  "web",
  "надежн",
  "reliability",
  "безопасн",
  "security",
]);

const TOKEN_SYNONYMS: Record<string, string> = {
  "бб": "bb",
  "апи": "api",
  "сдк": "sdk",
  "веб": "web",
  "юай": "ui",
  "юикс": "ux",
  "гитхаб": "github",
  "каталог": "catalog",
  "каталоге": "catalog",
  "каталогах": "catalog",
  "хаб": "hub",
  "хабе": "hub",
  "живом": "жив",
  "живой": "жив",
  "бекенд": "бэкенд",
  "бэкэнд": "бэкенд",
  "платежн": "платеж",
  "платеж": "платеж",
  "оплат": "платеж",
  "разработчик": "разработч",
  "автоматизация": "автоматиз",
  "автоматизации": "автоматиз",
  "надежность": "надежн",
  "надежности": "надежн",
  "идемпотентность": "идемпотент",
  "идемпотентности": "идемпотент",
  "идемпотентный": "идемпотент",
  "идемпотентного": "идемпотент",
  "идемпотентна": "идемпотент",
  "транзакция": "транзакц",
  "транзакции": "транзакц",
  "транзакций": "транзакц",
  "секретов": "секрет",
  "секреты": "секрет",
  "контракты": "контракт",
  "контрактов": "контракт",
  "плагинов": "плагин",
  "плагины": "плагин",
  "плагина": "плагин",
  "плагин": "плагин",
  "релизов": "релиз",
  "релиза": "релиз",
  "релизы": "релиз",
  "интерфейсов": "интерфейс",
  "интерфейса": "интерфейс",
  "интерфейсы": "интерфейс",
};

const RU_SUFFIXES = [
  "иями", "ями", "ами", "его", "ого", "ему", "ому", "ыми", "ими",
  "еть", "ить", "ать", "ять", "ость", "ение", "ание", "ции", "ция", "цию",
  "ных", "ных", "ным", "ной", "ную", "ное", "ные", "ный", "ная",
  "ов", "ев", "ей", "ом", "ем", "ам", "ям", "ах", "ях", "ых", "их",
  "ая", "яя", "ое", "ее", "ые", "ие", "ий", "ый", "ой", "ую", "юю",
  "у", "ю", "а", "я", "ы", "и", "е", "о", "ь",
];

const EN_SUFFIXES = ["ations", "ation", "ments", "ment", "ings", "ing", "ies", "ers", "er", "ed", "es", "s"];

export function stemToken(raw: string): string {
  let tok = raw.toLowerCase().replace(/ё/g, "е").trim();
  if (!tok) return "";
  if (TOKEN_SYNONYMS[tok]) return TOKEN_SYNONYMS[tok];

  if (/[а-я]/.test(tok)) {
    for (const suf of RU_SUFFIXES) {
      if (tok.length - suf.length >= 4 && tok.endsWith(suf)) {
        tok = tok.slice(0, -suf.length);
        break;
      }
    }
    if (TOKEN_SYNONYMS[tok]) return TOKEN_SYNONYMS[tok];
    return tok;
  }

  if (/[a-z]/.test(tok)) {
    for (const suf of EN_SUFFIXES) {
      if (tok.length - suf.length >= 4 && tok.endsWith(suf)) {
        tok = tok.slice(0, -suf.length);
        break;
      }
    }
    if (TOKEN_SYNONYMS[tok]) return TOKEN_SYNONYMS[tok];
  }
  return tok;
}

export function tokenizeStems(text: string): string[] {
  const parts = text
    .toLowerCase()
    .replace(/ё/g, "е")
    .split(/[^a-zа-я0-9]+/i)
    .map((p) => p.trim())
    .filter((p) => p.length >= 2 && !STOPWORDS.has(p));

  const out: string[] = [];
  for (const p of parts) {
    const s = stemToken(p);
    if (s.length >= 2 && !STOPWORDS.has(s)) {
      out.push(s);
    }
  }
  return out;
}

function titleTokenWeight(stem: string): number {
  if (LOW_WEIGHT_TITLE_STEMS.has(stem)) return 0.3;
  if (MEDIUM_WEIGHT_TITLE_STEMS.has(stem)) return 0.7;
  return 1.0;
}

function toWeightedMap(stems: readonly string[], weightFn: (s: string) => number): Map<string, number> {
  const map = new Map<string, number>();
  for (const s of stems) {
    const w = weightFn(s);
    const prev = map.get(s) ?? 0;
    if (w > prev) map.set(s, w);
  }
  return map;
}

function weightedSetSimilarity(
  a: Map<string, number>,
  b: Map<string, number>,
): { jaccard: number; containment: number; sharedWeight: number; sharedSpecificCount: number } {
  if (a.size === 0 || b.size === 0) {
    return { jaccard: 0, containment: 0, sharedWeight: 0, sharedSpecificCount: 0 };
  }
  let inter = 0;
  let sumA = 0;
  let sumB = 0;
  let sharedSpecificCount = 0;
  for (const [k, w] of a) {
    sumA += w;
    const wb = b.get(k);
    if (wb !== undefined) {
      const m = Math.min(w, wb);
      inter += m;
      if (m >= 0.7) sharedSpecificCount++;
    }
  }
  for (const w of b.values()) sumB += w;
  const union = sumA + sumB - inter;
  const minSide = Math.min(sumA, sumB);
  return {
    jaccard: union > 0 ? inter / union : 0,
    containment: minSide > 0 ? inter / minSide : 0,
    sharedWeight: inter,
    sharedSpecificCount,
  };
}

function charTrigrams(text: string): Set<string> {
  const norm = tokenizeStems(text).sort().join(" ");
  const out = new Set<string>();
  if (norm.length < 3) {
    if (norm) out.add(norm);
    return out;
  }
  for (let i = 0; i <= norm.length - 3; i++) {
    out.add(norm.slice(i, i + 3));
  }
  return out;
}

function setDice(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return (2 * inter) / (a.size + b.size);
}

export interface RoleLike {
  id?: string;
  role: string;
  domain?: string;
  vocabularyFocus?: string;
  qualityCriteria?: readonly string[];
  redFlags?: readonly string[];
  craftTerms?: readonly string[];
  aliases?: readonly string[];
}

export interface RoleSimilarityBreakdown {
  score: number;
  titleScore: number;
  termsScore: number;
  rubricScore: number;
  domainBonus: number;
  sharedSpecificStems: number;
  hasFullRubrics: boolean;
}

function computeSingleTitlePairScore(titleA: string, titleB: string): { score: number; sharedSpecific: number } {
  const keyA = normalizeRoleCacheKey(titleA);
  const keyB = normalizeRoleCacheKey(titleB);
  if (keyA && keyA === keyB) return { score: 1.0, sharedSpecific: 99 };

  const stemsA = tokenizeStems(titleA);
  const stemsB = tokenizeStems(titleB);
  const mapA = toWeightedMap(stemsA, titleTokenWeight);
  const mapB = toWeightedMap(stemsB, titleTokenWeight);

  const w = weightedSetSimilarity(mapA, mapB);
  // Prevent matching two completely unrelated titles that share only generic prefixes like "Инженер ... систем"
  if (w.sharedSpecificCount === 0) {
    const tri = setDice(charTrigrams(titleA), charTrigrams(titleB));
    return { score: Math.min(0.35, w.jaccard * 0.5 + tri * 0.3), sharedSpecific: 0 };
  }

  const tri = setDice(charTrigrams(titleA), charTrigrams(titleB));
  const blended = 0.58 * w.jaccard + 0.30 * w.containment + 0.12 * tri;
  return { score: Math.min(1, blended), sharedSpecific: w.sharedSpecificCount };
}

/**
 * Computes multi-signal mathematical similarity ∈ [0, 1] between two roles.
 * Combines weighted title-stem matching (order-independent, handles RU/EN inflections & prefixes),
 * craftTerms/vocabularyFocus overlap, qualityCriteria/redFlags overlap, and domain affinity.
 */
export function computeRoleSimilarity(a: RoleLike, b: RoleLike): RoleSimilarityBreakdown {
  // Check primary titles AND any previously merged aliases
  const titlesA = [a.role, ...(a.aliases ?? [])].filter(Boolean);
  const titlesB = [b.role, ...(b.aliases ?? [])].filter(Boolean);

  let bestTitle = 0;
  let bestSharedSpecific = 0;
  for (const ta of titlesA) {
    for (const tb of titlesB) {
      const res = computeSingleTitlePairScore(ta, tb);
      if (res.score > bestTitle) {
        bestTitle = res.score;
        bestSharedSpecific = res.sharedSpecific;
      }
    }
  }

  // Exact normalized or token-set identical title match
  if (bestTitle >= 0.99) {
    return {
      score: 1.0,
      titleScore: 1.0,
      termsScore: 1.0,
      rubricScore: 1.0,
      domainBonus: 0,
      sharedSpecificStems: bestSharedSpecific,
      hasFullRubrics: Boolean(a.qualityCriteria?.length && b.qualityCriteria?.length),
    };
  }

  // Domain affinity
  const domA = new Set(tokenizeStems(a.domain || ""));
  const domB = new Set(tokenizeStems(b.domain || ""));
  let domainBonus = 0;
  if (domA.size > 0 && domB.size > 0) {
    const domDice = setDice(domA, domB);
    if (domDice >= 0.5) domainBonus = 0.08;
    else if (domDice === 0 && bestTitle < 0.72) domainBonus = -0.10;
  }

  // Rubric signals (craftTerms + vocabularyFocus + qualityCriteria + redFlags)
  const hasRubricA = Boolean((a.craftTerms?.length ?? 0) > 0 || (a.qualityCriteria?.length ?? 0) > 0);
  const hasRubricB = Boolean((b.craftTerms?.length ?? 0) > 0 || (b.qualityCriteria?.length ?? 0) > 0);
  const hasFullRubrics = hasRubricA && hasRubricB;

  if (!hasFullRubrics) {
    const score = Math.max(0, Math.min(1, bestTitle + domainBonus));
    return {
      score,
      titleScore: bestTitle,
      termsScore: 0,
      rubricScore: 0,
      domainBonus,
      sharedSpecificStems: bestSharedSpecific,
      hasFullRubrics: false,
    };
  }

  const termsA = toWeightedMap(
    tokenizeStems([...(a.craftTerms ?? []), a.vocabularyFocus ?? ""].join(" ")),
    () => 1.0,
  );
  const termsB = toWeightedMap(
    tokenizeStems([...(b.craftTerms ?? []), b.vocabularyFocus ?? ""].join(" ")),
    () => 1.0,
  );
  const termsSim = weightedSetSimilarity(termsA, termsB);
  const termsScore = 0.65 * termsSim.jaccard + 0.35 * termsSim.containment;

  const rubricA = toWeightedMap(
    tokenizeStems([...(a.qualityCriteria ?? []), ...(a.redFlags ?? [])].join(" ")),
    () => 1.0,
  );
  const rubricB = toWeightedMap(
    tokenizeStems([...(b.qualityCriteria ?? []), ...(b.redFlags ?? [])].join(" ")),
    () => 1.0,
  );
  const rubricSim = weightedSetSimilarity(rubricA, rubricB);
  const rubricScore = 0.65 * rubricSim.jaccard + 0.35 * rubricSim.containment;

  // Hard guard: if titles share ZERO specific craft stems AND craftTerms overlap is weak,
  // never falsely merge two distinct professions sitting in the same broad domain (e.g. SRE vs Payments).
  let composite = 0.48 * bestTitle + 0.30 * termsScore + 0.22 * rubricScore + domainBonus;
  // Synergy boost: when two roles share BOTH a specific craft root in their title (e.g. "платеж")
  // AND overlapping craft vocabulary/standards (e.g. "идемпотентность", "сверка"), they belong to the same craft family.
  if (
    bestSharedSpecific >= 1 &&
    (termsSim.sharedSpecificCount >= 2 || termsScore >= 0.16 || rubricScore >= 0.20) &&
    domainBonus >= 0
  ) {
    composite += termsSim.sharedSpecificCount >= 2 ? 0.21 : 0.16;
  }
  if (bestSharedSpecific === 0 && termsScore < 0.35) {
    composite = Math.min(composite, 0.42);
  }
  // If title itself is nearly identical (>= 0.85, e.g. word-order swap or prefix paraphrase), allow merge directly
  if (bestTitle >= 0.85) {
    composite = Math.max(composite, bestTitle);
  }

  return {
    score: Math.max(0, Math.min(1, composite)),
    titleScore: bestTitle,
    termsScore,
    rubricScore,
    domainBonus,
    sharedSpecificStems: bestSharedSpecific,
    hasFullRubrics: true,
  };
}

export const TITLE_ONLY_MATCH_THRESHOLD = 0.68;
export const FULL_RUBRIC_MERGE_THRESHOLD = 0.52;

export function findBestMatchingRole(
  candidate: RoleLike,
  catalog: readonly StoredRoleProfile[],
): { match: StoredRoleProfile; breakdown: RoleSimilarityBreakdown } | null {
  let best: { match: StoredRoleProfile; breakdown: RoleSimilarityBreakdown } | null = null;
  for (const existing of catalog) {
    const breakdown = computeRoleSimilarity(candidate, existing);
    const threshold = breakdown.hasFullRubrics
      ? FULL_RUBRIC_MERGE_THRESHOLD
      : TITLE_ONLY_MATCH_THRESHOLD;
    if (breakdown.score >= threshold && (!best || breakdown.score > best.breakdown.score)) {
      best = { match: existing, breakdown };
    }
  }
  return best;
}

/**
 * Merges two lists of criteria, red flags, or craft terms without adding paraphrased duplicates.
 * Keeps existing lines first and appends genuinely new, non-overlapping points up to `maxItems`.
 */
export function mergeDeduplicatedLines(
  existing: readonly string[],
  incoming: readonly string[],
  maxItems: number,
  nearDupThreshold = 0.44,
): { merged: string[]; addedCount: number } {
  const out: string[] = [];
  const stemSets: Array<Map<string, number>> = [];
  const exactSeen = new Set<string>();

  const pushUnique = (raw: string): boolean => {
    const clean = raw.replace(/\s+/g, " ").trim();
    if (!clean) return false;
    const exactKey = clean.toLowerCase();
    if (exactSeen.has(exactKey)) return false;

    const stems = toWeightedMap(tokenizeStems(clean), () => 1.0);
    if (stems.size > 0) {
      for (const prev of stemSets) {
        const sim = weightedSetSimilarity(stems, prev);
        const overlap = 0.55 * sim.jaccard + 0.45 * sim.containment;
        if (overlap >= nearDupThreshold) return false;
      }
    }

    exactSeen.add(exactKey);
    stemSets.push(stems);
    out.push(clean);
    return true;
  };

  for (const item of existing) {
    if (out.length >= maxItems) break;
    pushUnique(item);
  }

  let addedCount = 0;
  for (const item of incoming) {
    if (out.length >= maxItems) break;
    if (pushUnique(item)) addedCount++;
  }

  return { merged: out, addedCount };
}

/**
 * Cross-breeds an existing canonical role with an incoming similar role or enrichment payload,
 * preserving the canonical ID while progressively accumulating new criteria, red flags, terms, and aliases.
 */
export function mergeRoleProfiles(
  base: StoredRoleProfile,
  incoming: {
    role: string;
    domain?: string;
    vocabularyFocus?: string;
    qualityCriteria?: readonly string[];
    redFlags?: readonly string[];
    craftTerms?: readonly string[];
    aliases?: readonly string[];
    compiledBy?: string;
    usedCount?: number;
    incrementUse?: boolean;
    now?: number;
  },
): { merged: StoredRoleProfile; addedCriteria: number; addedRedFlags: number; addedTerms: number; evolved: boolean } {
  const now = incoming.now ?? Date.now();
  const criteriaRes = mergeDeduplicatedLines(
    base.qualityCriteria,
    incoming.qualityCriteria ?? [],
    MAX_EVOLVED_CRITERIA,
  );
  const flagsRes = mergeDeduplicatedLines(
    base.redFlags,
    incoming.redFlags ?? [],
    MAX_EVOLVED_RED_FLAGS,
  );
  const termsRes = mergeDeduplicatedLines(
    base.craftTerms,
    incoming.craftTerms ?? [],
    MAX_EVOLVED_CRAFT_TERMS,
    0.66,
  );

  // Track merged synonym names in aliases (excluding canonical role title)
  const baseKey = normalizeRoleCacheKey(base.role);
  const aliasCandidates = [
    ...(base.aliases ?? []),
    ...(incoming.aliases ?? []),
    incoming.role,
  ];
  const aliases: string[] = [];
  const seenAliasKeys = new Set<string>([baseKey]);
  for (const raw of aliasCandidates) {
    const clean = raw.trim();
    const k = normalizeRoleCacheKey(clean);
    if (!clean || !k || seenAliasKeys.has(k)) continue;
    seenAliasKeys.add(k);
    aliases.push(clean);
    if (aliases.length >= MAX_ROLE_ALIASES) break;
  }

  const incomingFocus = incoming.vocabularyFocus?.trim() ?? "";
  const vocabularyFocus =
    base.vocabularyFocus?.trim() && base.vocabularyFocus.trim().length >= incomingFocus.length * 0.7
      ? base.vocabularyFocus.trim()
      : incomingFocus || base.vocabularyFocus || base.role;

  const addedTotal = criteriaRes.addedCount + flagsRes.addedCount + termsRes.addedCount;
  const aliasAdded = aliases.length > (base.aliases?.length ?? 0);
  const evolved = addedTotal > 0 || aliasAdded;
  const prevEvolution = Math.max(1, base.evolutionCount ?? 1);

  const merged: StoredRoleProfile = {
    id: base.id,
    role: base.role,
    domain: base.domain.trim() || incoming.domain?.trim() || base.role,
    vocabularyFocus,
    qualityCriteria: criteriaRes.merged,
    redFlags: flagsRes.merged,
    craftTerms: termsRes.merged,
    ...(aliases.length > 0 ? { aliases } : {}),
    evolutionCount: evolved ? prevEvolution + 1 : prevEvolution,
    compiledBy: incoming.compiledBy ?? base.compiledBy,
    usedCount:
      (base.usedCount ?? 0) +
      (incoming.usedCount ?? 0) +
      (incoming.incrementUse ? 1 : 0),
    createdAt: Math.min(base.createdAt || now, now),
    updatedAt: now,
  };

  return {
    merged,
    addedCriteria: criteriaRes.addedCount,
    addedRedFlags: flagsRes.addedCount,
    addedTerms: termsRes.addedCount,
    evolved,
  };
}

export interface ConsolidatedRoleMergeLog {
  keptId: string;
  keptRole: string;
  absorbedId: string;
  absorbedRole: string;
  score: number;
  addedCriteria: number;
  addedRedFlags: number;
  addedTerms: number;
}

/**
 * Scans the entire role catalog, clusters near-duplicate professions via mathematical similarity,
 * and cross-breeds duplicates into single stronger canonical roles (preferring higher usedCount / richer rubric).
 */
export function consolidateRoleCatalog(
  roles: readonly StoredRoleProfile[],
): {
  items: StoredRoleProfile[];
  mergedCount: number;
  removedIds: string[];
  merges: ConsolidatedRoleMergeLog[];
} {
  if (roles.length <= 1) {
    return { items: [...roles], mergedCount: 0, removedIds: [], merges: [] };
  }

  // Prioritize more-used, richer, older canonical roles as cluster anchors
  const ordered = [...roles].sort((a, b) => {
    const scoreA =
      (a.usedCount ?? 0) * 10 +
      (a.evolutionCount ?? 1) * 4 +
      a.qualityCriteria.length +
      a.redFlags.length +
      a.craftTerms.length * 0.5;
    const scoreB =
      (b.usedCount ?? 0) * 10 +
      (b.evolutionCount ?? 1) * 4 +
      b.qualityCriteria.length +
      b.redFlags.length +
      b.craftTerms.length * 0.5;
    if (scoreB !== scoreA) return scoreB - scoreA;
    return (a.createdAt || 0) - (b.createdAt || 0);
  });

  const canonical: StoredRoleProfile[] = [];
  const removedIds: string[] = [];
  const merges: ConsolidatedRoleMergeLog[] = [];

  for (const item of ordered) {
    const found = findBestMatchingRole(item, canonical);
    if (!found) {
      canonical.push({ ...item });
      continue;
    }

    const idx = canonical.findIndex((r) => r.id === found.match.id);
    if (idx < 0) {
      canonical.push({ ...item });
      continue;
    }

    const res = mergeRoleProfiles(canonical[idx], {
      role: item.role,
      domain: item.domain,
      vocabularyFocus: item.vocabularyFocus,
      qualityCriteria: item.qualityCriteria,
      redFlags: item.redFlags,
      craftTerms: item.craftTerms,
      aliases: item.aliases,
      compiledBy: canonical[idx].compiledBy || item.compiledBy,
      usedCount: item.usedCount ?? 0,
      now: Math.max(canonical[idx].updatedAt || 0, item.updatedAt || 0),
    });

    canonical[idx] = res.merged;
    removedIds.push(item.id);
    merges.push({
      keptId: res.merged.id,
      keptRole: res.merged.role,
      absorbedId: item.id,
      absorbedRole: item.role,
      score: Number(found.breakdown.score.toFixed(3)),
      addedCriteria: res.addedCriteria,
      addedRedFlags: res.addedRedFlags,
      addedTerms: res.addedTerms,
    });
  }

  canonical.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return {
    items: canonical,
    mergedCount: removedIds.length,
    removedIds,
    merges,
  };
}
