export type MasteryLevel = "novice" | "learning" | "confident";

export interface DomainMasterySummary {
  domain: string;
  level: MasteryLevel;
  levelLabel: string;
  totalTerms: number;
  masteredCount: number;
  usedTotal: number;
  /** Up to 8 mastered / frequently-used terms the model does not need to over-explain. */
  knownTerms: string[];
  /** Up to 8 fresh / unmastered terms the model should keep explaining in plain words. */
  learningTerms: string[];
  /** 1-line guidance injected into <domain_mastery> for the main companion. */
  guidance: string;
}

export interface CompiledRubricResult {
  role: string;
  domain: string;
  vocabularyFocus: string;
  qualityCriteria: string[];
  redFlags: string[];
  craftTerms: string[];
  contextSnapshot?: string;
}

export interface StoredRoleProfile {
  id: string;
  role: string;
  domain: string;
  vocabularyFocus: string;
  qualityCriteria: string[];
  redFlags: string[];
  craftTerms: string[];
  /** Alternative role phrasings merged into this canonical role profile. */
  aliases?: string[];
  /** How many times this role evolved/absorbed new criteria from similar roles or sub-angles. */
  evolutionCount?: number;
  compiledBy?: string;
  usedCount: number;
  createdAt: number;
  updatedAt: number;
}
