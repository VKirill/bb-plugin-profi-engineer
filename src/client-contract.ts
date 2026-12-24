import type { StandardSchemaV1 } from "@get-bb/plugin-sdk/app";
import type { ProfiCardPayload, ProfiPrefs } from "./types";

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
    input: pass<{ scopeKey: string }>(),
    output: pass<{ companionThreadId: string | null }>(),
    tags: (input: { scopeKey: string }) => ["companion", `companion:${input.scopeKey}`] as const,
  },
  getCard: {
    input: pass<{ cardId: string }>(),
    output: pass<{ card: ProfiCardPayload | null }>(),
    tags: (input: { cardId: string }) => [`card:${input.cardId}`] as const,
  },
} as const;
