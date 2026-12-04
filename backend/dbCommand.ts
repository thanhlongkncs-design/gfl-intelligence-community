import "dotenv/config";
import { loadSecretFiles, logEvent, safeErrorCode } from "./runtime.ts";
import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { openDatabase, migrate, transaction } from "./db.ts";
import type { Pool } from "pg";

export async function seedTestData(pool: Pool) {
  const { importDemo } = await import("./importDemo.ts");
  return importDemo(pool);
}

export async function resetTestData(pool: Pool) {
  if (
    process.env.GFL_DATA_MODE !== "TEST" ||
    process.env.NODE_ENV === "production" ||
    process.env.GFL_ALLOW_TEST_RESET !== "true"
  )
    throw new Error(
      "Reset requires TEST mode, non-production and GFL_ALLOW_TEST_RESET=true",
    );
  await transaction(pool, async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(741032)");
    await db.query("SET LOCAL gfl.test_reset='true'");
    await db.query("DELETE FROM gfl_record_visibility WHERE data_kind='TEST'");
    await db.query(
      "DELETE FROM gfl_notifications WHERE monitor_id IN (SELECT id FROM gfl_monitors WHERE data_kind='TEST')",
    );
    await db.query(
      "DELETE FROM gfl_alert_actions WHERE alert_id IN (SELECT a.id FROM gfl_alerts a JOIN gfl_monitors m ON m.id=a.monitor_id WHERE m.data_kind='TEST')",
    );
    await db.query(
      "DELETE FROM gfl_alerts WHERE monitor_id IN (SELECT id FROM gfl_monitors WHERE data_kind='TEST')",
    );
    await db.query(
      "DELETE FROM gfl_observations WHERE monitor_id IN (SELECT id FROM gfl_monitors WHERE data_kind='TEST')",
    );
    await db.query(
      "DELETE FROM gfl_monitor_jobs WHERE monitor_id IN (SELECT id FROM gfl_monitors WHERE data_kind='TEST')",
    );
    await db.query(
      "DELETE FROM gfl_watch_subscriptions WHERE monitor_id IN (SELECT id FROM gfl_monitors WHERE data_kind='TEST')",
    );
    await db.query("DELETE FROM gfl_monitors WHERE data_kind='TEST'");
    await db.query(
      "DELETE FROM gfl_shipment_events WHERE shipment_id IN (SELECT id FROM gfl_shipments WHERE data_kind='TEST')",
    );
    await db.query("DELETE FROM gfl_shipments WHERE data_kind='TEST'");
    await db.query("DELETE FROM gfl_bookings WHERE data_kind='TEST'");
    await db.query(
      "DELETE FROM gfl_quote_events WHERE revision_id IN (SELECT r.id FROM gfl_quote_revisions r JOIN gfl_quotes q ON q.id=r.quote_id WHERE q.data_kind='TEST')",
    );
    await db.query(
      "DELETE FROM gfl_quote_revisions WHERE quote_id IN (SELECT id FROM gfl_quotes WHERE data_kind='TEST')",
    );
    await db.query("DELETE FROM gfl_quotes WHERE data_kind='TEST'");
    await db.query("DELETE FROM gfl_searches WHERE data_kind='TEST'");
    await db.query(
      `DELETE FROM gfl_history WHERE entity_id IN (SELECT id FROM gfl_rfqs WHERE data_kind='TEST' UNION SELECT id FROM gfl_contacts WHERE data_kind='TEST' UNION SELECT id FROM gfl_customers WHERE data_kind='TEST')`,
    );
    await db.query("DELETE FROM gfl_rfqs WHERE data_kind='TEST'");
    await db.query("DELETE FROM gfl_contacts WHERE data_kind='TEST'");
    await db.query("DELETE FROM gfl_customers WHERE data_kind='TEST'");
    for (const table of [
      "schedule_snapshots",
      "vessel_publications",
      "rate_offers",
      "carrier_quotations",
    ])
      await db.query(`DELETE FROM gfl_${table} WHERE data_kind='TEST'`);
    await db.query("DELETE FROM gfl_import_manifests");
  });
}

async function main() {
  loadSecretFiles();
  const pool = openDatabase();
  try {
    const [command, email] = process.argv.slice(2);
    if (command === "migrate") {
      await migrate(pool);
      // Stored T&T evidence that predates the attention fact gets one evaluation.
      const { backfillTrackingAttention } = await import("./tracking.ts");
      const evaluated = await backfillTrackingAttention(pool);
      console.log(
        `Migrations applied.${evaluated ? ` Tracking attention evaluated for ${evaluated} shipment(s).` : ""}`,
      );
    } else if (command === "import-simulation") {
      const { readSimulation, importSimulation } = await import(
        "./importSimulation.ts"
      );
      const args = process.argv.slice(3),
        index = args.indexOf("--input"),
        apply = args.indexOf("--apply-checksum");
      if (index >= 0 && !args[index + 1])
        throw new Error("--input needs a path");
      if (apply >= 0 && (!args[apply + 1] || args.includes("--dry-run")))
        throw new Error("Use dry run OR --apply-checksum SHA256");
      const manifest = await readSimulation(
        index >= 0
          ? new URL(args[index + 1], `file://${process.cwd()}/`)
          : undefined,
      );
      console.log(
        JSON.stringify(
          await importSimulation(pool, manifest, {
            applyChecksum: apply >= 0 ? args[apply + 1] : undefined,
          }),
        ),
      );
    } else if (command === "import-browser") {
      const { importDemo, readLegacyBrowserExport } = await import(
        "./importDemo.ts"
      );
      const args = process.argv.slice(3),
        index = args.indexOf("--input");
      if (index < 0 || !args[index + 1])
        throw new Error("Browser export input is required");
      const manifest = await readLegacyBrowserExport(
        new URL(args[index + 1], `file://${process.cwd()}/`),
      );
      console.log(
        JSON.stringify(
          await importDemo(pool, {
            manifest,
            dryRun: args.includes("--dry-run"),
          }),
        ),
      );
    } else if (command === "import-demo") {
      const { importDemo, readDemoManifest } = await import("./importDemo.ts");
      const args = process.argv.slice(3);
      const input = args.indexOf("--input");
      const manifest =
        input >= 0
          ? await readDemoManifest(
              new URL(args[input + 1], `file://${process.cwd()}/`),
            )
          : undefined;
      console.log(
        JSON.stringify(
          await importDemo(pool, {
            manifest,
            dryRun: args.includes("--dry-run"),
          }),
        ),
      );
    } else if (command === "seed") {
      await seedTestData(pool);
      console.log("TEST fixtures seeded (existing records preserved).");
    } else if (command === "reset" && email === "--confirm-delete-test-data") {
      await resetTestData(pool);
      console.log(
        "All TEST business records deleted. Users and LIVE records preserved.",
      );
    } else if (command === "staff:create") {
      const parsedEmail = z.email().max(254).parse(email).toLowerCase();
      let password = "";
      for await (const chunk of process.stdin) password += chunk;
      password = password.replace(/\r?\n$/, "");
      if (password.length < 12 || Buffer.byteLength(password) > 72)
        throw new Error("Password from stdin must have 12–72 bytes");
      await pool.query(
        "INSERT INTO gfl_users(id,email,password_hash) VALUES($1,$2,$3)",
        [randomUUID(), parsedEmail, await bcrypt.hash(password, 12)],
      );
      console.log("Staff account created.");
    } else if (command === "staff:disable" || command === "staff:revoke") {
      await transaction(pool, async (db) => {
        const row = (
          await db.query("SELECT id FROM gfl_users WHERE email=$1", [
            z.email().parse(email).toLowerCase(),
          ])
        ).rows[0];
        if (!row) throw new Error("Account not found");
        if (command === "staff:disable")
          await db.query("UPDATE gfl_users SET active=false WHERE id=$1", [
            row.id,
          ]);
        await db.query("DELETE FROM gfl_sessions WHERE sess->>'userId'=$1", [
          row.id,
        ]);
      });
      console.log("Account sessions revoked.");
    } else
      throw new Error(
        "Use migrate | import-simulation [--input PATH] [--dry-run | --apply-checksum SHA256] | import-demo [--input PATH] [--dry-run] | import-browser --input PATH [--dry-run] | seed | reset --confirm-delete-test-data | staff:create EMAIL (password via stdin) | staff:disable EMAIL | staff:revoke EMAIL",
      );
  } finally {
    await pool.end();
  }
}
if (process.argv[1]?.endsWith("/dbCommand.ts"))
  main().catch((error) => {
    logEvent("runtime.failed", {
      component: "database",
      code: safeErrorCode(error),
      setting: (error as { setting?: string })?.setting,
    });
    process.exitCode = 1;
  });
