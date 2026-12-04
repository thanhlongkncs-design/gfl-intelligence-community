import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { createServer } from "node:http";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import bcrypt from "bcryptjs";
import { openDatabase, migrate, migrationStatus } from "../backend/db.ts";
import { seedTestData } from "../backend/dbCommand.ts";

async function until(check: () => Promise<boolean> | boolean, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error("Condition not reached within recovery deadline");
}
const safe = (name: string) => {
  assert.match(name, /^[a-z][a-z0-9_]*_test$/);
  return '"' + name + '"';
};

test("B5 production runtime, diagnostics, backup/restore and recovery rehearsal", async (t) => {
  const url = process.env.TEST_DATABASE_URL!;
  const parsed = new URL(url);
  assert.ok(parsed.pathname.endsWith("_test"));
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname));
  Object.assign(process.env, {
    DATABASE_URL: url,
    GFL_APP_MODE: "operational",
    GFL_DATA_MODE: "TEST",
    NODE_ENV: "test",
    APP_ORIGIN: "https://pilot.gfl.test",
    TRUST_PROXY: "1",
    SESSION_SECRET: randomBytes(40).toString("hex"),
    HAPAG_LLOYD_INTEGRATION_MODE: "MOCK",
    HAPAG_LLOYD_SCHEDULES_MODE: "MOCK",
    HAPAG_LLOYD_PRICES_MODE: "MOCK",
    HAPAG_LLOYD_ENABLE_LIVE_QUOTATIONS: "false",
    GEMINI_API_KEY: "",
    OPENAI_API_KEY: "",
    ANTHROPIC_API_KEY: "",
  });
  const pool = openDatabase(url);
  await pool.query("DROP SCHEMA public CASCADE;CREATE SCHEMA public");
  await migrate(pool);
  await seedTestData(pool);
  const uid = randomUUID();
  await pool.query(
    "INSERT INTO gfl_users(id,email,password_hash) VALUES($1,$2,$3)",
    [
      uid,
      "pilot@gfl.test",
      await bcrypt.hash("B5-synthetic-password-only", 12),
    ],
  );
  const adminUrl = new URL(url);
  adminUrl.pathname = "/postgres";
  const admin = openDatabase(adminUrl.toString());
  const suffix = randomUUID().replaceAll("-", "").slice(0, 12),
    restoreName = `gfl_b5_restore_${suffix}_test`,
    migrationName = `gfl_b5_migrate_${suffix}_test`;
  const target = (name: string) => {
    const u = new URL(url);
    u.pathname = "/" + name;
    return u.toString();
  };
  await admin.query("CREATE DATABASE " + safe(restoreName));
  await admin.query("CREATE DATABASE " + safe(migrationName));
  const restored = openDatabase(target(restoreName)),
    migrationPool = openDatabase(target(migrationName));
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "gfl-b5-"));
  const children: ChildProcess[] = [];
  const logs: string[] = [];
  const child = (
    file: string,
    args: string[] = [],
    env: NodeJS.ProcessEnv = {},
  ) => {
    const proc = spawn(process.execPath, ["--import", "tsx", file, ...args], {
      // The job-lease tests drive one explicit job; the background scheduler has its own tests.
      env: { ...process.env, GFL_MONITOR_SCHEDULER: "off", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(proc);
    let output = "";
    proc.stdout!.on("data", (d) => {
      output += String(d);
      logs.push(String(d));
    });
    proc.stderr!.on("data", (d) => {
      output += String(d);
      logs.push(String(d));
    });
    return {
      proc,
      output: () => output,
      closed: new Promise<number | null>((resolve) =>
        proc.once("exit", resolve),
      ),
    };
  };
  process.env.NODE_ENV = "production";
  const { createApplication } = await import("../backend/server.ts");
  let app: any,
    server: any,
    base = "";
  const start = async () => {
    app = await createApplication();
    server = createServer(app.app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}`;
  };
  const stop = async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await app.close();
  };
  await start();
  const client = () => {
    let cookie = "",
      csrf = "";
    return async (route: string, method = "GET", body?: unknown) => {
      const r = await fetch(base + "/api/" + route, {
        method,
        headers: {
          Origin: process.env.APP_ORIGIN!,
          Cookie: cookie,
          "X-Forwarded-Proto": "https",
          "X-CSRF-Token": csrf,
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (r.headers.get("set-cookie"))
        cookie = r.headers.get("set-cookie")!.split(";")[0];
      const data = r.status === 204 ? null : await r.json();
      if (data?.csrfToken) csrf = data.csrfToken;
      return { status: r.status, data, headers: r.headers };
    };
  };
  const staff = client(),
    anon = client();
  await staff("auth/session");
  assert.equal(
    (
      await staff("auth/login", "POST", {
        email: "pilot@gfl.test",
        password: "B5-synthetic-password-only",
      })
    ).status,
    200,
  );
  t.after(async () => {
    for (const p of children)
      if (p.exitCode === null && !p.killed) p.kill("SIGKILL");
    await stop();
    await restored.end();
    await migrationPool.end();
    await pool.end();
    await admin.query("DROP DATABASE " + safe(restoreName));
    await admin.query("DROP DATABASE " + safe(migrationName));
    await admin.end();
    await fs.rm(directory, { recursive: true, force: true });
  });
  let shipment: any, monitor: any, issued: any;
  await t.test(
    "production build, public safe probes, authenticated diagnostics and request IDs",
    async () => {
      const home = await fetch(base + "/");
      assert.equal(home.status, 200);
      assert.match(await home.text(), /\/assets\//);
      const live = await anon("live");
      assert.equal(live.status, 200);
      assert.deepEqual(live.data, { status: "ok" });
      assert.match(live.headers.get("x-request-id")!, /^[a-f0-9-]{36}$/);
      assert.equal((await anon("ready")).status, 200);
      assert.equal((await anon("operations/diagnostics")).status, 401);
      const data = await staff("operations/diagnostics");
      assert.equal(data.status, 200);
      assert.equal(data.data.database, "reachable");
      assert.equal(data.data.workers.recentHeartbeats, 0);
      assert.ok(data.data.actions.length);
      assert.ok(!JSON.stringify(data.data).includes("pilot@gfl.test"));
      assert.ok(!JSON.stringify(data.data).includes(parsed.password));
      const independent = openDatabase(url);
      try {
        const at = Date.now();
        await independent.query(
          "INSERT INTO gfl_quota_calls(api,at_ms,purpose) VALUES('SCHEDULES',$1,'MANUAL'),('SCHEDULES',$1,'MONITORING')",
          [at],
        );
        for (let i = 0; i < 2; i++) {
          const usage = (await staff("operations/diagnostics")).data.providers
            .quota.schedules;
          assert.equal(usage.usedLast24h, 2);
          assert.deepEqual(usage.usedByPurpose, { manual: 1, monitoring: 1 });
        }
      } finally {
        await independent.end();
      }
      app.drain();
      assert.equal((await anon("ready")).status, 503);
      assert.equal((await anon("live")).status, 200);
      await stop();
      await start();
      assert.equal(
        (await staff("operations/diagnostics")).status,
        200,
        "shared signed session survives restart",
      );
      const locked = await pool.connect();
      await locked.query(
        "BEGIN;LOCK TABLE gfl_migrations IN ACCESS EXCLUSIVE MODE",
      );
      try {
        const before = Date.now();
        const unavailable = await anon("ready");
        assert.equal(unavailable.status, 503);
        assert.deepEqual(unavailable.data, { status: "not_ready" });
        assert.ok(Date.now() - before < 7000);
        assert.equal((await anon("live")).status, 200);
      } finally {
        await locked.query("ROLLBACK");
        locked.release();
      }
      assert.equal((await anon("ready")).status, 200);
    },
  );
  await t.test(
    "prepare related immutable quotations, shipping and alert history",
    async () => {
      const q = (
        await pool.query(
          "SELECT * FROM gfl_quotes WHERE fixture_origin='b2:quote:sample'",
        )
      ).rows[0];
      const draft = (await staff(`operations/quotes/${q.id}`)).data
        .revisions[0];
      const issue = await staff(`operations/quotes/${q.id}/issue`, "POST", {
        revisionId: draft.id,
        version: draft.version,
      });
      assert.equal(issue.status, 200);
      issued = issue.data;
      assert.equal(
        (
          await staff(`operations/quotes/${q.id}/revise`, "POST", {
            version: issued.version,
          })
        ).status,
        201,
      );
      const option = (await staff("operations/monitoring/options")).data.find(
        (o: any) =>
          o.baseline.carrierServiceCode === "FE3" &&
          o.baseline.vesselName === "EXAMPLE VOYAGER AK",
      );
      const { scheduleId, ...baseline } = option.baseline;
      const created = await staff("operations/shipments", "POST", {
        customerId: q.customer_id,
        reference: "B5 synthetic recovery shipment",
        bookingReference: "B5-TEST-BOOKING",
        quoteRevisionId: issued.id,
        polCode: "VNHPH",
        podCode: "DEHAM",
        baseline: { ...baseline, baselineEta: "2026-11-25 15:00" },
      });
      assert.equal(created.status, 201);
      shipment = created.data;
      monitor = (await staff("operations/monitoring")).data.find(
        (m: any) => m.shipment_id === shipment.id,
      );
      assert.ok(monitor);
      await pool.query(
        "INSERT INTO gfl_quota_buckets(api) VALUES('B5-RECOVERY-TEST')",
      );
      await pool.query(
        "INSERT INTO gfl_quota_calls(api,at_ms,purpose) VALUES('B5-RECOVERY-TEST',$1,'MANUAL'),('B5-RECOVERY-TEST',$1,'MONITORING')",
        [Date.now()],
      );
    },
  );
  await t.test(
    "killed worker, lease recovery, idempotency and graceful worker exit",
    async () => {
      await staff(`operations/monitoring/${monitor.id}/check`, "POST", {
        requestKey: randomUUID(),
      });
      const blocker = await pool.connect();
      await blocker.query("BEGIN");
      await blocker.query(
        "SELECT id FROM gfl_monitors WHERE id=$1 FOR UPDATE",
        [monitor.id],
      );
      const crashed = child("backend/monitorWorker.ts");
      try {
        await until(
          async () =>
            (
              await pool.query(
                "SELECT count(*) FROM gfl_monitor_jobs WHERE monitor_id=$1 AND state='RUNNING'",
                [monitor.id],
              )
            ).rows[0].count === "1",
        );
        crashed.proc.kill("SIGKILL");
        await crashed.closed;
      } finally {
        await blocker.query("ROLLBACK");
        blocker.release();
      }
      await pool.query(
        "UPDATE gfl_monitor_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE monitor_id=$1 AND state='RUNNING'",
        [monitor.id],
      );
      const recovered = child("backend/monitorWorker.ts", ["--once"]);
      assert.equal(await recovered.closed, 0, recovered.output());
      const job = (
        await pool.query("SELECT * FROM gfl_monitor_jobs WHERE monitor_id=$1", [
          monitor.id,
        ])
      ).rows[0];
      assert.equal(job.state, "SUCCEEDED");
      assert.equal(job.attempts, 2);
      const history = (
        await staff(`operations/monitoring/${monitor.id}/history`)
      ).data;
      assert.equal(history.observations.length, 1);
      assert.equal(history.alerts.length, 1);
      const alert = history.alerts[0];
      assert.equal(
        (
          await staff(`operations/alerts/${alert.id}`, "PUT", {
            version: alert.version,
            state: "REVIEWED",
            note: "Synthetic recovery review",
          })
        ).status,
        200,
      );
      const idle = child("backend/monitorWorker.ts");
      await until(() => idle.output().includes("worker.ready"));
      idle.proc.kill("SIGTERM");
      assert.equal(await idle.closed, 0, idle.output());
      const d = (await staff("operations/diagnostics")).data;
      assert.ok(d.jobs.some((j: any) => j.state === "SUCCEEDED"));
    },
  );
  // pg_dump/restore run either with local PostgreSQL 17 tools or inside the CI/local db container.
  const container = process.env.PG_TEST_CONTAINER;
  const pgEnv = (database: string) => ({
    ...process.env,
    PGHOST: container ? "127.0.0.1" : parsed.hostname,
    PGPORT: container ? "5432" : parsed.port || "5432",
    PGUSER: decodeURIComponent(parsed.username),
    PGPASSWORD: decodeURIComponent(parsed.password),
    PGPASSWORD_FILE: "",
    PGDATABASE: database,
    GFL_RESTORE_CONFIRM: database,
  });
  const script = await fs.readFile("ops/database-backup.sh", "utf8");
  const archive = container
    ? `/tmp/gfl-b5-${suffix}.dump`
    : path.join(directory, "backup.dump");
  const backup = (
    operation: string,
    database: string,
    location = archive,
    credentials: NodeJS.ProcessEnv = {},
  ) => {
    const args = container
      ? [
          "exec",
          "-i",
          "--user",
          "1000:1000",
          ...[
            "PGHOST",
            "PGPORT",
            "PGUSER",
            "PGPASSWORD",
            "PGPASSWORD_FILE",
            "PGDATABASE",
            "GFL_RESTORE_CONFIRM",
          ].flatMap((k) => ["-e", k]),
          container,
          "sh",
          "-s",
          "--",
          operation,
          location,
        ]
      : ["-s", "--", operation, location];
    const result = spawnSync(container ? "docker" : "sh", args, {
      input: script,
      env: { ...pgEnv(database), ...credentials },
      encoding: "utf8",
      timeout: 30000,
    });
    return { status: result.status, output: result.stdout + result.stderr };
  };
  const tables = [
    "gfl_migrations",
    "gfl_users",
    "gfl_customers",
    "gfl_contacts",
    "gfl_rfqs",
    "gfl_history",
    "gfl_searches",
    "gfl_quotes",
    "gfl_quote_revisions",
    "gfl_quote_events",
    "gfl_bookings",
    "gfl_shipments",
    "gfl_shipment_events",
    "gfl_monitors",
    "gfl_monitor_jobs",
    "gfl_observations",
    "gfl_alerts",
    "gfl_alert_actions",
    "gfl_quota_buckets",
    "gfl_quota_calls",
    "gfl_schedule_snapshots",
    "gfl_vessel_publications",
    "gfl_rate_offers",
    "gfl_carrier_quotations",
    "gfl_import_manifests",
  ];
  const snapshot = async (db: ReturnType<typeof openDatabase>) => {
    const result: Record<string, string> = {};
    for (const table of tables) {
      const rows = (
        await db.query(
          `SELECT row_to_json(t)::text row FROM ${table} t ORDER BY row_to_json(t)::text`,
        )
      ).rows;
      result[table] = createHash("sha256")
        .update(JSON.stringify(rows))
        .digest("hex");
    }
    return result;
  };
  await t.test(
    "backup/restore preserves the complete graph, invalidates sessions and rejects overwrites",
    async () => {
      const expected = await snapshot(pool);
      const saved = backup("backup", parsed.pathname.slice(1));
      assert.equal(saved.status, 0, saved.output);
      assert.notEqual(
        backup("backup", parsed.pathname.slice(1)).status,
        0,
        "archives never overwrite",
      );
      const result = backup("restore", restoreName);
      assert.equal(result.status, 0, result.output);
      assert.deepEqual(await snapshot(restored), expected);
      assert.equal(
        (await restored.query("SELECT count(*) FROM gfl_sessions")).rows[0]
          .count,
        "0",
      );
      assert.equal(
        (
          await restored.query(
            "SELECT count(*) FROM gfl_worker_heartbeats WHERE state='RUNNING'",
          )
        ).rows[0].count,
        "0",
      );
      assert.equal((await migrationStatus(restored)).current, true);
      await assert.rejects(
        restored.query(
          "UPDATE gfl_quote_revisions SET notes='tamper' WHERE id=$1",
          [issued.id],
        ),
        (e: any) => e.code === "23514",
      );
      await assert.rejects(
        restored.query("DELETE FROM gfl_shipment_events WHERE shipment_id=$1", [
          shipment.id,
        ]),
        (e: any) => e.code === "23514",
      );
      assert.notEqual(
        backup("restore", restoreName).status,
        0,
        "nonempty target cannot be overwritten",
      );
      // A new check after restore reuses the immutable observation instead of duplicating it.
      await restored.query(
        "INSERT INTO gfl_monitor_jobs(id,monitor_id,baseline_version,request_key) VALUES($1,$2,$3,$4)",
        [randomUUID(), monitor.id, monitor.version, randomUUID()],
      );
      const worker = child("backend/monitorWorker.ts", ["--once"], {
        DATABASE_URL: target(restoreName),
      });
      assert.equal(await worker.closed, 0, worker.output());
      assert.equal(
        (
          await restored.query(
            "SELECT count(*) FROM gfl_observations WHERE monitor_id=$1",
            [monitor.id],
          )
        ).rows[0].count,
        "1",
      );
      const original = process.env.DATABASE_URL;
      await stop();
      process.env.DATABASE_URL = target(restoreName);
      await start();
      assert.equal((await anon("ready")).status, 200);
      assert.equal(
        (await staff("operations/shipments")).status,
        401,
        "restored sessions must not revive",
      );
      await staff("auth/session");
      assert.equal(
        (
          await staff("auth/login", "POST", {
            email: "pilot@gfl.test",
            password: "B5-synthetic-password-only",
          })
        ).status,
        200,
      );
      assert.equal(
        (await staff(`operations/shipments/${shipment.id}`)).data
          .quote_revision_id,
        issued.id,
      );
      await stop();
      process.env.DATABASE_URL = original;
      await start();
      if (container)
        spawnSync("docker", ["exec", container, "rm", "-f", archive]);
    },
  );
  await t.test(
    "failed migration rolls back DDL/ledger, then retries without changing history",
    async () => {
      const result = backup(
        "backup",
        parsed.pathname.slice(1),
        container
          ? `/tmp/gfl-b5-migration-${suffix}.dump`
          : path.join(directory, "migration.dump"),
      );
      assert.equal(result.status, 0, result.output);
      const archive2 = container
        ? `/tmp/gfl-b5-migration-${suffix}.dump`
        : path.join(directory, "migration.dump");
      assert.equal(backup("restore", migrationName, archive2).status, 0);
      const original = await snapshot(migrationPool);
      const migrationDir = path.join(directory, "migrations");
      await fs.mkdir(migrationDir);
      for (const file of await fs.readdir("backend/migrations"))
        await fs.copyFile(
          path.join("backend/migrations", file),
          path.join(migrationDir, file),
        );
      const extra = path.join(migrationDir, "007_rehearsal.sql");
      await fs.writeFile(
        extra,
        "CREATE TABLE recovery_probe(id integer); SELECT 1/0;",
      );
      const source = pathToFileURL(migrationDir + "/");
      await assert.rejects(migrate(migrationPool, source));
      assert.equal(
        (
          await migrationPool.query(
            "SELECT to_regclass('recovery_probe') value",
          )
        ).rows[0].value,
        null,
      );
      assert.deepEqual(await snapshot(migrationPool), original);
      await fs.writeFile(extra, "CREATE TABLE recovery_probe(id integer);");
      await migrate(migrationPool, source);
      await migrate(migrationPool, source);
      assert.equal(
        (
          await migrationPool.query(
            "SELECT count(*) FROM gfl_migrations WHERE name='007_rehearsal.sql'",
          )
        ).rows[0].count,
        "1",
      );
      await fs.appendFile(
        path.join(migrationDir, "001_operational.sql"),
        "\n-- changed applied migration",
      );
      await assert.rejects(migrate(migrationPool, source), /Changed migration/);
      if (container)
        spawnSync("docker", ["exec", container, "rm", "-f", archive2]);
    },
  );
  await t.test(
    "non-owner runtime grants preserve history guards and deny schema mutation",
    async () => {
      const role = `gfl_b5_${suffix}`,
        password = "synthetic-runtime-role-only";
      await admin.query(
        `CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION`,
      );
      const backupRole = `gfl_b5_backup_${suffix}`;
      await admin.query(
        `CREATE ROLE ${backupRole} LOGIN PASSWORD 'synthetic-backup-role-only' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION`,
      );
      const grant = (await fs.readFile("ops/runtime-grants.sql", "utf8"))
        .replaceAll("gfl_runtime", role)
        .replaceAll("gfl_backup", backupRole);
      const userUrl = new URL(url);
      userUrl.username = role;
      userUrl.password = password;
      const runtime = openDatabase(userUrl.toString());
      try {
        await pool.query(grant);
        const readOnlyArchive = container
          ? `/tmp/gfl-b5-readonly-${suffix}.dump`
          : path.join(directory, "readonly.dump");
        const copied = backup(
          "backup",
          parsed.pathname.slice(1),
          readOnlyArchive,
          { PGUSER: backupRole, PGPASSWORD: "synthetic-backup-role-only" },
        );
        assert.equal(copied.status, 0, copied.output);
        const readOnlyUrl = new URL(url);
        readOnlyUrl.username = backupRole;
        readOnlyUrl.password = "synthetic-backup-role-only";
        const reader = openDatabase(readOnlyUrl.toString());
        try {
          await assert.rejects(
            reader.query("UPDATE gfl_customers SET version=version"),
            (e: any) => e.code === "42501",
          );
        } finally {
          await reader.end();
        }
        if (container)
          spawnSync("docker", ["exec", container, "rm", "-f", readOnlyArchive]);
        assert.ok(
          (await runtime.query("SELECT id FROM gfl_shipments")).rows.length,
        );
        await assert.rejects(
          runtime.query("ALTER TABLE gfl_shipment_events DISABLE TRIGGER ALL"),
          (e: any) => e.code === "42501",
        );
        await assert.rejects(
          runtime.query("CREATE TABLE should_not_exist(id int)"),
          (e: any) => e.code === "42501",
        );
        await assert.rejects(
          runtime.query(
            "UPDATE gfl_quote_revisions SET notes='changed' WHERE id=$1",
            [issued.id],
          ),
          (e: any) => e.code === "23514",
        );
        await assert.rejects(
          runtime.query("UPDATE gfl_history SET version=version"),
          (e: any) => e.code === "42501",
        );
        // The T&T write paths upsert the derived attention fact as the runtime role.
        const tracked = (await runtime.query("SELECT id,data_kind FROM gfl_shipments LIMIT 1")).rows[0];
        for (const exceptions of [["DELAYED:LEG_2"], []])
          await runtime.query(
            `INSERT INTO gfl_shipment_tracking_attention(shipment_id,data_kind,source_mode,exceptions,attention_at,evaluated_at)
             VALUES($1,$2,'MOCK',$3,NULL,clock_timestamp())
             ON CONFLICT(shipment_id,source_mode) DO UPDATE
               SET exceptions=excluded.exceptions,attention_at=excluded.attention_at,evaluated_at=excluded.evaluated_at`,
            [tracked.id, tracked.data_kind, exceptions],
          );
        await assert.rejects(
          runtime.query("DELETE FROM gfl_shipment_tracking_attention"),
          (e: any) => e.code === "42501",
        );
        await pool.query("DELETE FROM gfl_shipment_tracking_attention WHERE shipment_id=$1", [tracked.id]);
        const originalUrl = process.env.DATABASE_URL;
        await stop();
        process.env.DATABASE_URL = userUrl.toString();
        try {
          await start();
          await staff("auth/session");
          assert.equal(
            (
              await staff("auth/login", "POST", {
                email: "pilot@gfl.test",
                password: "B5-synthetic-password-only",
              })
            ).status,
            200,
          );
          assert.equal((await staff("operations/diagnostics")).status, 200);
          const quote = (await staff(`operations/quotes/${issued.quote_id}`))
            .data;
          const latest = quote.revisions[0];
          const edited = await staff(
            `operations/quotes/${issued.quote_id}/draft`,
            "PUT",
            {
              version: latest.version,
              markup: "0.40",
              notes: "Synthetic non-owner edit",
            },
          );
          assert.equal(edited.status, 200);
          assert.equal(
            (
              await staff(
                `operations/quotes/${issued.quote_id}/issue`,
                "POST",
                { version: edited.data.version, revisionId: edited.data.id },
              )
            ).status,
            200,
          );
          const created = await staff("operations/shipments", "POST", {
            customerId: shipment.customer_id,
            reference: "B5 non-owner standalone",
            polCode: "VNHPH",
            podCode: "DEHAM",
          });
          assert.equal(created.status, 201);
          const m = (await staff("operations/monitoring")).data.find(
            (x: any) => x.shipment_id === created.data.id,
          );
          assert.equal(
            (
              await staff(`operations/monitoring/${m.id}/check`, "POST", {
                requestKey: randomUUID(),
              })
            ).status,
            202,
          );
          const worker = child("backend/monitorWorker.ts", ["--once"], {
            DATABASE_URL: userUrl.toString(),
          });
          assert.equal(await worker.closed, 0, worker.output());
        } finally {
          await stop();
          process.env.DATABASE_URL = originalUrl;
          await start();
        }
      } finally {
        await runtime.end();
        await pool.query(`DROP OWNED BY ${role}, ${backupRole}`);
        await admin.query(`DROP ROLE ${role}, ${backupRole}`);
      }
    },
  );
  await t.test(
    "actual production process serves assets and shuts down cleanly with redacted logs",
    async () => {
      const listener = createServer();
      await new Promise<void>((r) => listener.listen(0, "127.0.0.1", r));
      const port = (listener.address() as any).port;
      await new Promise<void>((r) => listener.close(() => r()));
      const processWeb = child("backend/server.ts", [], { PORT: String(port) });
      await until(() => processWeb.output().includes("runtime.ready"));
      const response = await fetch(`http://127.0.0.1:${port}/`);
      assert.equal(response.status, 200);
      const html = await response.text();
      assert.match(html, /\/assets\//);
      const asset = /src="([^"]*\/assets\/[^"]+\.js)"/.exec(html)![1];
      assert.equal(
        (await fetch(`http://127.0.0.1:${port}${asset}`)).status,
        200,
      );
      const marker = "NEVER_LOG_SYNTHETIC_SECRET";
      const rejected = await fetch(
        `http://127.0.0.1:${port}/api/auth/login?password=${marker}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + marker,
            "X-Request-Id": marker,
          },
          body: '{"password":"' + marker + '"',
        },
      );
      assert.equal(rejected.status, 400);
      assert.ok(!(await rejected.text()).includes(marker));
      const requestId = rejected.headers.get("x-request-id");
      assert.match(requestId!, /^[a-f0-9-]{36}$/);
      const invalid = child("backend/server.ts", [], {
        PORT: marker,
      });
      assert.equal(await invalid.closed, 1);
      assert.ok(!invalid.output().includes(marker));
      assert.match(invalid.output(), /CONFIG_INVALID/);
      processWeb.proc.kill("SIGTERM");
      assert.equal(await processWeb.closed, 0, processWeb.output());
      assert.match(processWeb.output(), /runtime.stopped/);
      assert.ok(!processWeb.output().includes(marker));
      assert.ok(processWeb.output().includes(requestId!));
      assert.ok(!logs.join("").includes(process.env.SESSION_SECRET!));
      assert.ok(!logs.join("").includes("pilot@gfl.test"));
      assert.ok(!logs.join("").includes(parsed.password));
      for (const line of processWeb.output().trim().split("\n")) {
        assert.ok(JSON.parse(line).requestId);
      }
    },
  );
});
