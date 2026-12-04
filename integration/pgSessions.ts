import type { Pool, PoolClient, QueryResult } from "pg";

/**
 * Independent PostgreSQL sessions for deterministic race tests. Every session ends exactly once (commit or
 * rollback, then release); a failed assertion ends the remaining ones in `closeAll`, which also unblocks any
 * statement still waiting on their locks. A released client is never used again.
 */
export interface Session {
  readonly client: PoolClient;
  readonly pid: number;
  query: (sql: string, params?: unknown[]) => Promise<QueryResult<any>>;
  commit: () => Promise<void>;
  rollback: () => Promise<void>;
}

export class Sessions {
  private readonly live = new Set<Session>();
  constructor(private readonly pool: Pool) {}

  async begin(): Promise<Session> {
    const client = await this.pool.connect();
    let ended = false;
    const end = async (sql: "COMMIT" | "ROLLBACK") => {
      if (ended) return;
      ended = true;
      this.live.delete(session);
      let failed = false;
      try {
        await client.query(sql);
      } catch (e) {
        failed = true;
        throw e;
      } finally {
        client.release(failed); // a connection in an unknown state is destroyed, never reused
      }
    };
    const session: Session = {
      client,
      pid: (client as any).processID as number,
      query: (sql, params) => {
        if (ended) throw new Error("session already ended");
        return client.query(sql, params);
      },
      commit: () => end("COMMIT"),
      rollback: () => end("ROLLBACK"),
    };
    this.live.add(session);
    try {
      await client.query("BEGIN");
    } catch (e) {
      await end("ROLLBACK").catch(() => {});
      throw e;
    }
    return session;
  }

  /** Ends whatever is still open (rollback), unblocking any waiter. Safe to call repeatedly. */
  async closeAll() {
    for (const s of [...this.live]) await s.rollback().catch(() => {});
  }
}

/** Resolves only when a backend waits on a lock held by an expected `blockers` PID, not unrelated sessions. */
export async function lockWaiter(pool: Pool, blockers: number[], ms = 5000) {
  if (blockers.length === 0) throw new Error("lockWaiter requires an expected blocking PID");
  const until = Date.now() + ms;
  for (;;) {
    const waiting = (
      await pool.query(
        `SELECT count(*)::int n FROM pg_stat_activity a
         WHERE a.datname=current_database() AND a.wait_event_type='Lock'
           AND a.pid<>ALL($1::int[])
           AND EXISTS (SELECT 1 FROM unnest(pg_blocking_pids(a.pid)) AS b(pid)
                       WHERE b.pid=ANY($1::int[]))`,
        [blockers],
      )
    ).rows[0].n;
    if (waiting > 0) return;
    if (Date.now() > until) throw new Error("no statement is waiting on a lock");
    await new Promise((r) => setTimeout(r, 15));
  }
}
