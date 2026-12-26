export type PromptSource = "user" | "agent";

export interface StoredPromptItem {
  id: string;
  title: string;
  prompt: string;
  category: string;
  note?: string;
  pinned: boolean;
  source: PromptSource;
  usedCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface SavePromptInput {
  id?: string;
  title: string;
  prompt: string;
  category?: string;
  note?: string;
  pinned?: boolean;
  source?: PromptSource;
}
