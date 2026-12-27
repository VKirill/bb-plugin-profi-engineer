export type PromptSource = "user" | "agent";
export type PromptAutofillStatus = "pending" | "failed";

export interface StoredPromptItem {
  id: string;
  title: string;
  prompt: string;
  category: string;
  note?: string;
  pinned: boolean;
  source: PromptSource;
  usedCount: number;
  titleIsTemporary?: boolean;
  categoryIsDefault?: boolean;
  autofillStatus?: PromptAutofillStatus;
  createdAt: number;
  updatedAt: number;
}

export interface SavePromptInput {
  id?: string;
  title?: string;
  prompt: string;
  category?: string;
  note?: string;
  pinned?: boolean;
  source?: PromptSource;
  autoFill?: boolean;
  projectId?: string;
}

export interface PromptAutofillParsedMetadata {
  title?: string;
  category?: string;
  note?: string;
}

export type PromptAutofillSkipReason =
  | "not-found"
  | "nothing-to-fill"
  | "no-fast-model"
  | "no-project"
  | "already-pending";

export interface PromptDraftFormState {
  id?: string;
  title: string;
  category: string;
  prompt: string;
  note: string;
  pinned: boolean;
  titleIsTemporary?: boolean;
  categoryIsDefault?: boolean;
  initialTitle?: string;
  initialCategory?: string;
  initialNote?: string;
  initialPinned?: boolean;
}

export interface PromptAutofillTriggerResult {
  ok: boolean;
  started: boolean;
  reason?: PromptAutofillSkipReason;
  item?: StoredPromptItem;
}
