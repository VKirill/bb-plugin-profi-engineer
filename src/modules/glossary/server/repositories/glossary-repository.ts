import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { GLOSSARY_CHANGED_EVENT } from "../../../../events.ts";
import type { StoredGlossaryItem } from "../../../../types.ts";

export const GLOSSARY_KV_KEY = "glossary:v1";
const LEGACY_KV_MAX_ITEMS = 500;

/**
 * Append-only SQLite migrations for the personal glossary table.
 * Never edit or reorder shipped statements (BB checks statement hashes in `_bb_migrations`).
 */
export const GLOSSARY_DB_MIGRATIONS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS glossary_terms (
    id TEXT PRIMARY KEY,
    term TEXT NOT NULL,
    en TEXT,
    meaning TEXT NOT NULL,
    action TEXT,
    domain TEXT NOT NULL,
    role TEXT NOT NULL,
    mastered INTEGER NOT NULL DEFAULT 0,
    used_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_glossary_terms_updated_at ON glossary_terms (updated_at DESC)`,
];

interface SqliteStatementLike {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): { changes?: number | bigint };
}

interface SqliteDatabaseLike {
  exec(sql: string): unknown;
  prepare(sql: string): SqliteStatementLike;
  transaction?: <T extends (...args: unknown[]) => unknown>(fn: T) => T;
}

interface GlossaryRow {
  id: string;
  term: string;
  en: string | null;
  meaning: string;
  action: string | null;
  domain: string;
  role: string;
  mastered: number;
  used_count: number;
  created_at: number;
  updated_at: number;
}

export interface UpdateGlossaryTermInput {
  id: string;
  term?: string;
  en?: string;
  meaning?: string;
  action?: string;
  domain?: string;
}

export interface GlossaryRepository {
  list(): Promise<StoredGlossaryItem[]>;
  getCached(): StoredGlossaryItem[] | null;
  insertMany(items: readonly StoredGlossaryItem[]): Promise<{ count: number }>;
  toggleMastered(id: string, mastered: boolean): Promise<boolean>;
  remove(id: string): Promise<boolean>;
  update(input: UpdateGlossaryTermInput): Promise<boolean>;
  recordUse(terms: readonly string[]): Promise<boolean>;
}

function stripUndefined<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isValidStoredItem(item: unknown): item is StoredGlossaryItem {
  if (!item || typeof item !== "object") return false;
  const rec = item as Record<string, unknown>;
  return (
    typeof rec.id === "string" &&
    rec.id.trim().length > 0 &&
    typeof rec.term === "string" &&
    rec.term.trim().length > 0
  );
}

function rowToItem(row: GlossaryRow): StoredGlossaryItem {
  return {
    id: row.id,
    term: row.term,
    ...(row.en ? { en: row.en } : {}),
    meaning: row.meaning,
    ...(row.action ? { action: row.action } : {}),
    domain: row.domain,
    role: row.role,
    ...(row.mastered ? { mastered: true } : {}),
    usedCount: Number.isFinite(row.used_count) ? row.used_count : 0,
    createdAt: Number.isFinite(row.created_at) ? row.created_at : 0,
    updatedAt: Number.isFinite(row.updated_at) ? row.updated_at : 0,
  };
}

function runInTransaction(db: SqliteDatabaseLike, fn: () => void): void {
  if (typeof db.transaction === "function") {
    const wrapped = db.transaction(fn);
    wrapped();
    return;
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    fn();
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore rollback errors
    }
    throw err;
  }
}

function hasSqliteStorage(bb: BbPluginApi): boolean {
  return (
    typeof bb.storage?.database === "function" &&
    typeof bb.storage?.migrate === "function"
  );
}

export function createGlossaryRepository(bb: BbPluginApi): GlossaryRepository {
  let cachedItems: StoredGlossaryItem[] | null = null;
  let sqliteReadyPromise: Promise<SqliteDatabaseLike> | null = null;

  const publishChanged = (count: number) => {
    bb.rpc.experimental_invalidate(["glossary"]);
    bb.realtime.publish(GLOSSARY_CHANGED_EVENT, { count });
  };

  // ==================== SQLITE BACKEND (PRIMARY) ====================

  const readAllFromDb = (db: SqliteDatabaseLike): StoredGlossaryItem[] => {
    const rows = db
      .prepare(
        `SELECT id, term, en, meaning, action, domain, role, mastered, used_count, created_at, updated_at
         FROM glossary_terms
         ORDER BY updated_at DESC, rowid DESC`,
      )
      .all() as GlossaryRow[];
    const items = rows.map(rowToItem);
    cachedItems = items;
    return items;
  };

  const ensureSqliteReady = async (): Promise<SqliteDatabaseLike> => {
    if (!sqliteReadyPromise) {
      sqliteReadyPromise = (async () => {
        const db = bb.storage.database() as unknown as SqliteDatabaseLike;
        bb.storage.migrate(
          db as unknown as Parameters<BbPluginApi["storage"]["migrate"]>[0],
          [...GLOSSARY_DB_MIGRATIONS],
        );

        // One-time idempotent migration from legacy KV `glossary:v1` without dropping any terms.
        const legacyRaw = await bb.storage.kv.get<unknown>(GLOSSARY_KV_KEY);
        if (Array.isArray(legacyRaw)) {
          const valid = legacyRaw.filter(isValidStoredItem);
          if (valid.length > 0) {
            const now = Date.now();
            const insertStmt = db.prepare(
              `INSERT OR IGNORE INTO glossary_terms
               (id, term, en, meaning, action, domain, role, mastered, used_count, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            );
            runInTransaction(db, () => {
              for (const item of valid) {
                insertStmt.run(
                  item.id,
                  item.term,
                  typeof item.en === "string" && item.en.trim() ? item.en.trim() : null,
                  typeof item.meaning === "string" ? item.meaning : "",
                  typeof item.action === "string" && item.action.trim() ? item.action.trim() : null,
                  typeof item.domain === "string" && item.domain.trim() ? item.domain.trim() : "Общее",
                  typeof item.role === "string" && item.role.trim() ? item.role.trim() : "Общее",
                  item.mastered ? 1 : 0,
                  typeof item.usedCount === "number" && Number.isFinite(item.usedCount)
                    ? item.usedCount
                    : 0,
                  typeof item.createdAt === "number" && Number.isFinite(item.createdAt)
                    ? item.createdAt
                    : now,
                  typeof item.updatedAt === "number" && Number.isFinite(item.updatedAt)
                    ? item.updatedAt
                    : now,
                );
              }
            });
            bb.log.info(
              `[glossary] Migrated ${valid.length} term(s) from KV ${GLOSSARY_KV_KEY} to SQLite database.`,
            );
          }

          // Delete legacy KV entry ONLY after SQLite transaction commits.
          try {
            await bb.storage.kv.delete(GLOSSARY_KV_KEY);
          } catch (err) {
            bb.log.warn(
              `[glossary] Failed to delete legacy KV ${GLOSSARY_KV_KEY} after SQLite migration: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }

        readAllFromDb(db);
        return db;
      })().catch((err) => {
        sqliteReadyPromise = null;
        throw err;
      });
    }
    return sqliteReadyPromise;
  };

  // ==================== KV FALLBACK (LEGACY TEST MOCKS WITHOUT SQLITE) ====================

  const readAllFromKv = async (): Promise<StoredGlossaryItem[]> => {
    if (cachedItems) return cachedItems;
    const raw = await bb.storage.kv.get<unknown>(GLOSSARY_KV_KEY);
    cachedItems = Array.isArray(raw) ? raw.filter(isValidStoredItem).map(stripUndefined) : [];
    return cachedItems;
  };

  // ==================== PUBLIC API ====================

  const list = async (): Promise<StoredGlossaryItem[]> => {
    if (hasSqliteStorage(bb)) {
      const db = await ensureSqliteReady();
      return cachedItems ?? readAllFromDb(db);
    }
    return readAllFromKv();
  };

  const getCached = (): StoredGlossaryItem[] | null => cachedItems;

  const insertMany = async (items: readonly StoredGlossaryItem[]): Promise<{ count: number }> => {
    if (items.length === 0) {
      const existing = await list();
      return { count: existing.length };
    }

    if (hasSqliteStorage(bb)) {
      const db = await ensureSqliteReady();
      const stmt = db.prepare(
        `INSERT OR REPLACE INTO glossary_terms
         (id, term, en, meaning, action, domain, role, mastered, used_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      runInTransaction(db, () => {
        for (const item of items) {
          stmt.run(
            item.id,
            item.term,
            item.en?.trim() || null,
            item.meaning,
            item.action?.trim() || null,
            item.domain,
            item.role,
            item.mastered ? 1 : 0,
            item.usedCount ?? 0,
            item.createdAt,
            item.updatedAt,
          );
        }
      });
      const updated = readAllFromDb(db);
      publishChanged(updated.length);
      return { count: updated.length };
    }

    const existing = [...(await readAllFromKv())];
    for (const item of items) {
      existing.unshift(stripUndefined(item));
    }
    const trimmed = existing
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, LEGACY_KV_MAX_ITEMS);
    cachedItems = trimmed;
    await bb.storage.kv.set(GLOSSARY_KV_KEY, trimmed);
    publishChanged(trimmed.length);
    return { count: trimmed.length };
  };

  const toggleMastered = async (id: string, mastered: boolean): Promise<boolean> => {
    const now = Date.now();
    if (hasSqliteStorage(bb)) {
      const db = await ensureSqliteReady();
      const res = db
        .prepare(`UPDATE glossary_terms SET mastered = ?, updated_at = ? WHERE id = ?`)
        .run(mastered ? 1 : 0, now, id);
      if (!res || Number(res.changes ?? 0) === 0) return false;
      const updated = readAllFromDb(db);
      publishChanged(updated.length);
      return true;
    }

    const existing = [...(await readAllFromKv())];
    const idx = existing.findIndex((item) => item.id === id);
    if (idx < 0) return false;
    existing[idx] = stripUndefined({
      ...existing[idx],
      mastered,
      updatedAt: now,
    });
    cachedItems = existing;
    await bb.storage.kv.set(GLOSSARY_KV_KEY, existing);
    publishChanged(existing.length);
    return true;
  };

  const remove = async (id: string): Promise<boolean> => {
    if (hasSqliteStorage(bb)) {
      const db = await ensureSqliteReady();
      db.prepare(`DELETE FROM glossary_terms WHERE id = ?`).run(id);
      const updated = readAllFromDb(db);
      publishChanged(updated.length);
      return true;
    }

    const prev = await readAllFromKv();
    const next = prev.filter((item) => item.id !== id);
    cachedItems = next;
    await bb.storage.kv.set(GLOSSARY_KV_KEY, next);
    publishChanged(next.length);
    return true;
  };

  const update = async (input: UpdateGlossaryTermInput): Promise<boolean> => {
    const now = Date.now();
    if (hasSqliteStorage(bb)) {
      const db = await ensureSqliteReady();
      const row = db
        .prepare(
          `SELECT id, term, en, meaning, action, domain, role, mastered, used_count, created_at, updated_at
           FROM glossary_terms WHERE id = ?`,
        )
        .get(input.id) as GlossaryRow | undefined;
      if (!row) return false;

      const nextTerm = input.term !== undefined ? input.term.trim() : row.term;
      const nextEn = input.en !== undefined ? input.en.trim() || null : row.en;
      const nextMeaning = input.meaning !== undefined ? input.meaning.trim() : row.meaning;
      const nextAction = input.action !== undefined ? input.action.trim() || null : row.action;
      const nextDomain = input.domain !== undefined ? input.domain.trim() : row.domain;

      db.prepare(
        `UPDATE glossary_terms
         SET term = ?, en = ?, meaning = ?, action = ?, domain = ?, updated_at = ?
         WHERE id = ?`,
      ).run(nextTerm, nextEn, nextMeaning, nextAction, nextDomain, now, input.id);

      const updated = readAllFromDb(db);
      publishChanged(updated.length);
      return true;
    }

    const existing = [...(await readAllFromKv())];
    const idx = existing.findIndex((item) => item.id === input.id);
    if (idx < 0) return false;
    const prev = existing[idx];
    existing[idx] = stripUndefined({
      ...prev,
      ...(input.term !== undefined ? { term: input.term.trim() } : {}),
      ...(input.en !== undefined ? { en: input.en.trim() || undefined } : {}),
      ...(input.meaning !== undefined ? { meaning: input.meaning.trim() } : {}),
      ...(input.action !== undefined ? { action: input.action.trim() || undefined } : {}),
      ...(input.domain !== undefined ? { domain: input.domain.trim() } : {}),
      updatedAt: now,
    });
    cachedItems = existing;
    await bb.storage.kv.set(GLOSSARY_KV_KEY, existing);
    publishChanged(existing.length);
    return true;
  };

  const recordUse = async (terms: readonly string[]): Promise<boolean> => {
    if (terms.length === 0) return true;
    const normSet = new Set(terms.map((t) => t.trim().toLowerCase()).filter(Boolean));
    if (normSet.size === 0) return true;
    const now = Date.now();

    if (hasSqliteStorage(bb)) {
      const db = await ensureSqliteReady();
      const current = cachedItems ?? readAllFromDb(db);
      const matchedIds: string[] = [];
      for (const it of current) {
        if (normSet.has(it.term.toLowerCase()) || (it.en && normSet.has(it.en.toLowerCase()))) {
          matchedIds.push(it.id);
        }
      }
      if (matchedIds.length > 0) {
        const stmt = db.prepare(
          `UPDATE glossary_terms SET used_count = used_count + 1, updated_at = ? WHERE id = ?`,
        );
        runInTransaction(db, () => {
          for (const id of matchedIds) {
            stmt.run(now, id);
          }
        });
        const updated = readAllFromDb(db);
        publishChanged(updated.length);
      }
      return true;
    }

    const prev = [...(await readAllFromKv())];
    let changed = false;
    for (let i = 0; i < prev.length; i += 1) {
      const it = prev[i];
      if (normSet.has(it.term.toLowerCase()) || (it.en && normSet.has(it.en.toLowerCase()))) {
        prev[i] = { ...it, usedCount: (it.usedCount ?? 0) + 1, updatedAt: now };
        changed = true;
      }
    }
    if (changed) {
      cachedItems = prev;
      await bb.storage.kv.set(GLOSSARY_KV_KEY, prev);
      publishChanged(prev.length);
    }
    return true;
  };

  return {
    list,
    getCached,
    insertMany,
    toggleMastered,
    remove,
    update,
    recordUse,
  };
}
