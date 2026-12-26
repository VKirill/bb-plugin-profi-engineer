import assert from "node:assert/strict";
import test from "node:test";
import {
  createBackgroundWorkerRunner,
  type BackgroundWorkerBbApi,
  type BackgroundWorkerJobSpec,
  type BackgroundWorkerMeta,
  type BackgroundWorkerSpawnRequest,
} from "./modules/background-workers/index.ts";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createMockWorkerBb(opts?: {
  onSpawn?: (req: BackgroundWorkerSpawnRequest, seq: number) => Promise<{ id: string }>;
  onDelete?: (args: { threadId: string; childThreadsConfirmed?: boolean }) => Promise<unknown>;
}) {
  let spawnSeq = 0;
  const logs = {
    debug: [] as string[],
    warn: [] as string[],
  };
  const spawnCalls: BackgroundWorkerSpawnRequest[] = [];
  const deleteCalls: Array<{ threadId: string; childThreadsConfirmed?: boolean }> = [];

  const bb: BackgroundWorkerBbApi = {
    log: {
      debug: (message: string) => {
        logs.debug.push(message);
      },
      warn: (message: string) => {
        logs.warn.push(message);
      },
    },
    sdk: {
      threads: {
        spawn: async (args: BackgroundWorkerSpawnRequest) => {
          spawnCalls.push(args);
          const seq = ++spawnSeq;
          if (opts?.onSpawn) {
            return await opts.onSpawn(args, seq);
          }
          return { id: `thr_worker_${seq}` };
        },
        delete: async (args: { threadId: string; childThreadsConfirmed?: boolean }) => {
          deleteCalls.push(args);
          if (opts?.onDelete) {
            return await opts.onDelete(args);
          }
          return { ok: true };
        },
      },
    },
  };

  return { bb, logs, spawnCalls, deleteCalls };
}

function makeJobSpec(overrides: Partial<BackgroundWorkerJobSpec> = {}): BackgroundWorkerJobSpec {
  return {
    jobKey: "job:default",
    projectId: "proj_1",
    title: "Background worker",
    prompt: "Analyze input safely.",
    timeoutMs: 1_000,
    onSuccess: () => {},
    onError: () => {},
    ...overrides,
  };
}

// ==================== 1. SPAWN + IDLE FINALIZATION + GUARANTEED CLEANUP ====================

test("background worker runner spawns hidden thread, finalizes on idle, invokes onFinally, and deletes thread", async () => {
  const { bb, spawnCalls, deleteCalls } = createMockWorkerBb();
  const runner = createBackgroundWorkerRunner(bb);

  const callOrder: string[] = [];
  let receivedText: string | null = null;
  let successMeta: BackgroundWorkerMeta | null = null;
  let finallyMeta: BackgroundWorkerMeta | null = null;
  let errorCalled = false;

  const handle = await runner.spawn(
    makeJobSpec({
      jobKey: "glossary:card_1",
      projectId: "proj_alpha",
      environmentId: "env_42",
      lifecycleOwnerThreadId: "thr_main_1",
      providerId: "antigravity-pool",
      model: "gemini-3.8-flash",
      reasoningLevel: "low",
      title: "Glossary worker",
      prompt: "Extract glossary terms.",
      pluginMetadata: { profiRole: "glossary-worker", cardId: "card_1" },
      onSuccess: (text, meta) => {
        callOrder.push("onSuccess");
        receivedText = text;
        successMeta = meta;
      },
      onError: () => {
        errorCalled = true;
      },
      onFinally: (meta) => {
        callOrder.push("onFinally");
        finallyMeta = meta;
      },
    }),
  );

  assert.equal(handle.jobKey, "glossary:card_1");
  assert.equal(handle.workerThreadId, "thr_worker_1");
  assert.equal(handle.runToken, 1);
  assert.equal(runner.hasJob("thr_worker_1"), true);
  assert.equal(runner.hasJobKey("glossary:card_1"), true);
  assert.equal(runner.activeCount(), 1);

  assert.equal(spawnCalls.length, 1);
  assert.deepEqual(spawnCalls[0], {
    projectId: "proj_alpha",
    environment: { type: "reuse", environmentId: "env_42" },
    visibility: "hidden",
    title: "Glossary worker",
    prompt: "Extract glossary terms.",
    providerId: "antigravity-pool",
    model: "gemini-3.8-flash",
    reasoningLevel: "low",
    lifecycleOwnerThreadId: "thr_main_1",
    pluginMetadata: { profiRole: "glossary-worker", cardId: "card_1" },
  });

  const handled = await runner.handleThreadIdle("thr_worker_1", '{"terms":[]}');
  assert.equal(handled, true);
  assert.equal(errorCalled, false);
  assert.equal(receivedText, '{"terms":[]}');
  assert.deepEqual(callOrder, ["onSuccess", "onFinally"]);
  assert.ok(successMeta);
  assert.deepEqual(finallyMeta, successMeta);
  assert.equal((successMeta as BackgroundWorkerMeta).jobKey, "glossary:card_1");
  assert.equal((successMeta as BackgroundWorkerMeta).workerThreadId, "thr_worker_1");
  assert.equal((successMeta as BackgroundWorkerMeta).runToken, 1);
  assert.ok((successMeta as BackgroundWorkerMeta).durationMs >= 0);

  assert.equal(runner.hasJob("thr_worker_1"), false);
  assert.equal(runner.hasJobKey("glossary:card_1"), false);
  assert.equal(runner.activeCount(), 0);
  assert.deepEqual(deleteCalls, [{ threadId: "thr_worker_1", childThreadsConfirmed: true }]);

  // Duplicate idle event after completion is ignored.
  const secondHandled = await runner.handleThreadIdle("thr_worker_1", "duplicate");
  assert.equal(secondHandled, false);
  assert.equal(deleteCalls.length, 1);

  runner.dispose();
});

test("background worker runner still invokes onFinally and deletes hidden thread when onSuccess throws", async () => {
  const { bb, deleteCalls, logs } = createMockWorkerBb();
  const runner = createBackgroundWorkerRunner(bb);

  let finallyCount = 0;
  const handle = await runner.spawn(
    makeJobSpec({
      jobKey: "brief:throw",
      onSuccess: () => {
        throw new Error("boom in onSuccess");
      },
      onFinally: () => {
        finallyCount += 1;
      },
    }),
  );

  const handled = await runner.handleThreadIdle(handle.workerThreadId, "payload");
  assert.equal(handled, true);
  assert.equal(finallyCount, 1);
  assert.equal(runner.activeCount(), 0);
  assert.deepEqual(deleteCalls, [{ threadId: handle.workerThreadId, childThreadsConfirmed: true }]);
  assert.ok(logs.warn.some((line) => line.includes("boom in onSuccess")));

  runner.dispose();
});

// ==================== 2. PER-JOB TIMEOUT HANDLING ====================

test("background worker runner fires onError on timeout, cleans up active map, deletes thread, and ignores late idle", async () => {
  const done = createDeferred<void>();
  const deleted = createDeferred<void>();
  const { bb, deleteCalls, logs } = createMockWorkerBb({
    onDelete: async () => {
      deleted.resolve();
      return { ok: true };
    },
  });
  const runner = createBackgroundWorkerRunner(bb);

  const errors: Array<{ reason: string; meta: BackgroundWorkerMeta }> = [];
  let successCount = 0;
  let finallyCount = 0;

  const handle = await runner.spawn(
    makeJobSpec({
      jobKey: "scout:timeout",
      timeoutMs: 15,
      onSuccess: () => {
        successCount += 1;
      },
      onError: (reason, meta) => {
        errors.push({ reason, meta });
      },
      onFinally: () => {
        finallyCount += 1;
        done.resolve();
      },
    }),
  );

  assert.equal(runner.hasJob(handle.workerThreadId), true);
  assert.equal(runner.activeCount(), 1);

  await Promise.all([done.promise, deleted.promise]);

  assert.equal(errors.length, 1);
  assert.equal(errors[0].reason, "timeout");
  assert.equal(errors[0].meta.jobKey, "scout:timeout");
  assert.equal(errors[0].meta.workerThreadId, handle.workerThreadId);
  assert.equal(errors[0].meta.runToken, handle.runToken);
  assert.equal(finallyCount, 1);
  assert.equal(runner.hasJob(handle.workerThreadId), false);
  assert.equal(runner.hasJobKey("scout:timeout"), false);
  assert.equal(runner.activeCount(), 0);
  assert.deepEqual(deleteCalls, [{ threadId: handle.workerThreadId, childThreadsConfirmed: true }]);
  assert.ok(logs.warn.some((line) => line.includes("timeout") && line.includes("scout:timeout")));

  // Late idle / failed events after timeout must be ignored.
  const lateIdle = await runner.handleThreadIdle(handle.workerThreadId, "late response");
  const lateFailed = await runner.handleThreadFailed(handle.workerThreadId, "late error");
  assert.equal(lateIdle, false);
  assert.equal(lateFailed, false);
  assert.equal(successCount, 0);
  assert.equal(errors.length, 1);
  assert.equal(finallyCount, 1);

  runner.dispose();
});

// ==================== 3. EXPLICIT CANCELLATION & SUPERSEDING ====================

test("cancelByKey and cancelByThreadId discard late completions and delete hidden threads", async () => {
  const { bb, deleteCalls } = createMockWorkerBb();
  const runner = createBackgroundWorkerRunner(bb);

  let successCount = 0;
  let errorCount = 0;
  let finallyCount = 0;

  const h1 = await runner.spawn(
    makeJobSpec({
      jobKey: "job:by-key",
      onSuccess: () => {
        successCount += 1;
      },
      onError: () => {
        errorCount += 1;
      },
      onFinally: () => {
        finallyCount += 1;
      },
    }),
  );

  const h2 = await runner.spawn(
    makeJobSpec({
      jobKey: "job:by-thread",
      onSuccess: () => {
        successCount += 1;
      },
      onError: () => {
        errorCount += 1;
      },
      onFinally: () => {
        finallyCount += 1;
      },
    }),
  );

  // Monotonic run tokens.
  assert.ok(h2.runToken > h1.runToken);
  assert.equal(runner.activeCount(), 2);

  assert.equal(runner.cancelByKey("job:by-key", "manual-stop"), true);
  assert.equal(runner.cancelByKey("job:by-key", "manual-stop"), false);
  assert.equal(runner.hasJob(h1.workerThreadId), false);
  assert.equal(runner.hasJobKey("job:by-key"), false);
  assert.equal(runner.activeCount(), 1);

  assert.equal(runner.cancelByThreadId(h2.workerThreadId, "thread-stop"), true);
  assert.equal(runner.cancelByThreadId(h2.workerThreadId, "thread-stop"), false);
  assert.equal(runner.hasJob(h2.workerThreadId), false);
  assert.equal(runner.hasJobKey("job:by-thread"), false);
  assert.equal(runner.activeCount(), 0);

  // Late completions on cancelled jobs must be discarded.
  assert.equal(await runner.handleThreadIdle(h1.workerThreadId, "stale-1"), false);
  assert.equal(await runner.handleThreadFailed(h1.workerThreadId, "stale-err-1"), false);
  assert.equal(await runner.handleThreadIdle(h2.workerThreadId, "stale-2"), false);
  assert.equal(await runner.handleThreadFailed(h2.workerThreadId, "stale-err-2"), false);

  assert.equal(successCount, 0);
  assert.equal(errorCount, 0);
  assert.equal(finallyCount, 0);
  assert.deepEqual(deleteCalls, [
    { threadId: h1.workerThreadId, childThreadsConfirmed: true },
    { threadId: h2.workerThreadId, childThreadsConfirmed: true },
  ]);

  runner.dispose();
});

test("replaceExisting: true supersedes prior active and in-flight jobs on the same jobKey", async () => {
  const inFlightSpawn = createDeferred<{ id: string }>();
  const { bb, deleteCalls } = createMockWorkerBb({
    onSpawn: async (_req, seq) => {
      if (seq === 2) {
        return await inFlightSpawn.promise;
      }
      return { id: `thr_worker_${seq}` };
    },
  });
  const runner = createBackgroundWorkerRunner(bb);

  const completed: string[] = [];

  // Job 1 spawns normally.
  const h1 = await runner.spawn(
    makeJobSpec({
      jobKey: "brief:scope_1",
      replaceExisting: true,
      onSuccess: (text) => {
        completed.push(`job1:${text}`);
      },
    }),
  );

  // Job 2 starts spawning on the same key -> supersedes Job 1 immediately, stays in flight.
  const h2Promise = runner.spawn(
    makeJobSpec({
      jobKey: "brief:scope_1",
      replaceExisting: true,
      onSuccess: (text) => {
        completed.push(`job2:${text}`);
      },
    }),
  );

  assert.equal(runner.hasJob(h1.workerThreadId), false);
  assert.equal(runner.hasJobKey("brief:scope_1"), true); // in-flight token tracked

  // Job 3 spawns on the same key while Job 2 is still in flight -> supersedes Job 2's in-flight token.
  const h3 = await runner.spawn(
    makeJobSpec({
      jobKey: "brief:scope_1",
      replaceExisting: true,
      onSuccess: (text) => {
        completed.push(`job3:${text}`);
      },
    }),
  );

  // Resolve Job 2's delayed spawn -> must be discarded & deleted immediately.
  inFlightSpawn.resolve({ id: "thr_worker_2_stale" });
  const h2 = await h2Promise;

  assert.ok(h2.runToken > h1.runToken);
  assert.ok(h3.runToken > h2.runToken);
  assert.equal(h2.cancel(), false);
  assert.equal(runner.hasJob(h2.workerThreadId), false);
  assert.equal(runner.hasJob(h3.workerThreadId), true);
  assert.equal(runner.activeCount(), 1);

  // Late idle for Job 1 and Job 2 are discarded; Job 3 completes cleanly.
  assert.equal(await runner.handleThreadIdle(h1.workerThreadId, "stale-1"), false);
  assert.equal(await runner.handleThreadIdle(h2.workerThreadId, "stale-2"), false);
  assert.equal(await runner.handleThreadIdle(h3.workerThreadId, "fresh-3"), true);

  assert.deepEqual(completed, ["job3:fresh-3"]);
  assert.deepEqual(deleteCalls, [
    { threadId: h1.workerThreadId, childThreadsConfirmed: true },
    { threadId: "thr_worker_2_stale", childThreadsConfirmed: true },
    { threadId: h3.workerThreadId, childThreadsConfirmed: true },
  ]);

  runner.dispose();
});

// ==================== 4. FAILURE PATH ON handleThreadFailed ====================

test("handleThreadFailed fires onError with trimmed reason, invokes onFinally, and deletes hidden thread", async () => {
  const { bb, deleteCalls, logs } = createMockWorkerBb();
  const runner = createBackgroundWorkerRunner(bb);

  const callOrder: string[] = [];
  const errors: Array<{ reason: string; meta: BackgroundWorkerMeta }> = [];
  let successCount = 0;

  const h1 = await runner.spawn(
    makeJobSpec({
      jobKey: "glossary:fail_1",
      onSuccess: () => {
        successCount += 1;
      },
      onError: (reason, meta) => {
        callOrder.push("onError");
        errors.push({ reason, meta });
      },
      onFinally: () => {
        callOrder.push("onFinally");
      },
    }),
  );

  const handled1 = await runner.handleThreadFailed(h1.workerThreadId, "  upstream 503  ");
  assert.equal(handled1, true);
  assert.equal(successCount, 0);
  assert.deepEqual(callOrder, ["onError", "onFinally"]);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].reason, "upstream 503");
  assert.equal(errors[0].meta.jobKey, "glossary:fail_1");
  assert.equal(runner.activeCount(), 0);
  assert.deepEqual(deleteCalls, [{ threadId: h1.workerThreadId, childThreadsConfirmed: true }]);
  assert.ok(logs.warn.some((line) => line.includes("upstream 503")));

  // Blank errorMessage falls back to "failed", and onFinally + delete still run if onError throws.
  let finally2 = 0;
  let capturedReason2 = "";
  const h2 = await runner.spawn(
    makeJobSpec({
      jobKey: "glossary:fail_2",
      onError: (reason) => {
        capturedReason2 = reason;
        throw new Error("onError exploded");
      },
      onFinally: () => {
        finally2 += 1;
      },
    }),
  );

  const handled2 = await runner.handleThreadFailed(h2.workerThreadId, "   ");
  assert.equal(handled2, true);
  assert.equal(capturedReason2, "failed");
  assert.equal(finally2, 1);
  assert.equal(runner.activeCount(), 0);
  assert.deepEqual(deleteCalls[1], { threadId: h2.workerThreadId, childThreadsConfirmed: true });

  runner.dispose();
});

// ==================== 5. dispose() CLEANUP ====================

test("dispose clears pending timers, invalidates tokens, best-effort deletes active & in-flight threads, and rejects new spawns", async () => {
  const inFlightSpawn = createDeferred<{ id: string }>();
  const { bb, deleteCalls } = createMockWorkerBb({
    onSpawn: async (_req, seq) => {
      if (seq === 3) {
        return await inFlightSpawn.promise;
      }
      return { id: `thr_worker_${seq}` };
    },
    onDelete: async ({ threadId }) => {
      if (threadId === "thr_worker_1") {
        throw new Error("best-effort delete failure");
      }
      return { ok: true };
    },
  });
  const runner = createBackgroundWorkerRunner(bb);

  let callbackCount = 0;
  const h1 = await runner.spawn(
    makeJobSpec({
      jobKey: "dispose:1",
      timeoutMs: 15,
      onSuccess: () => {
        callbackCount += 1;
      },
      onError: () => {
        callbackCount += 1;
      },
      onFinally: () => {
        callbackCount += 1;
      },
    }),
  );

  const h2 = await runner.spawn(
    makeJobSpec({
      jobKey: "dispose:2",
      timeoutMs: 15,
      onSuccess: () => {
        callbackCount += 1;
      },
      onError: () => {
        callbackCount += 1;
      },
      onFinally: () => {
        callbackCount += 1;
      },
    }),
  );

  const h3Promise = runner.spawn(
    makeJobSpec({
      jobKey: "dispose:3-inflight",
      timeoutMs: 15,
      onSuccess: () => {
        callbackCount += 1;
      },
      onError: () => {
        callbackCount += 1;
      },
    }),
  );

  assert.equal(runner.activeCount(), 2);

  runner.dispose();

  assert.equal(runner.activeCount(), 0);
  assert.equal(runner.hasJob(h1.workerThreadId), false);
  assert.equal(runner.hasJob(h2.workerThreadId), false);
  assert.equal(runner.hasJobKey("dispose:1"), false);
  assert.equal(runner.hasJobKey("dispose:3-inflight"), false);

  // Resolve in-flight spawn after dispose -> deleted best-effort and never registered.
  inFlightSpawn.resolve({ id: "thr_worker_3_after_dispose" });
  const h3 = await h3Promise;
  assert.equal(runner.activeCount(), 0);
  assert.equal(runner.hasJob(h3.workerThreadId), false);

  // Wait past the original 15ms timeout window to confirm timers were cleared.
  await delay(25);

  // Late events after dispose are ignored.
  assert.equal(await runner.handleThreadIdle(h1.workerThreadId, "late"), false);
  assert.equal(await runner.handleThreadFailed(h2.workerThreadId, "late"), false);
  assert.equal(callbackCount, 0);

  assert.deepEqual(deleteCalls, [
    { threadId: h1.workerThreadId, childThreadsConfirmed: true },
    { threadId: h2.workerThreadId, childThreadsConfirmed: true },
    { threadId: "thr_worker_3_after_dispose", childThreadsConfirmed: true },
  ]);

  // Spawning after dispose rejects immediately.
  await assert.rejects(() => runner.spawn(makeJobSpec({ jobKey: "dispose:after" })), {
    message: "Background worker runner is disposed",
  });
});

// ==================== 6. LOG MOCK & NO PROMPT BODY LEAKAGE ====================

test("bb.log captures structured lifecycle events cleanly without ever logging prompt bodies", async () => {
  const SECRET_PROMPT = "TOP_SECRET_USER_PROMPT_BODY_9f8e7d6c5b4a\nLine 2 with private code";
  const { bb, logs } = createMockWorkerBb({
    onDelete: async ({ threadId }) => {
      if (threadId === "thr_worker_2") {
        throw new Error("simulated delete error");
      }
      return { ok: true };
    },
  });
  const runner = createBackgroundWorkerRunner(bb);

  // 1. Spawn + complete
  const h1 = await runner.spawn(
    makeJobSpec({
      jobKey: "log:ok",
      prompt: SECRET_PROMPT,
    }),
  );
  await runner.handleThreadIdle(h1.workerThreadId, "ok");

  // 2. Spawn + fail + cleanup error
  const h2 = await runner.spawn(
    makeJobSpec({
      jobKey: "log:fail",
      prompt: SECRET_PROMPT,
    }),
  );
  await runner.handleThreadFailed(h2.workerThreadId, "model error");

  // 3. Spawn + timeout
  const timeoutDone = createDeferred<void>();
  await runner.spawn(
    makeJobSpec({
      jobKey: "log:timeout",
      prompt: SECRET_PROMPT,
      timeoutMs: 15,
      onFinally: () => timeoutDone.resolve(),
    }),
  );
  await timeoutDone.promise;

  // 4. Spawn + cancel
  const h4 = await runner.spawn(
    makeJobSpec({
      jobKey: "log:cancel",
      prompt: SECRET_PROMPT,
    }),
  );
  runner.cancelByThreadId(h4.workerThreadId, "done-testing");

  const allLogs = [...logs.debug, ...logs.warn];
  assert.ok(logs.debug.some((line) => line.includes("[background-workers] spawn key=log:ok")));
  assert.ok(logs.debug.some((line) => line.includes("[background-workers] complete key=log:ok")));
  assert.ok(logs.debug.some((line) => line.includes("[background-workers] cancel key=log:cancel")));
  assert.ok(logs.warn.some((line) => line.includes("[background-workers] failed key=log:fail")));
  assert.ok(logs.warn.some((line) => line.includes("[background-workers] cleanup-error key=log:fail")));
  assert.ok(logs.warn.some((line) => line.includes("[background-workers] timeout key=log:timeout")));

  for (const line of allLogs) {
    assert.equal(line.includes("TOP_SECRET_USER_PROMPT_BODY"), false, `Prompt leaked in log: ${line}`);
    assert.equal(line.includes("private code"), false, `Prompt line leaked in log: ${line}`);
  }

  runner.dispose();
});
