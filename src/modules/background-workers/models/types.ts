export type WorkerJsonValue =
  | string
  | number
  | boolean
  | null
  | WorkerJsonValue[]
  | WorkerJsonObject;

export interface WorkerJsonObject {
  [key: string]: WorkerJsonValue;
}

export type WorkerEnvironment =
  | { type: "reuse"; environmentId: string }
  | { type: "project-default" };

export interface BackgroundWorkerSpawnRequest {
  projectId: string;
  environment: WorkerEnvironment;
  providerId?: string;
  model?: string;
  reasoningLevel?: string;
  title?: string;
  visibility: "hidden";
  lifecycleOwnerThreadId?: string;
  pluginMetadata?: WorkerJsonObject;
  prompt: string;
}

/**
 * Narrow structural subset of `BbPluginApi` required by the background worker runner.
 * Keeps the service decoupled from the full BB runtime and trivial to mock in unit tests.
 */
export interface BackgroundWorkerBbApi {
  readonly log: {
    debug(message: string): void;
    warn(message: string): void;
  };
  readonly sdk: {
    readonly threads: {
      spawn(args: BackgroundWorkerSpawnRequest): Promise<{ id: string }>;
      delete(args: { threadId: string; childThreadsConfirmed?: boolean }): Promise<unknown>;
    };
  };
}

export interface BackgroundWorkerMeta {
  readonly jobKey: string;
  readonly workerThreadId: string;
  readonly runToken: number;
  readonly startedAt: number;
  readonly durationMs: number;
}

export interface BackgroundWorkerJobSpec {
  /** Logical deduplication/cancellation key (e.g. `glossary:<cardId>` or `brief:<scopeKey>`). */
  jobKey: string;
  projectId: string;
  /** Convenience environment ID; ignored when explicit `environment` is provided. */
  environmentId?: string | null;
  /** Explicit BB environment target; falls back to `environmentId` or `{ type: "project-default" }`. */
  environment?: WorkerEnvironment;
  lifecycleOwnerThreadId?: string | null;
  providerId?: string;
  model?: string;
  reasoningLevel?: string;
  title: string;
  prompt: string;
  pluginMetadata?: WorkerJsonObject;
  timeoutMs: number;
  /** When `true` (default), cancels any active or in-flight job with the same `jobKey` before spawning. */
  replaceExisting?: boolean;
  onSuccess: (lastAssistantText: string | null, meta: BackgroundWorkerMeta) => void | Promise<void>;
  onError: (reason: string, meta: BackgroundWorkerMeta) => void | Promise<void>;
  onFinally?: (meta: BackgroundWorkerMeta) => void | Promise<void>;
}

export interface BackgroundWorkerHandle {
  readonly jobKey: string;
  readonly workerThreadId: string;
  readonly runToken: number;
  cancel(reason?: string): boolean;
}

export interface BackgroundWorkerRunner {
  spawn(spec: BackgroundWorkerJobSpec): Promise<BackgroundWorkerHandle>;
  cancelByKey(jobKey: string, reason?: string): boolean;
  cancelByThreadId(workerThreadId: string, reason?: string): boolean;
  handleThreadIdle(workerThreadId: string, lastAssistantText: string | null): Promise<boolean>;
  handleThreadFailed(workerThreadId: string, errorMessage?: string | null): Promise<boolean>;
  hasJob(workerThreadId: string): boolean;
  hasJobKey(jobKey: string): boolean;
  activeCount(): number;
  dispose(): void;
}
