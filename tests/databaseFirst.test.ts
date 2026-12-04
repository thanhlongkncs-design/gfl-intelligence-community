import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  buildInitialPlannerSearchFilters,
  mapPlannerFiltersToCarrierRequests,
} from "../shared/carrierCore.ts";
import {
  normalizeDateString,
  analyzeCustomEmailText,
  interpretUserConversation,
} from "../shared/intelligence.ts";
import { HapagLloydCarrierAdapter } from "../backend/carriers/hapagLloydCarrierAdapter.ts";

test("Database-first initialization never invents sample routes, dates or cargo", () => {
  const filters = buildInitialPlannerSearchFilters("MOCK");
  assert.equal(filters.polCode, "");
  assert.equal(filters.podCode, "");
  assert.equal(filters.etdFrom, "");
  assert.equal(filters.etdTo, "");
  assert.equal(filters.latestEta, "");
  assert.equal(filters.containerQuantity, undefined);
  assert.equal(filters.cargoGrossWeightKg, undefined);
  const request = mapPlannerFiltersToCarrierRequests(filters);
  assert.equal(request.rateRequest.quantity, undefined);
  assert.equal(request.rateRequest.cargoGrossWeight, undefined);
  assert.equal(request.rateRequest.earliestDepartureDate, "");
  assert.equal(request.rateRequest.customerIdentifier, undefined);

  for (const value of [
    "Not provided",
    "05/12",
    "25 Oct",
    "2027-02-30",
    "unknown",
  ])
    assert.equal(normalizeDateString(value), "");
  assert.equal(normalizeDateString("25 Oct 2027"), "2027-10-25");
  assert.equal(normalizeDateString("05/12/2028"), "2028-12-05");
  const parsed = analyzeCustomEmailText(
    "Hai Phong to Hamburg. Cargo ready 2028-04-16.",
  );
  assert.equal(parsed.extracted.cargoReadyDate, "2028-04-16");
  assert.equal(parsed.extracted.etdTo, "Not provided");
});
test("MOCK adapter without an explicit source returns no compiled business data", async () => {
  const adapter = new HapagLloydCarrierAdapter("MOCK");
  const result = await adapter.searchSchedules({
    placeOfReceipt: "VNHPH",
    placeOfDelivery: "DEHAM",
  });
  assert.equal(result.items.length, 0);
  assert.equal(result.status, "EMPTY");
  assert.equal(
    adapter.getVerifiedOffer("RATE-VNHPH-DEHAM-OPT-A", "MOCK"),
    undefined,
  );
});
test("web, worker and frontend runtime dependency graphs exclude import manifests and test fixture generators", () => {
  const root = process.cwd(),
    visited = new Set<string>();
  const visit = (file: string) => {
    if (visited.has(file)) return;
    visited.add(file);
    const source = fs.readFileSync(file, "utf8");
    assert.ok(!file.includes("/tests/") && !file.includes("/seed-data/"), file);
    assert.doesNotMatch(
      source,
      /DEMO_SCHEDULE_SNAPSHOTS|DEMO_FREIGHT_RATE_OFFERS|INITIAL_SMART_EMAIL_REQUESTS|INITIAL_MONITORING_RECORDS|buildMockDcsa|buildMockHapag|getNormalizedDemo/,
    );
    for (const match of source.matchAll(
      /(?:from\s*|import\s*\(\s*)['"]([^'"]+)['"]/g,
    )) {
      const ref = match[1];
      let next: string;
      if (ref.startsWith("@shared/"))
        next = path.join(root, "shared", ref.slice(8));
      else if (ref.startsWith("."))
        next = path.resolve(path.dirname(file), ref);
      else continue;
      const found = [
        next,
        next + ".ts",
        next + ".tsx",
        path.join(next, "index.ts"),
      ].find((p) => fs.existsSync(p) && fs.statSync(p).isFile());
      if (found && /\.tsx?$/.test(found)) visit(found);
    }
  };
  for (const file of [
    "backend/server.ts",
    "backend/monitorWorker.ts",
    "frontend/src/main.tsx",
  ])
    visit(path.join(root, file));
  assert.ok(visited.size > 30);
});

test("external acknowledgements with failed durable recording remain outcomeUnknown and never retry", async () => {
  const { persistQuotationAcknowledgement } =
    await import("../backend/carrierCatalog.ts");
  const acknowledgement: any = {
    status: "SUCCESS",
    items: [{ quotationNumber: "SYNTHETIC-ACK" }],
    sourceMode: "LIVE",
    carrierCode: "HLCU",
    carrierName: "Hapag-Lloyd",
    sourceProvider: "loopback-only",
    sourceLabelVi: "synthetic",
    durationMs: 1,
  };
  let calls = 0;
  const unknown = await persistQuotationAcknowledgement(
    acknowledgement,
    async () => {
      calls++;
      throw new Error("never expose secret");
    },
  );
  assert.equal(calls, 1);
  assert.equal(unknown.status, "ERROR");
  assert.equal(unknown.error?.outcomeUnknown, true);
  assert.deepEqual(unknown.items, []);
  assert.ok(!JSON.stringify(unknown).includes("never expose secret"));
  const refused: any = {
    ...acknowledgement,
    status: "ERROR",
    items: [],
    error: { code: "QUOTATION_UNAUTHORIZED", category: "AUTH_ERROR" },
  };
  assert.equal(
    await persistQuotationAcknowledgement(refused, async () => {
      throw new Error("Must not persist");
    }),
    refused,
  );
  assert.equal(
    await persistQuotationAcknowledgement(acknowledgement, async () => {}),
    acknowledgement,
  );
  await assert.rejects(
    persistQuotationAcknowledgement(
      { ...acknowledgement, sourceMode: "MOCK" },
      async () => {
        throw new Error("Definitive local failure");
      },
    ),
    /Definitive/,
  );
});
