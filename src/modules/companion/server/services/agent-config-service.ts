import type {
  PluginAgentConfiguration,
  PluginAgentConfigurationContext,
} from "@get-bb/plugin-sdk";
import { buildGlossaryWorkerInstructions } from "../../../../glossary-extractor.ts";
import { buildCompanionInstructions } from "../../../../prompts.ts";
import type { PersonaLens } from "../../../../types.ts";
import {
  buildClassifierInstructions,
  buildRubricInstructions,
  computeDomainMastery,
} from "../../../session-brief/index.ts";
import { LEAD_EXECUTOR_ROLE, type AgentConfigureContextDeps } from "../../models/types.ts";

const BASE_COMPANION_TOOLS = [
  "profi_read_main_thread",
  "profi_emit_card",
  "profi_set_persona",
  "profi_save_prompt",
  "profi_list_prompts",
] as const;

const EXTERNAL_THREAD_TOOLS = ["profi_save_prompt", "profi_list_prompts"] as const;

/**
 * Builds the synchronous `bb.agents.configure` handler routing companion threads,
 * built-in background workers (glossary, classifier, rubric), and extensible worker roles.
 */
export function createAgentConfigHandler(
  deps: AgentConfigureContextDeps,
): (ctx: PluginAgentConfigurationContext) => PluginAgentConfiguration {
  const companionTools: string[] = [...BASE_COMPANION_TOOLS];
  if (deps.extraCompanionTools) {
    for (const tool of deps.extraCompanionTools) {
      if (tool && !companionTools.includes(tool)) {
        companionTools.push(tool);
      }
    }
  }

  return (ctx: PluginAgentConfigurationContext): PluginAgentConfiguration => {
    const role = ctx.pluginMetadata?.role;

    if (role === "profi-glossary-worker") {
      return {
        tools: [],
        skills: [],
        instructions: buildGlossaryWorkerInstructions(),
      };
    }
    if (role === "profi-brief-classifier") {
      return {
        tools: [],
        skills: [],
        instructions: buildClassifierInstructions(),
      };
    }
    if (role === "profi-brief-rubric") {
      return {
        tools: [],
        skills: [],
        instructions: buildRubricInstructions(),
      };
    }

    if (typeof role === "string" && deps.extraWorkerRoles?.[role]) {
      const workerConfig = deps.extraWorkerRoles[role](ctx);
      if (workerConfig) {
        return {
          tools: workerConfig.tools ?? [],
          skills: workerConfig.skills ?? [],
          instructions: workerConfig.instructions,
        };
      }
    }

    if (role === LEAD_EXECUTOR_ROLE) {
      deps.log?.debug(
        `[FIX:verify-lead-execution-role] [agent-config] external-execution-role role=${role}`,
      );
      return { tools: [...EXTERNAL_THREAD_TOOLS], skills: [] };
    }

    const hasExplicitNonCompanionRole =
      typeof role === "string" && role.trim().length > 0 && role !== "profi-companion";
    const isCompanion =
      !hasExplicitNonCompanionRole &&
      (role === "profi-companion" || ctx.origin?.pluginId === deps.pluginId);
    if (!isCompanion) {
      return { tools: [...EXTERNAL_THREAD_TOOLS], skills: [] };
    }

    const mainId =
      typeof ctx.pluginMetadata?.mainThreadId === "string" ? ctx.pluginMetadata.mainThreadId : null;
    const scopeKey =
      typeof ctx.pluginMetadata?.scopeKey === "string" ? ctx.pluginMetadata.scopeKey : null;
    const rawPersona = ctx.pluginMetadata?.activePersona as unknown as PersonaLens | undefined;
    const cachedPersona = scopeKey ? deps.getCachedPersona(scopeKey) : null;
    const metaPersona =
      rawPersona && typeof rawPersona === "object" && typeof rawPersona.role === "string"
        ? rawPersona
        : null;

    // Prefer whichever persona snapshot is fresher (so a pre-warmed rubric applies immediately).
    const activePersona =
      cachedPersona && (!metaPersona || cachedPersona.updatedAt >= metaPersona.updatedAt)
        ? cachedPersona
        : metaPersona;

    const cachedPrefs = deps.getCachedPrefs();
    const cachedGlossary = deps.getCachedGlossary();
    const asyncGlossaryEnabled = Boolean(
      cachedPrefs?.glossaryProviderId && cachedPrefs?.glossaryModel,
    );
    const mastery =
      activePersona || (cachedGlossary && cachedGlossary.length > 0)
        ? computeDomainMastery(cachedGlossary ?? [], activePersona?.domain ?? activePersona?.role)
        : null;

    let instructions = buildCompanionInstructions(mainId, activePersona, asyncGlossaryEnabled, {
      userProfile: cachedPrefs?.userProfile,
      mastery,
    });

    const extraInstructions = deps.getExtraCompanionInstructions?.(scopeKey, mainId);
    if (typeof extraInstructions === "string" && extraInstructions.trim()) {
      instructions = `${instructions}\n\n${extraInstructions.trim()}`;
    }

    return {
      tools: [...companionTools],
      skills: ["profi-engineer"],
      instructions,
    };
  };
}
