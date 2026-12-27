import type {
  BackgroundWorkerBbApi,
  BackgroundWorkerHandle,
  BackgroundWorkerJobSpec,
  BackgroundWorkerMeta,
  BackgroundWorkerRunner,
  BackgroundWorkerSpawnRequest,
  WorkerEnvironment,
} from "../../models/types.ts";

interface ActiveWorkerJob {
  readonly jobKey: string;
  readonly workerThreadId: string;
  readonly runToken: number;
  readonly startedAt: number;
  readonly timeoutMs: number;
  readonly onSuccess: BackgroundWorkerJobSpec["onSuccess"];
  readonly onError: BackgroundWorkerJobSpec["onError"];
  readonly onFinally?: BackgroundWorkerJobSpec["onFinally"];
  timeoutId: ReturnType<typeof setTimeout> | null;
  cancelled: boolean;
}

/**
 * Maps arbitrary runtime or provider error messages to a fixed, privacy-safe error code.
 * Never returns raw error text so user drafts/prompts echoed by an upstream model error
 * can never enter `bb.log` or downstream diagnostics.
 */
function classifySafeErrorCode(raw: unknown): string {
  const msg =
    typeof raw === "string"
      ? raw.trim()
      : raw instanceof Error && typeof raw.message === "string"
        ? raw.message.trim()
        : "";
  if (!msg) return "failed";
  const lower = msg.toLowerCase();
  if (lower === "timeout" || /\btimed?\s*out\b|\bdeadline\b/.test(lower)) return "timeout";
  if (/\b429\b|rate[\s_-]*limit|too many requests|quota/.test(lower)) return "rate_limited";
  if (/\b401\b|\b403\b|unauthori[sz]ed|forbidden|invalid[\s_-]*api[\s_-]*key|auth/.test(lower)) {
    return "auth_error";
  }
  if (/\b50[0234]\b|upstream|overloaded|service unavailable|internal server error/.test(lower)) {
    return "upstream_5xx";
  }
  if (/econnrefused|econnreset|etimedout|enotfound|fetch failed|network/.test(lower)) {
    return "network_error";
  }
  if (/context[\s_-]*length|too many tokens|token limit|max[\s_-]*tokens/.test(lower)) {
    return "context_length";
  }
  if (/\bcancell?ed\b|\babort(?:ed)?\b|\bsuperseded\b/.test(lower)) return "cancelled";
  return "provider_error";
}

function resolveWorkerEnvironment(spec: BackgroundWorkerJobSpec): WorkerEnvironment {
  if (spec.environment) return spec.environment;
  const envId = spec.environmentId?.trim();
  if (envId) {
    return { type: "reuse", environmentId: envId };
  }
  return { type: "project-default" };
}

function buildSpawnRequest(spec: BackgroundWorkerJobSpec): BackgroundWorkerSpawnRequest {
  const req: BackgroundWorkerSpawnRequest = {
    projectId: spec.projectId,
    environment: resolveWorkerEnvironment(spec),
    visibility: "hidden",
    title: spec.title,
    prompt: spec.prompt,
  };
  if (spec.providerId) req.providerId = spec.providerId;
  if (spec.model) req.model = spec.model;
  if (spec.reasoningLevel) req.reasoningLevel = spec.reasoningLevel;
  const ownerId = spec.lifecycleOwnerThreadId?.trim();
  if (ownerId) req.lifecycleOwnerThreadId = ownerId;
  if (spec.pluginMetadata) req.pluginMetadata = spec.pluginMetadata;
  return req;
}

function buildMeta(job: ActiveWorkerJob): BackgroundWorkerMeta {
  return {
    jobKey: job.jobKey,
    workerThreadId: job.workerThreadId,
    runToken: job.runToken,
    startedAt: job.startedAt,
    durationMs: Math.max(0, Date.now() - job.startedAt),
  };
}

export function createBackgroundWorkerRunner(bb: BackgroundWorkerBbApi): BackgroundWorkerRunner {
  let tokenSeq = 0;
  let disposed = false;

  const jobsByThreadId = new Map<string, ActiveWorkerJob>();
  const threadIdsByKey = new Map<string, Set<string>>();
  const inFlightTokensByKey = new Map<string, Set<number>>();

  const addThreadKeyIndex = (jobKey: string, threadId: string): void => {
    let ids = threadIdsByKey.get(jobKey);
    if (!ids) {
      ids = new Set<string>();
      threadIdsByKey.set(jobKey, ids);
    }
    ids.add(threadId);
  };

  const removeThreadKeyIndex = (jobKey: string, threadId: string): void => {
    const ids = threadIdsByKey.get(jobKey);
    if (!ids) return;
    ids.delete(threadId);
    if (ids.size === 0) {
      threadIdsByKey.delete(jobKey);
    }
  };

  const addInFlightToken = (jobKey: string, runToken: number): void => {
    let tokens = inFlightTokensByKey.get(jobKey);
    if (!tokens) {
      tokens = new Set<number>();
      inFlightTokensByKey.set(jobKey, tokens);
    }
    tokens.add(runToken);
  };

  const consumeInFlightToken = (jobKey: string, runToken: number): boolean => {
    const tokens = inFlightTokensByKey.get(jobKey);
    if (!tokens || !tokens.has(runToken)) return false;
    tokens.delete(runToken);
    if (tokens.size === 0) {
      inFlightTokensByKey.delete(jobKey);
    }
    return true;
  };

  const deleteWorkerThread = async (
    workerThreadId: string,
    jobKey: string,
    logErrors: boolean,
  ): Promise<void> => {
    try {
      await bb.sdk.threads.delete({
        threadId: workerThreadId,
        childThreadsConfirmed: true,
      });
    } catch (err) {
      if (logErrors) {
        bb.log.warn(
          `[background-workers] cleanup-error key=${jobKey} thread=${workerThreadId} code=${classifySafeErrorCode(err)}`,
        );
      }
    }
  };

  const detachActiveJob = (workerThreadId: string): ActiveWorkerJob | null => {
    const job = jobsByThreadId.get(workerThreadId);
    if (!job) return null;
    jobsByThreadId.delete(workerThreadId);
    removeThreadKeyIndex(job.jobKey, workerThreadId);
    if (job.timeoutId !== null) {
      clearTimeout(job.timeoutId);
      job.timeoutId = null;
    }
    return job;
  };

  const runFinallyAndCleanup = async (
    job: ActiveWorkerJob,
    meta: BackgroundWorkerMeta,
  ): Promise<void> => {
    if (job.onFinally) {
      try {
        await job.onFinally(meta);
      } catch (err) {
        bb.log.warn(
          `[background-workers] cleanup-error key=${job.jobKey} thread=${job.workerThreadId} code=${classifySafeErrorCode(err)}`,
        );
      }
    }
    await deleteWorkerThread(job.workerThreadId, job.jobKey, true);
  };

  const handleTimeout = async (workerThreadId: string, expectedToken: number): Promise<void> => {
    const existing = jobsByThreadId.get(workerThreadId);
    if (!existing || existing.runToken !== expectedToken || existing.cancelled || disposed) {
      return;
    }
    const job = detachActiveJob(workerThreadId);
    if (!job) return;

    const meta = buildMeta(job);
    bb.log.warn(
      `[background-workers] timeout key=${job.jobKey} thread=${job.workerThreadId} timeoutMs=${job.timeoutMs}`,
    );

    try {
      await job.onError("timeout", meta);
    } catch (err) {
      bb.log.warn(
        `[background-workers] failed key=${job.jobKey} thread=${job.workerThreadId} code=${classifySafeErrorCode(err)}`,
      );
    } finally {
      await runFinallyAndCleanup(job, meta);
    }
  };

  const cancelByThreadId = (workerThreadId: string, reason = "cancelled"): boolean => {
    const job = detachActiveJob(workerThreadId);
    if (!job) return false;
    job.cancelled = true;
    bb.log.debug(
      `[background-workers] cancel key=${job.jobKey} thread=${job.workerThreadId} reason=${reason}`,
    );
    void deleteWorkerThread(job.workerThreadId, job.jobKey, false);
    return true;
  };

  const cancelByKey = (jobKey: string, reason = "cancelled"): boolean => {
    let cancelledAny = false;

    const inFlight = inFlightTokensByKey.get(jobKey);
    if (inFlight && inFlight.size > 0) {
      inFlightTokensByKey.delete(jobKey);
      cancelledAny = true;
    }

    const threadIds = threadIdsByKey.get(jobKey);
    if (threadIds && threadIds.size > 0) {
      for (const threadId of [...threadIds]) {
        if (cancelByThreadId(threadId, reason)) {
          cancelledAny = true;
        }
      }
    }

    return cancelledAny;
  };

  const spawn = async (spec: BackgroundWorkerJobSpec): Promise<BackgroundWorkerHandle> => {
    if (disposed) {
      throw new Error("Background worker runner is disposed");
    }

    const replaceExisting = spec.replaceExisting ?? true;
    if (replaceExisting) {
      cancelByKey(spec.jobKey, "superseded");
    }

    const runToken = ++tokenSeq;
    const startedAt = Date.now();
    addInFlightToken(spec.jobKey, runToken);

    let spawned: { id: string };
    try {
      spawned = await bb.sdk.threads.spawn(buildSpawnRequest(spec));
    } catch (err) {
      consumeInFlightToken(spec.jobKey, runToken);
      throw err;
    }

    // Check synchronously after spawn resolves whether this run was cancelled, superseded, or disposed while in flight.
    const stillValid = consumeInFlightToken(spec.jobKey, runToken);
    if (disposed || !stillValid) {
      bb.log.debug(
        `[background-workers] cancel key=${spec.jobKey} thread=${spawned.id} reason=cancelled-in-flight`,
      );
      void deleteWorkerThread(spawned.id, spec.jobKey, false);
      return {
        jobKey: spec.jobKey,
        workerThreadId: spawned.id,
        runToken,
        cancel: () => false,
      };
    }

    // Register synchronously before any further `await` per BB SDK event ordering contract
    // (thread.idle / thread.failed can fire immediately after spawn resolves).
    const job: ActiveWorkerJob = {
      jobKey: spec.jobKey,
      workerThreadId: spawned.id,
      runToken,
      startedAt,
      timeoutMs: spec.timeoutMs,
      onSuccess: spec.onSuccess,
      onError: spec.onError,
      onFinally: spec.onFinally,
      timeoutId: null,
      cancelled: false,
    };

    if (Number.isFinite(spec.timeoutMs) && spec.timeoutMs > 0) {
      job.timeoutId = setTimeout(() => {
        void handleTimeout(spawned.id, runToken);
      }, spec.timeoutMs);
    }

    jobsByThreadId.set(spawned.id, job);
    addThreadKeyIndex(spec.jobKey, spawned.id);

    bb.log.debug(`[background-workers] spawn key=${spec.jobKey} thread=${spawned.id}`);

    return {
      jobKey: spec.jobKey,
      workerThreadId: spawned.id,
      runToken,
      cancel: (reason?: string) => cancelByThreadId(spawned.id, reason),
    };
  };

  const handleThreadIdle = async (
    workerThreadId: string,
    lastAssistantText: string | null,
  ): Promise<boolean> => {
    if (disposed) return false;
    const job = detachActiveJob(workerThreadId);
    if (!job || job.cancelled) return false;

    const meta = buildMeta(job);
    bb.log.debug(
      `[background-workers] complete key=${job.jobKey} thread=${workerThreadId} durationMs=${meta.durationMs}`,
    );

    try {
      await job.onSuccess(lastAssistantText, meta);
    } catch (err) {
      bb.log.warn(
        `[background-workers] failed key=${job.jobKey} thread=${workerThreadId} code=${classifySafeErrorCode(err)}`,
      );
    } finally {
      await runFinallyAndCleanup(job, meta);
    }

    return true;
  };

  const handleThreadFailed = async (
    workerThreadId: string,
    errorMessage?: string | null,
  ): Promise<boolean> => {
    if (disposed) return false;
    const job = detachActiveJob(workerThreadId);
    if (!job || job.cancelled) return false;

    const meta = buildMeta(job);
    const safeCode = classifySafeErrorCode(errorMessage);

    bb.log.warn(
      `[background-workers] failed key=${job.jobKey} thread=${workerThreadId} code=${safeCode}`,
    );

    try {
      await job.onError(safeCode, meta);
    } catch (err) {
      bb.log.warn(
        `[background-workers] failed key=${job.jobKey} thread=${workerThreadId} code=${classifySafeErrorCode(err)}`,
      );
    } finally {
      await runFinallyAndCleanup(job, meta);
    }

    return true;
  };

  const hasJob = (workerThreadId: string): boolean => jobsByThreadId.has(workerThreadId);

  const hasJobKey = (jobKey: string): boolean => {
    const active = threadIdsByKey.get(jobKey);
    if (active && active.size > 0) return true;
    const inFlight = inFlightTokensByKey.get(jobKey);
    return Boolean(inFlight && inFlight.size > 0);
  };

  const activeCount = (): number => jobsByThreadId.size;

  const dispose = (): void => {
    disposed = true;
    tokenSeq += 1;
    inFlightTokensByKey.clear();

    const activeJobs = [...jobsByThreadId.values()];
    jobsByThreadId.clear();
    threadIdsByKey.clear();

    for (const job of activeJobs) {
      job.cancelled = true;
      if (job.timeoutId !== null) {
        clearTimeout(job.timeoutId);
        job.timeoutId = null;
      }
      bb.log.debug(
        `[background-workers] cancel key=${job.jobKey} thread=${job.workerThreadId} reason=disposed`,
      );
      void deleteWorkerThread(job.workerThreadId, job.jobKey, false);
    }
  };

  return {
    spawn,
    cancelByKey,
    cancelByThreadId,
    handleThreadIdle,
    handleThreadFailed,
    hasJob,
    hasJobKey,
    activeCount,
    dispose,
  };
}
