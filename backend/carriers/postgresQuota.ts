import type { Pool } from "pg";
import { transaction } from "../db.ts";
import {
  LiveRequestGuard,
  type LiveUsageStore,
  type LiveGuardSettings,
  type LiveCallPurpose,
  type LiveGuardOutcome,
} from "./liveRequestGuard.ts";
import type { LiveFetchPolicy } from "../../shared/carrierCore.ts";
export class PostgresQuotaStore implements LiveUsageStore {
  private rows: { api: string; at_ms: string; purpose: string }[] = [];
  constructor(private pool: Pool) {}
  load(api: string) {
    const monitoring = api.endsWith(":MONITORING"),
      key = api.replace(/:MONITORING$/, "");
    return this.rows
      .filter(
        (r) => r.api === key && (!monitoring || r.purpose === "MONITORING"),
      )
      .map((r) => Number(r.at_ms));
  }
  save(_api: string, _times: number[]) {
    /* Atomic reservations own persistent counters; guard pruning never rewrites them. */
  }
  async refresh() {
    this.rows = (
      await this.pool.query(
        "SELECT api,at_ms,purpose FROM gfl_quota_calls WHERE at_ms>extract(epoch FROM clock_timestamp())*1000-86400000 ORDER BY at_ms,id",
      )
    ).rows;
  }
  async reserve(
    api: string,
    settings: LiveGuardSettings | null,
    purpose: LiveCallPurpose,
    policy: LiveFetchPolicy,
  ): Promise<Extract<LiveGuardOutcome<never>, { ok: false }> | undefined> {
    if (!settings)
      throw new Error("Shared provider quota requires configured limits");
    const outcome = await transaction(this.pool, async (db) => {
      await db.query(
        "INSERT INTO gfl_quota_buckets(api) VALUES($1) ON CONFLICT DO NOTHING",
        [api],
      );
      await db.query(
        "SELECT api FROM gfl_quota_buckets WHERE api=$1 FOR UPDATE",
        [api],
      );
      const now = Number(
        (
          await db.query(
            "SELECT floor(extract(epoch FROM clock_timestamp())*1000) at",
          )
        ).rows[0].at,
      );
      const rows = (
        await db.query(
          "SELECT at_ms,purpose FROM gfl_quota_calls WHERE api=$1 AND at_ms>$2 ORDER BY at_ms,id",
          [api, now - 86400000],
        )
      ).rows;
      // Reuse the existing rolling-window/allocation rules instead of maintaining a second policy implementation.
      const guard = new LiveRequestGuard(api, () => now);
      guard.configure(settings);
      guard.useStore({
        load: (key) =>
          rows
            .filter(
              (r) => !key.endsWith(":MONITORING") || r.purpose === "MONITORING",
            )
            .map((r) => Number(r.at_ms)),
        save: () => {},
      });
      const result = await guard.run("reservation", async () => true, {
        purpose,
        policy,
      });
      if (!result.ok) return result;
      await db.query(
        "INSERT INTO gfl_quota_calls(api,at_ms,purpose) VALUES($1,$2,$3)",
        [api, now, purpose],
      );
      return undefined;
    });
    await this.refresh();
    return outcome;
  }
  async importLegacy(store: LiveUsageStore) {
    for (const api of ["SCHEDULES", "PRICES"]) {
      await transaction(this.pool, async (db) => {
        await db.query(
          "INSERT INTO gfl_quota_buckets(api) VALUES($1) ON CONFLICT DO NOTHING",
          [api],
        );
        await db.query(
          "SELECT api FROM gfl_quota_buckets WHERE api=$1 FOR UPDATE",
          [api],
        );
        const monitoring = new Map<number, number>();
        for (const at of store.load(api + ":MONITORING")) monitoring.set(at,(monitoring.get(at)||0)+1);
        const occurrences = new Map<number, number>();
        for (const at of store.load(api)) {
          if (!Number.isFinite(at)) continue;
          const occurrence = occurrences.get(at) || 0;
          occurrences.set(at, occurrence + 1);
          const remaining = monitoring.get(at) || 0;
          const purpose = remaining > 0 ? "MONITORING" : "MANUAL";
          if (remaining > 0) monitoring.set(at,remaining-1);
          await db.query(
            "INSERT INTO gfl_quota_calls(api,at_ms,purpose,import_key) VALUES($1,$2,$3,$4) ON CONFLICT(import_key) DO NOTHING",
            [api, at, purpose, `legacy:${api}:${at}:${occurrence}`],
          );
        }
      });
    }
    await this.refresh();
  }
}
