import type { Pool } from "pg";
import { migrationStatus, probe } from "./db.ts";

export async function readiness(pool: Pool | null) {
  if (!pool) return;
  await probe(pool, "SELECT 1");
  if (!(await migrationStatus(pool)).current)
    throw new Error("MIGRATIONS_NOT_CURRENT");
}
export async function operationalDiagnostics(pool: Pool, kind: string) {
  const jobs = (
    await probe(
      pool,
      `SELECT j.state,count(*)::int count,
    count(*) FILTER(WHERE j.state='RUNNING' AND j.lease_until<clock_timestamp())::int expired_leases,
    coalesce(max(extract(epoch FROM clock_timestamp()-j.created_at)) FILTER(WHERE j.state='PENDING'),0)::int oldest_pending_seconds
    FROM gfl_monitor_jobs j JOIN gfl_monitors m ON m.id=j.monitor_id WHERE m.data_kind=$1 GROUP BY j.state`,
      [kind],
    )
  ).rows;
  const workers = (
    await probe(
      pool,
      "SELECT count(*) FILTER(WHERE state='RUNNING' AND last_seen_at>clock_timestamp()-interval '90 seconds')::int recent, max(last_seen_at) last_seen FROM gfl_worker_heartbeats",
    )
  ).rows[0];
  const failed = jobs.some((j) => j.state === "FAILED" && j.count > 0),
    expired = jobs.some((j) => j.expired_leases > 0);
  return {
    database: "reachable",
    schema: "current",
    workers: {
      recentHeartbeats: workers.recent,
      lastSeen: workers.last_seen,
      staleAfterSeconds: 90,
    },
    jobs,
    actions: [
      ...(workers.recent === 0
        ? ["Khởi động/kiểm tra worker MOCK và log có cấu trúc của worker."]
        : []),
      ...(expired
        ? [
            "Worker kế tiếp sẽ nhận lại lease hết hạn; không chỉnh sửa lease token.",
          ]
        : []),
      ...(failed
        ? [
            "Đối chiếu mã job lỗi trong SQL/log vận hành, sửa mốc theo dõi hoặc lỗi database, rồi yêu cầu kiểm tra mới.",
          ]
        : []),
    ],
  };
}
