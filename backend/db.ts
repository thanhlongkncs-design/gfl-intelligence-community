import "dotenv/config";
import { logEvent, safeErrorCode } from "./runtime.ts";
import { Pool, type PoolClient } from "pg";
import fs from "node:fs/promises";
import { createHash } from "node:crypto";

export function openDatabase(
  connectionString = process.env.DATABASE_URL,
): Pool {
  if (!connectionString)
    throw new Error("DATABASE_URL is required for operational mode");
  const pool = new Pool({
    connectionString,
    max: 10,
    connectionTimeoutMillis: 5000,
  });
  pool.on("error", (error) =>
    logEvent("database.error", {
      component: "database",
      code: safeErrorCode(error),
    }),
  );
  return pool;
}
export async function transaction<T>(
  pool: Pool | PoolClient,
  fn: (db: PoolClient) => Promise<T>,
): Promise<T> {
  if (typeof (pool as PoolClient).release === "function")
    return fn(pool as PoolClient); // Join an explicit caller-owned transaction.
  const db = await (pool as Pool).connect();
  try {
    await db.query("BEGIN");
    const result = await fn(db);
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
}
async function migrationFiles(
  directory = new URL("./migrations/", import.meta.url),
) {
  return Promise.all(
    (await fs.readdir(directory))
      .filter((n) => n.endsWith(".sql"))
      .sort()
      .map(async (name) => {
        const sql = await fs.readFile(new URL(name, directory), "utf8");
        return {
          name,
          sql,
          checksum: createHash("sha256").update(sql).digest("hex"),
        };
      }),
  );
}
/** Probes cannot leave a timed-out query occupying a pooled connection. */
export async function probe(pool: Pool, text: string, values: unknown[] = []) {
  const db = await pool.connect();
  let broken = false;
  const query = (text: string, values: unknown[] = []) => {
    const config = { text, values, query_timeout: 2000 };
    return db.query(config);
  };
  try {
    await query("BEGIN READ ONLY; SET LOCAL statement_timeout='2000ms'");
    const result = await query(text, values);
    await query("COMMIT");
    return result;
  } catch (error) {
    broken = true;
    throw error;
  } finally {
    db.release(broken);
  }
}
export async function migrationStatus(pool: Pool) {
  const expected = await migrationFiles();
  const applied = (
    await probe(pool, "SELECT name,checksum FROM gfl_migrations")
  ).rows;
  return {
    current:
      applied.length === expected.length &&
      expected.every((e) =>
        applied.some((a) => a.name === e.name && a.checksum === e.checksum),
      ),
  };
}
/**
 * Migrations edited after a database already applied them (never reset such a database). The stored
 * checksum of an exact earlier release is replaced with the current file and the follow-up repair
 * migration corrects the data; any other difference is still a hard "Changed migration" error.
 */
export const SUPERSEDED_CHECKSUMS: Record<string, string[]> = {
  // First release of 013 (context-blind identity); repaired by 014_watch_context_repair.sql.
  "013_watch_subscriptions.sql": [
    "fcd8fcd73b65537ce64b051f3bdca701ee1ae5ab98c9fe4efa08ed51b1b5ffb4",
  ],
};
export async function migrate(
  pool: Pool,
  directory = new URL("./migrations/", import.meta.url),
) {
  await transaction(pool, async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(741031)");
    await db.query(
      "CREATE TABLE IF NOT EXISTS gfl_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    for (const { name, sql, checksum } of await migrationFiles(directory)) {
      const existing = await db.query<{ checksum: string }>(
        "SELECT checksum FROM gfl_migrations WHERE name=$1",
        [name],
      );
      if (existing.rowCount) {
        if (existing.rows[0].checksum !== checksum) {
          if (!SUPERSEDED_CHECKSUMS[name]?.includes(existing.rows[0].checksum))
            throw new Error(`Changed migration: ${name}`);
          await db.query("UPDATE gfl_migrations SET checksum=$2 WHERE name=$1", [name, checksum]);
        }
        continue;
      }
      await db.query(sql);
      await db.query(
        "INSERT INTO gfl_migrations(name, checksum) VALUES($1,$2)",
        [name, checksum],
      );
    }
  });
}
