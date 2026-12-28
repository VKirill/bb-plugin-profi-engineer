import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import plugin from "../server.ts";
import { GLOSSARY_KV_KEY } from "./modules/glossary/index.ts";
import type { StoredGlossaryItem } from "./types.ts";

function assertStrictJsonValue(value: unknown, path = "$", seen = new Set<unknown>()): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`non-finite number at ${path}`);
    return;
  }
  if (typeof value !== "object") {
    throw new Error(`rpc result at ${path} is not a JSON value (${typeof value})`);
  }
  if (seen.has(value)) throw new Error(`circular JSON at ${path}`);
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) assertStrictJsonValue(value[i], `${path}[${i}]`, seen);
      return;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new Error(`rpc result at ${path} is not plain object`);
    }
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      assertStrictJsonValue(v, `${path}.${k}`, seen);
    }
  } finally {
    seen.delete(value);
  }
}

/**
 * Emulates BB's `bb.storage.migrate(db, statements)` with `_bb_migrations` table & SHA-256 hash checks.
 */
function runBbStyleMigrations(db: DatabaseSync, statements: string[]): void {
  db.exec(`CREATE TABLE IF NOT EXISTS _bb_migrations (id INTEGER PRIMARY KEY, hash TEXT NOT NULL)`);
  const existingRows = db.prepare(`SELECT id, hash FROM _bb_migrations ORDER BY id ASC`).all() as Array<{
    id: number;
    hash: string;
  }>;
  const existing = new Map(existingRows.map((r) => [r.id, r.hash]));
  db.exec("BEGIN IMMEDIATE");
  try {
    for (let i = 0; i < statements.length; i += 1) {
      const sql = statements[i]!;
      const hash = createHash("sha256").update(sql).digest("hex");
      const prevHash = existing.get(i);
      if (prevHash !== undefined) {
        if (prevHash !== hash) {
          throw new Error(`Migration ${i} hash mismatch`);
        }
        continue;
      }
      db.exec(sql);
      db.prepare(`INSERT INTO _bb_migrations (id, hash) VALUES (?, ?)`).run(i, hash);
    }
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }
}

function createSqliteHost(opts?: {
  kv?: Map<string, unknown>;
  dbPath?: string;
  dataDir?: string;
  failKvDelete?: boolean;
  failDbMigrationOnce?: boolean;
}) {
  const dataDir = opts?.dataDir ?? mkdtempSync(join(tmpdir(), "profi-glossary-db-"));
  const dbPath = opts?.dbPath ?? join(dataDir, "data.db");
  const kv = opts?.kv ?? new Map<string, unknown>();
  const db = new DatabaseSync(dbPath);
  const invalidatedTags: string[][] = [];
  const publishedEvents: Array<{ event: string; payload: unknown }> = [];
  const disposeHooks: Array<() => void | Promise<void>> = [];
  let rpcHandlers: Record<string, (input: unknown) => Promise<unknown>> = {};
  let migrateFailRemaining = opts?.failDbMigrationOnce ? 1 : 0;

  const bb = {
    pluginId: "profi-engineer",
    server: { experimental_dataDir: dataDir },
    log: {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
    },
    onDispose: (hook: () => void | Promise<void>) => {
      disposeHooks.push(hook);
    },
    events: { on: () => {} },
    http: { experimental_websocket: () => {} },
    storage: {
      kv: {
        list: async (prefix = "") => [...kv.keys()].filter((k) => k.startsWith(prefix)),
        get: async (k: string) => kv.get(k),
        set: async (k: string, v: unknown) => {
          kv.set(k, v);
        },
        delete: async (k: string) => {
          if (opts?.failKvDelete && k === GLOSSARY_KV_KEY) {
            throw new Error("simulated kv delete failure");
          }
          kv.delete(k);
        },
      },
      database: () => db,
      migrate: (targetDb: unknown, statements: string[]) => {
        if (migrateFailRemaining > 0) {
          migrateFailRemaining -= 1;
          throw new Error("simulated sqlite lock failure");
        }
        runBbStyleMigrations(targetDb as DatabaseSync, statements);
      },
    },
    realtime: {
      publish: (event: string, payload: unknown) => {
        publishedEvents.push({ event, payload });
      },
    },
    rpc: {
      register: (_contract: unknown, handlers: Record<string, (input: unknown) => Promise<unknown>>) => {
        rpcHandlers = {};
        for (const [k, fn] of Object.entries(handlers)) {
          rpcHandlers[k] = async (input: unknown) => {
            const res = await fn(input);
            assertStrictJsonValue(res, `$result.${k}`);
            return res;
          };
        }
      },
      experimental_invalidate: (tags: string[]) => {
        invalidatedTags.push(tags);
      },
    },
    agents: { configure: () => {}, registerTool: () => {} },
    sdk: {
      projects: { list: async () => [] },
      plugins: { list: async () => [], callRpc: async () => { throw new Error("unavailable"); } },
      threads: {
        list: async () => [],
        get: async () => ({ id: "thr_x", projectId: "proj_1", status: "idle" }),
        spawn: async () => ({ id: "thr_spawn" }),
        send: async () => ({ ok: true }),
        delete: async () => ({ ok: true }),
        getPluginMetadata: async () => ({ metadata: {} }),
        updatePluginMetadata: async () => ({ metadata: {} }),
        events: { list: async () => [] },
        queuedMessages: { list: async () => [], delete: async () => ({ ok: true }) },
      },
    },
  } as unknown as BbPluginApi;

  return {
    bb,
    kv,
    db,
    dbPath,
    dataDir,
    invalidatedTags,
    publishedEvents,
    getRpc: () => rpcHandlers,
    closeDbOnly: () => {
      for (const hook of disposeHooks) void hook();
      db.close();
    },
    cleanup: () => {
      for (const hook of disposeHooks) void hook();
      try {
        db.close();
      } catch {
        // already closed
      }
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function makeLargeGlossaryFixture(count: number): StoredGlossaryItem[] {
  const items: StoredGlossaryItem[] = [];
  const baseTs = 1_790_000_000_000;
  for (let i = 0; i < count; i += 1) {
    items.push({
      id: `g_seed_${String(i).padStart(4, "0")}`,
      term: `Термин инженерии №${i}`,
      ...(i % 2 === 0 ? { en: `Engineering Term ${i}` } : {}),
      meaning: `Подробное понятное объяснение термина №${i} для не-программиста с практическим примером и контекстом применения в реальном проекте.`,
      ...(i % 3 === 0 ? { action: `Попросить агента применить правило №${i} при следующем шаге и проверить результат тестом.` } : {}),
      domain: i % 4 === 0 ? "Backend & API" : i % 4 === 1 ? "Frontend UI" : i % 4 === 2 ? "DevOps & CI" : "Архитектура",
      role: "Инженер-архитектор",
      ...(i % 5 === 0 ? { mastered: true } : {}),
      usedCount: i % 7,
      createdAt: baseTs + i * 1000,
      updatedAt: baseTs + i * 1000,
    });
  }
  return items;
}

test("glossary SQLite migration: migrates 550 terms (>300KB, exceeding 256KB KV cap) without loss, deletes legacy KV after commit, and stays idempotent on reload", async (t) => {
  const fixture = makeLargeGlossaryFixture(550);
  const rawBytes = Buffer.byteLength(JSON.stringify(fixture), "utf8");
  assert.ok(rawBytes > 256 * 1024, `fixture (${rawBytes} bytes) must exceed 256KB KV cap`);

  const kv = new Map<string, unknown>([[GLOSSARY_KV_KEY, fixture]]);
  const host1 = createSqliteHost({ kv });
  t.after(() => host1.cleanup());

  await plugin(host1.bb);
  const res1 = (await host1.getRpc().listGlossary({})) as { items: StoredGlossaryItem[] };
  assert.equal(res1.items.length, 550, "all 550 terms must survive migration without 500-item truncation");
  assert.equal(kv.has(GLOSSARY_KV_KEY), false, "legacy KV glossary:v1 must be deleted after SQLite commit");

  // Verify exact field preservation for both mastered and non-mastered items
  const byId = new Map(res1.items.map((it) => [it.id, it]));
  const sample0 = byId.get("g_seed_0000")!;
  assert.equal(sample0.term, "Термин инженерии №0");
  assert.equal(sample0.en, "Engineering Term 0");
  assert.equal(sample0.action, "Попросить агента применить правило №0 при следующем шаге и проверить результат тестом.");
  assert.equal(sample0.mastered, true);
  assert.equal(sample0.usedCount, 0);

  const sample1 = byId.get("g_seed_0001")!;
  assert.equal(sample1.en, undefined);
  assert.equal(sample1.action, undefined);
  assert.equal(sample1.mastered, undefined);
  assert.equal(sample1.usedCount, 1);

  // Simulate plugin reload on the same data.db
  host1.closeDbOnly();
  const host2 = createSqliteHost({ kv, dbPath: host1.dbPath, dataDir: host1.dataDir });
  await plugin(host2.bb);
  const res2 = (await host2.getRpc().listGlossary({})) as { items: StoredGlossaryItem[] };
  assert.equal(res2.items.length, 550, "reloaded plugin must read all 550 terms from SQLite");
  host2.closeDbOnly();
});

test("glossary SQLite migration: failed DB migration preserves legacy KV; failed KV delete is idempotent on retry with zero duplicates", async (t) => {
  const fixture = makeLargeGlossaryFixture(12);

  // Part A: DB migration fails -> legacy KV MUST remain untouched!
  const kvA = new Map<string, unknown>([[GLOSSARY_KV_KEY, fixture]]);
  const hostA = createSqliteHost({ kv: kvA, failDbMigrationOnce: true });
  t.after(() => hostA.cleanup());

  await plugin(hostA.bb);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(kvA.has(GLOSSARY_KV_KEY), true, "legacy KV must NOT be deleted if SQLite migration failed");

  // Next call retries and succeeds cleanly
  const afterRetry = (await hostA.getRpc().listGlossary({})) as { items: StoredGlossaryItem[] };
  assert.equal(afterRetry.items.length, 12);
  assert.equal(kvA.has(GLOSSARY_KV_KEY), false);

  // Part B: SQLite commit succeeds, KV delete throws -> next plugin load runs INSERT OR IGNORE with zero duplicates
  const kvB = new Map<string, unknown>([[GLOSSARY_KV_KEY, fixture]]);
  const hostB1 = createSqliteHost({ kv: kvB, failKvDelete: true });
  t.after(() => hostB1.cleanup());

  await plugin(hostB1.bb);
  const resB1 = (await hostB1.getRpc().listGlossary({})) as { items: StoredGlossaryItem[] };
  assert.equal(resB1.items.length, 12);
  assert.equal(kvB.has(GLOSSARY_KV_KEY), true, "simulated kv delete error kept legacy key");

  hostB1.closeDbOnly();
  const hostB2 = createSqliteHost({
    kv: kvB,
    dbPath: hostB1.dbPath,
    dataDir: hostB1.dataDir,
    failKvDelete: false,
  });
  await plugin(hostB2.bb);
  const resB2 = (await hostB2.getRpc().listGlossary({})) as { items: StoredGlossaryItem[] };
  assert.equal(resB2.items.length, 12, "re-running migration after failed KV delete must not duplicate rows");
  assert.equal(kvB.has(GLOSSARY_KV_KEY), false, "legacy KV cleaned up once delete succeeds");
  hostB2.closeDbOnly();
});

test("glossary SQLite CRUD RPCs: toggleMastered, update, recordUse, delete, and domain mastery persist cleanly with strict JSON and zero KV writes", async (t) => {
  const fixture = makeLargeGlossaryFixture(5);
  const kv = new Map<string, unknown>([[GLOSSARY_KV_KEY, fixture]]);
  const host = createSqliteHost({ kv });
  t.after(() => host.cleanup());

  await plugin(host.bb);
  const rpc = host.getRpc();

  // Initial list migrates and deletes KV
  const initial = (await rpc.listGlossary({})) as { items: StoredGlossaryItem[] };
  assert.equal(initial.items.length, 5);
  assert.equal(kv.has(GLOSSARY_KV_KEY), false);

  // Toggle mastered on & off + missing id
  const toggleOn = (await rpc.toggleGlossaryMastered({ id: "g_seed_0001", mastered: true })) as { ok: boolean };
  assert.equal(toggleOn.ok, true);
  const toggleMissing = (await rpc.toggleGlossaryMastered({ id: "g_nonexistent", mastered: true })) as { ok: boolean };
  assert.equal(toggleMissing.ok, false);

  // Update term fields (including clearing optional `en` and `action`)
  const upd = (await rpc.updateGlossaryTerm({
    id: "g_seed_0000",
    term: "Обновлённый термин",
    en: "",
    meaning: "Новое простое описание",
    action: "  ",
    domain: "Backend & API",
  })) as { ok: boolean };
  assert.equal(upd.ok, true);

  // Record use (matches by Cyrillic term and by English alias case-insensitively)
  await rpc.recordGlossaryUse({ terms: ["обновлённый термин", "engineering term 2"] });

  const afterOps = (await rpc.listGlossary({})) as { items: StoredGlossaryItem[] };
  const map = new Map(afterOps.items.map((it) => [it.id, it]));
  assert.equal(map.get("g_seed_0001")?.mastered, true);
  assert.equal(map.get("g_seed_0000")?.term, "Обновлённый термин");
  assert.equal("en" in map.get("g_seed_0000")!, false, "cleared optional en must be omitted for strict JSON");
  assert.equal("action" in map.get("g_seed_0000")!, false, "cleared optional action must be omitted for strict JSON");
  assert.equal(map.get("g_seed_0000")?.usedCount, 1);
  assert.equal(map.get("g_seed_0002")?.usedCount, 3);

  // Domain mastery reads from SQLite state
  const mastery = (await rpc.getDomainMastery({ domain: "Frontend UI" })) as {
    mastery: { masteredCount: number; totalTerms: number };
  };
  assert.equal(mastery.mastery.totalTerms, 1);
  assert.equal(mastery.mastery.masteredCount, 1);

  // Delete term and confirm SQLite never writes back to KV
  const del = (await rpc.deleteGlossaryTerm({ id: "g_seed_0004" })) as { ok: boolean };
  assert.equal(del.ok, true);
  const afterDel = (await rpc.listGlossary({})) as { items: StoredGlossaryItem[] };
  assert.equal(afterDel.items.length, 4);
  assert.equal(kv.has(GLOSSARY_KV_KEY), false, "CRUD operations must stay strictly in SQLite, never writing KV glossary:v1");
});
