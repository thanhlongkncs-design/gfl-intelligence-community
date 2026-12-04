/**
 * regression case — PortPicker / UN/LOCODE outside the demo directory.
 * Shared normalization + validation, RFQ confirmation rule, Planner serialization,
 * provider evidence, unknown port metadata and accessible markup.
 */
import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  classifyPortCode,
  derivePortProviderEvidence,
  validateRoute,
  describeRouteProblem,
  describeUnlocodeProblem,
  isUsablePortCode,
  isWellFormedUnlocode,
  normalizeUnlocode,
  portDisplayName,
  portRefForCode,
  searchPortDirectory,
} from "../shared/ports.ts";
import { PORT_MAP } from "../shared/oceanDomain.ts";
import {
  buildInitialPlannerSearchFilters,
  mapPlannerFiltersToCarrierRequests,
  type CarrierExecutionResult,
} from "../shared/carrierCore.ts";
import type { ScheduleOption, SmartEmailRequest } from "../shared/types.ts";
import { extractedSchema, requestInput } from "../backend/operationsSchema.ts";
import { validateConfirmations } from "../backend/operations.ts";
import { baselineInput } from "../backend/shipping.ts";
import { normalizeHapagPointToPointRoute } from "../backend/carriers/hapagLloydScheduleAdapter.ts";
import { buildMockDcsaPointToPointFixtures } from "./fixtures/schedules.ts";
import { PortCodeStatus, PortPicker } from "../frontend/src/components/PortPicker.tsx";
import {
  getMissingEssentialFields,
  getRequestDerivedStatus,
} from "../frontend/src/components/SmartRequestsWorkspace.tsx";

// Well-formed but intentionally absent from the demo directory.
const UNVERIFIED = "EGPSD";

test("P1. normalization: trim, upper-case, single separator; nothing else guessed", () => {
  assert.equal(normalizeUnlocode("  vnhph "), "VNHPH");
  assert.equal(normalizeUnlocode("de ham"), "DEHAM");
  assert.equal(normalizeUnlocode("DE-HAM"), "DEHAM");
  assert.equal(normalizeUnlocode("D E HAM"), "D E HAM");
  assert.equal(normalizeUnlocode(undefined), "");
  assert.equal(normalizeUnlocode(42), "");
});

test("P2. syntax: 2 letters + 3 of A–Z/2–9; invalid length and characters rejected", () => {
  for (const ok of ["VNHPH", "DEHAM", UNVERIFIED, "USNY2", "AB9ZZ"])
    assert.ok(isWellFormedUnlocode(ok), ok);
  for (const bad of ["", "VNHP", "VNHPHX", "VN1PH", "VN0PH", "1NHPH", "vnhph", "VN-PH", "VN PH", "ĐÀNẴN", "<scr"])
    assert.ok(!isWellFormedUnlocode(bad), bad);
  assert.match(describeUnlocodeProblem("VNHP")!, /5 ký tự/);
  assert.match(describeUnlocodeProblem("12ABC")!, /mã quốc gia/);
  assert.match(describeUnlocodeProblem("VN1PH")!, /2–9/);
  assert.equal(describeUnlocodeProblem("vnhph"), undefined);
});

test("P3. classification: directory vs unverified vs invalid; unknown metadata stays empty", () => {
  assert.equal(PORT_MAP[UNVERIFIED], undefined, "fixture code must stay outside the directory");
  const known = classifyPortCode("deham");
  assert.equal(known.kind, "KNOWN_DIRECTORY");
  assert.equal(known.port?.name, "Hamburg");
  const unverified = classifyPortCode(UNVERIFIED.toLowerCase());
  assert.deepEqual(unverified, { kind: "UNVERIFIED", code: UNVERIFIED });
  assert.equal(classifyPortCode("VN1PH").kind, "INVALID");
  assert.equal(classifyPortCode("  ").kind, "EMPTY");
  assert.ok(isUsablePortCode(UNVERIFIED) && isUsablePortCode("VNHPH"));
  assert.ok(!isUsablePortCode("VNHP") && !isUsablePortCode(""));
  // No city, country, timezone or terminal is ever invented for an unverified code.
  assert.equal(portDisplayName(UNVERIFIED), UNVERIFIED);
  assert.deepEqual(portRefForCode(UNVERIFIED), {
    unlocode: UNVERIFIED,
    name: UNVERIFIED,
    country: "",
    timezone: "",
    terminals: [],
  });
  assert.equal(portRefForCode("SAJED").timezone, "UTC+3");
});

test("P4. directory search by name (diacritic-insensitive), code prefix and country", () => {
  assert.equal(searchPortDirectory("hai phong")[0].unlocode, "VNHPH");
  assert.equal(searchPortDirectory("Đà")[0].unlocode, "VNDAD");
  assert.equal(searchPortDirectory("deh")[0].unlocode, "DEHAM");
  assert.equal(searchPortDirectory("SAJED")[0].unlocode, "SAJED");
  assert.ok(searchPortDirectory("germany").some((p) => p.unlocode === "DEHAM"));
  assert.deepEqual(searchPortDirectory(UNVERIFIED), []);
  assert.equal(searchPortDirectory("").length, Object.keys(PORT_MAP).length);
});

test("P5. route identity: same POL/POD is an impossible self-route", () => {
  assert.ok(describeRouteProblem("VNHPH", "vnhph"));
  assert.equal(describeRouteProblem("VNHPH", UNVERIFIED), undefined);
  assert.equal(describeRouteProblem("", ""), undefined);
});

const baseExtracted = {
  customerName: "ACME",
  originRaw: "Hải Phòng",
  originLocode: "VNHPH",
  destinationRaw: UNVERIFIED,
  destinationLocode: UNVERIFIED,
  equipment: "40HC",
  quantity: "2",
  commodity: "Garments",
  cargoReadyDate: "2026-12-01",
  etdFrom: "2026-12-01",
  etdTo: "",
  latestEta: "",
  maxTransshipments: "1",
  priority: "SHORTEST_TRANSIT",
  serviceMode: "CY/CY",
};

test("P6. RFQ schema sanitizes codes: normalizes, accepts empty/unverified, rejects malformed", () => {
  const parsed = extractedSchema.parse({ ...baseExtracted, destinationLocode: " egpsd " });
  assert.equal(parsed.destinationLocode, UNVERIFIED);
  assert.equal(extractedSchema.parse({ ...baseExtracted, originLocode: "" }).originLocode, "");
  for (const bad of ["HCM", "VN1PH", "<img>", "VNHPHX", "VNHPH;DROP"])
    assert.throws(() => extractedSchema.parse({ ...baseExtracted, originLocode: bad }), bad);
  assert.throws(() =>
    extractedSchema.parse({ ...baseExtracted, originLocode: "X".repeat(200) }),
  );
});

const rfq = (over: Partial<typeof baseExtracted> = {}, confirmations = {}) =>
  requestInput.parse({
    customerId: "8b6f5d8e-4a35-4c4f-9d6a-1d2b3c4d5e6f",
    subject: "RFQ",
    emailBody: "body",
    status: "SAVED",
    extracted: { ...baseExtracted, ...over },
    confirmations,
  });

test("P7. RFQ confirmation: unverified well-formed code is confirmable; self-route is not", () => {
  const confirmed = validateConfirmations(
    rfq({}, { originLocode: true, destinationLocode: true }),
  );
  assert.equal(confirmed.destinationLocode, true);
  assert.throws(
    () =>
      validateConfirmations(
        rfq({ destinationLocode: "VNHPH" }, { originLocode: true, destinationLocode: true }),
      ),
    /trùng/,
  );
  // A draft (nothing confirmed) may still be saved while the staff fixes the route.
  assert.deepEqual(validateConfirmations(rfq({ destinationLocode: "VNHPH" })), {});
  // Bypassing the schema with a malformed value still cannot be confirmed.
  const raw = rfq({}, { originLocode: true });
  raw.extracted.originLocode = "VN1PH";
  assert.throws(() => validateConfirmations(raw), /Cảng không hợp lệ/);
});

test("P8. RFQ edit after save resets the port confirmation (reload keeps the code)", () => {
  const saved = rfq({}, { destinationLocode: true });
  const previous = {
    extracted: saved.extracted,
    original_text: saved.emailBody,
    customer_id: saved.customerId,
  } as unknown as Parameters<typeof validateConfirmations>[1];
  const edited = rfq({ destinationLocode: "SAJED" }, { destinationLocode: true });
  assert.equal(validateConfirmations(edited, previous).destinationLocode, false);
  const unchanged = rfq({}, { destinationLocode: true });
  assert.equal(validateConfirmations(unchanged, previous).destinationLocode, true);
});

test("P9. RFQ derived status treats unverified codes as present and self-routes as needing review", () => {
  const req = (o: string, d: string) =>
    ({
      id: "r",
      status: "SAVED",
      extracted: { ...baseExtracted, originLocode: o, destinationLocode: d },
    }) as unknown as SmartEmailRequest;
  assert.equal(getRequestDerivedStatus(req("VNHPH", UNVERIFIED)), "SAN_SANG");
  assert.equal(getRequestDerivedStatus(req("VNHPH", "VNHP")), "CAN_KIEM_TRA");
  assert.equal(getRequestDerivedStatus(req("VNHPH", "VNHPH")), "CAN_KIEM_TRA");
  const missing = getMissingEssentialFields(req("VNHPH", "VNHPH"));
  assert.equal(missing.sameRoute, true);
  assert.equal(missing.missingDest, false);
  assert.equal(getMissingEssentialFields(req("", UNVERIFIED)).missingOrigin, true);
});

test("P10. shipment/monitoring schema uses the same rule (no PORT_MAP-only whitelist)", () => {
  const b = baselineInput.parse({
    carrierCode: "HLCU",
    vesselName: "",
    polCode: "vnhph",
    podCode: UNVERIFIED,
  });
  assert.equal(b.polCode, "VNHPH");
  assert.equal(b.podCode, UNVERIFIED);
  assert.throws(() =>
    baselineInput.parse({ carrierCode: "HLCU", vesselName: "", polCode: "VNHP", podCode: "DEHAM" }),
  );
});

test("P11. Planner serialization keeps the actual codes in Schedules and Prices requests", () => {
  const filters = {
    ...buildInitialPlannerSearchFilters("LIVE"),
    polCode: "VNHPH",
    podCode: UNVERIFIED,
  };
  const { scheduleQuery, rateRequest } = mapPlannerFiltersToCarrierRequests(filters, {
    strictLivePrices: true,
    strictLiveSchedules: true,
  });
  assert.equal(scheduleQuery.placeOfReceipt, "VNHPH");
  assert.equal(scheduleQuery.placeOfDelivery, UNVERIFIED);
  assert.equal(rateRequest.placeOfReceipt, "VNHPH");
  assert.equal(rateRequest.placeOfDelivery, UNVERIFIED);
});

const diag = (
  over: Partial<CarrierExecutionResult<ScheduleOption>>,
): CarrierExecutionResult<ScheduleOption> => ({
  carrierCode: "HLCU",
  carrierName: "Hapag-Lloyd",
  sourceProvider: "HAPAG_LLOYD",
  sourceMode: "LIVE",
  sourceLabelVi: "LIVE",
  status: "SUCCESS",
  items: [],
  durationMs: 1,
  ...over,
});
const route = { polCode: "VNHPH", podCode: UNVERIFIED };
const sched = (pol = "VNHPH", pod = UNVERIFIED, over: Partial<ScheduleOption> = {}) =>
  ({
    carrierCode: "HLCU",
    sourceMode: "LIVE",
    pol: { unlocode: pol },
    pod: { unlocode: pod },
    ...over,
  }) as ScheduleOption;
const carrierError = (over: Record<string, unknown> = {}) =>
  diag({
    status: "ERROR",
    error: {
      carrierCode: "HLCU",
      carrierName: "Hapag-Lloyd",
      category: "VALIDATION_ERROR",
      code: "7003",
      messageVi: "x",
      technicalDetail: "x",
      httpStatus: 400,
      property: "placeOfDelivery",
      ...over,
    },
  });
const evidence = (
  role: "POL" | "POD",
  diagnostics: CarrierExecutionResult<ScheduleOption>[],
  current = route,
  searched: typeof route | null = route,
) => derivePortProviderEvidence(role, current, searched, diagnostics)?.kind;

test("P12. confirmation needs a LIVE schedule of the same carrier for the complete route", () => {
  assert.equal(evidence("POD", [diag({ items: [sched()] })]), "PROVIDER_CONFIRMED");
  assert.equal(evidence("POL", [diag({ items: [sched()] })]), "PROVIDER_CONFIRMED");
  // One matching endpoint is not enough: an unrelated schedule ending at the POD.
  assert.equal(evidence("POD", [diag({ items: [sched("SGSIN", UNVERIFIED)] })]), undefined);
  assert.equal(evidence("POL", [diag({ items: [sched("VNHPH", "DEHAM")] })]), undefined);
  // Wrong carrier/source inside a LIVE result, or a MOCK result, is never evidence.
  assert.equal(evidence("POD", [diag({ items: [sched("VNHPH", UNVERIFIED, { carrierCode: "MAEU" })] })]), undefined);
  assert.equal(evidence("POD", [diag({ items: [sched("VNHPH", UNVERIFIED, { sourceMode: "MOCK" })] })]), undefined);
  assert.equal(evidence("POD", [diag({ sourceMode: "MOCK", items: [sched()] })]), undefined);
  // EMPTY is neither support nor rejection.
  assert.equal(evidence("POD", [diag({ status: "EMPTY" })]), undefined);
  // Evidence belongs to the searched route; any change of either port drops it.
  assert.equal(evidence("POD", [diag({ items: [sched()] })], { polCode: "VNSGN", podCode: UNVERIFIED }), undefined);
  assert.equal(evidence("POD", [diag({ items: [sched()] })], { polCode: "VNHPH", podCode: "SAJED" }), undefined);
  assert.equal(evidence("POD", [diag({ items: [sched()] })], route, null), undefined);
  assert.equal(evidence("POD", [diag({ items: [sched("VNHPH", "VNHPH")] })], { polCode: "VNHPH", podCode: "VNHPH" }, { polCode: "VNHPH", podCode: "VNHPH" }), undefined);
});

test("P12b. rejection only from an explicit LIVE carrier error naming the parameter", () => {
  assert.equal(evidence("POD", [carrierError()]), "PROVIDER_REJECTED");
  assert.equal(evidence("POL", [carrierError()]), undefined, "the POL is not blamed");
  assert.equal(evidence("POL", [carrierError({ property: "placeOfReceipt" })]), "PROVIDER_REJECTED");
  for (const jsonPath of ["$.placeOfDelivery", "$['placeOfDelivery']", "$.placeOfDelivery.locode"])
    assert.equal(evidence("POD", [carrierError({ property: undefined, jsonPath })]), "PROVIDER_REJECTED", jsonPath);
  for (const over of [
    { property: "placeOfDeliveryType" },
    { property: undefined, jsonPath: "$.placeOfDeliveryX" },
    { property: undefined },
    { httpStatus: 503, category: "API_ERROR" },
    { httpStatus: undefined },
    { category: "BUSINESS_RESTRICTION" },
    { carrierCode: "MAEU" },
  ])
    assert.equal(evidence("POD", [carrierError(over)]), undefined, JSON.stringify(over));
  assert.equal(evidence("POD", [{ ...carrierError(), sourceMode: "MOCK" }]), undefined);
  // Conflicting answers are ambiguous → no claim either way.
  assert.equal(evidence("POD", [carrierError(), diag({ items: [sched()] })]), undefined);
});

test("P12c. validateRoute: complete, well-formed, distinct, normalized", () => {
  assert.deepEqual(validateRoute(" vnhph ", "eg-psd"), { ok: true, polCode: "VNHPH", podCode: UNVERIFIED });
  for (const [pol, pod, re] of [
    ["", UNVERIFIED, /cả cảng đi và cảng đến/],
    ["VNHPH", undefined, /cả cảng đi và cảng đến/],
    ["VN1PH", UNVERIFIED, /Cảng đi "VN1PH"/],
    ["VNHPH", "EGPSDX", /Cảng đến "EGPSDX"/],
    ["vnhph", "VN HPH", /trùng/],
  ] as const) {
    const r = validateRoute(pol, pod);
    assert.equal(r.ok, false);
    assert.match((r as { problem: string }).problem, re);
  }
});

test("P13. carrier normalization: unknown port keeps code, never guesses country/timezone", () => {
  const raw = structuredClone(buildMockDcsaPointToPointFixtures()[0]) as any;
  const lastLeg = raw.legs[raw.legs.length - 1];
  for (const point of [raw.placeOfDelivery, lastLeg.arrival]) {
    point.location.UNLocationCode = UNVERIFIED;
    point.location.locationName = undefined;
    point.date = point.dateTime.slice(0, 10);
    delete point.dateTime;
  }
  const s = normalizeHapagPointToPointRoute(raw, 0, "LIVE");
  assert.ok(s, "route must normalize");
  assert.equal(s!.pod.unlocode, UNVERIFIED);
  assert.equal(s!.pod.name, UNVERIFIED);
  assert.equal(s!.pod.country, "");
  assert.equal(s!.pod.timezone, "");
  assert.deepEqual(s!.pod.terminals, []);
  assert.equal(s!.etaTimezone, "", "date-only arrival at an unknown port has no known offset");
  // Known directory POL keeps its directory metadata.
  assert.equal(s!.pol.timezone, "UTC+7");
});

test("P14. PortPicker is accessible and valid codes have no verification warnings", () => {
  const html = renderToStaticMarkup(
    React.createElement(PortPicker, { id: "pp", value: UNVERIFIED, onCommit: () => {} }),
  );
  for (const attribute of ['role="combobox"', 'aria-autocomplete="list"', 'aria-controls="pp-listbox"', 'aria-expanded="false"', 'role="listbox"'])
    assert.ok(html.includes(attribute), attribute);
  assert.doesNotMatch(html, /aria-describedby|aria-invalid="true"|chưa xác minh|chưa rõ|ngoài danh mục|data-port-evidence/);
  const known = renderToStaticMarkup(React.createElement(PortCodeStatus, { code: "DEHAM" }));
  assert.match(known, /Hamburg/);
  assert.doesNotMatch(known, /danh mục mẫu|data-port-evidence/);
  for (const code of ["", UNVERIFIED])
    assert.equal(renderToStaticMarkup(React.createElement(PortCodeStatus, { code })), "");
  const selfRoute = renderToStaticMarkup(React.createElement(PortPicker, {
    id: "pod", value: "DEHAM", onCommit: () => {}, validationError: describeRouteProblem("DEHAM", "DEHAM"),
  }));
  assert.equal((selfRoute.match(/role="alert"/g) || []).length, 1);
  assert.match(selfRoute, /aria-describedby="pod-status pod-input-error"/);
  const invalid = renderToStaticMarkup(React.createElement(PortPicker, {
    id: "pod", value: "VNADTT", onCommit: () => {}, validationError: "route error must not duplicate syntax",
  }));
  assert.equal((invalid.match(/role="alert"/g) || []).length, 1);
  assert.match(invalid, /đúng 5 ký tự/);
  assert.doesNotMatch(invalid, /route error/);
});

test("P15. LIVE adapter (stubbed fetch) → provider evidence: reject / confirm / empty / outage", async () => {
  const { HapagLloydCarrierAdapter } = await import("./fixtures/carriers.ts");
  const { computeValidLiveSearchDates } = await import("./fixtures/core.ts");
  const dates = computeValidLiveSearchDates();
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const run = async (respond: (url: URL) => Response) => {
    const sent: URL[] = [];
    const adapter = new HapagLloydCarrierAdapter({
      schedulesMode: "LIVE",
      pricesMode: "LIVE",
      schedulesClientId: "SCHED-ID",
      schedulesClientSecret: "SCHED-SECRET",
      pricesClientId: "PRICES-ID",
      pricesClientSecret: "PRICES-SECRET",
      defaultCustomerIdentifier: "fixture-contact-07@example.test",
      fetchImpl: (async (input: string | URL) => {
        const url = new URL(String(input));
        sent.push(url);
        return respond(url);
      }) as typeof fetch,
    });
    const result = await adapter.searchSchedules({
      placeOfReceipt: "VNHPH",
      placeOfDelivery: UNVERIFIED,
      departureStartDate: dates.etdFrom,
      departureEndDate: dates.etdTo,
    });
    // The actual code is what reaches the carrier.
    assert.equal(sent[0]?.searchParams.get("placeOfDelivery"), UNVERIFIED);
    return derivePortProviderEvidence("POD", route, route, [result]);
  };
  const rejected = await run(() =>
    json(
      {
        httpMethod: "GET",
        requestUri: "/point-to-point-routes",
        statusCode: 400,
        statusCodeText: "Bad Request",
        errorDateTime: new Date().toISOString(),
        errors: [{ errorCode: "7003", property: "placeOfDelivery", errorCodeMessage: "Unknown location" }],
      },
      400,
    ),
  );
  assert.equal(rejected?.kind, "PROVIDER_REJECTED");
  const routes = buildMockDcsaPointToPointFixtures().filter(
    (f) =>
      f.placeOfReceipt?.location?.UNLocationCode === "VNHPH" &&
      f.placeOfDelivery?.location?.UNLocationCode === "DEHAM",
  );
  const confirmed = await run(() =>
    json(JSON.parse(JSON.stringify(routes).replaceAll('"DEHAM"', `"${UNVERIFIED}"`))),
  );
  assert.equal(confirmed?.kind, "PROVIDER_CONFIRMED");
  assert.equal(await run(() => json([])), undefined, "EMPTY is not evidence");
  assert.equal(await run(() => json({ message: "upstream" }, 503)), undefined, "outage blames no port");
});

test("P16. timezones: carrier offsets kept, directory tz reused, unknown ports never get UTC", async () => {
  const { normalizeHapagVesselScheduleResponse } = await import(
    "../backend/carriers/hapagLloydScheduleAdapter.ts"
  );
  const { buildMockDcsaVesselScheduleFixtures } = await import("./fixtures/schedules.ts");
  const fixture = structuredClone(buildMockDcsaVesselScheduleFixtures()[0]) as any;
  const calls = fixture.vesselSchedules[0].transportCalls;
  const [known, unknownNoOffset, unknownWithOffset, unknownZulu] = [0, 1, 2, 3].map((i) =>
    structuredClone(calls[0]),
  );
  // Known directory port, value without offset → directory timezone (known metadata).
  known.cutOffTimes = [{ cutOffDateTimeCode: "FCO", cutOffDateTime: "2026-10-30T18:00:00" }];
  for (const [c, code, stamp] of [
    [unknownNoOffset, UNVERIFIED, "2026-10-30T18:00:00"],
    [unknownWithOffset, "EGALY", "2026-10-30T18:00:00+02:00"],
    [unknownZulu, "EGSOK", "2026-10-30T18:00:00Z"],
  ] as const) {
    c.location = { UNLocationCode: code };
    c.transportCallReference = `REF-${code}`;
    c.cutOffTimes = [{ cutOffDateTimeCode: "FCO", cutOffDateTime: stamp }];
    c.timestamps = [{ eventTypeCode: "ARRI", eventClassifierCode: "PLN", eventDateTime: stamp }];
  }
  fixture.vesselSchedules = [{ ...fixture.vesselSchedules[0], transportCalls: [known, unknownNoOffset, unknownWithOffset, unknownZulu] }];
  const { vesselSchedules } = normalizeHapagVesselScheduleResponse([fixture], "LIVE");
  const tc = vesselSchedules[0].transportCalls;
  assert.equal(tc[0].cutOffs[0].timezone, "UTC+8", "directory timezone of MYTPP");
  assert.equal(tc[1].locationName, UNVERIFIED, "no invented port name");
  assert.equal(tc[1].cutOffs[0].timestamp, "2026-10-30 18:00");
  assert.equal(tc[1].cutOffs[0].timezone, undefined, "unknown offset stays unknown");
  assert.equal(tc[1].arrivalTimezone, undefined);
  assert.equal(tc[2].cutOffs[0].timezone, "UTC+2", "carrier offset preserved");
  assert.equal(tc[2].arrivalTimezone, "UTC+2");
  assert.equal(tc[3].cutOffs[0].timezone, "UTC", "explicit Z is real UTC evidence");
  assert.equal(tc[1].facilitySMDGCode, undefined, "no invented terminal");

  // Point-to-point: cut-off at an unknown POL without offset has no timezone.
  const raw = structuredClone(buildMockDcsaPointToPointFixtures()[0]) as any;
  for (const point of [raw.placeOfReceipt, raw.legs[0].departure]) {
    point.location = { UNLocationCode: UNVERIFIED };
  }
  raw.cutOffTimes = [{ cutOffDateTimeCode: "FCO", cutOffDateTime: "2026-10-20T10:00:00" }];
  const s = normalizeHapagPointToPointRoute(raw, 0, "LIVE")!;
  assert.equal(s.pol.unlocode, UNVERIFIED);
  assert.equal(s.pol.timezone, "");
  assert.equal(s.etdTimezone, "UTC+7", "the carrier's own offset on the departure is kept");
  const fcl = s.cutOffs.find((c) => c.dcsaCode === "FCO");
  assert.equal(fcl?.timestamp, "2026-10-20 10:00");
  assert.equal(fcl?.timezone, undefined);
  // No terminal from the directory is attached to an unknown port.
  assert.ok(!/HHIT|HICT|Nam Hai/.test(s.originTerminal ?? ""), s.originTerminal);
});

test("P17. Prices-only routes retain UTC instants without inventing unknown port metadata", async () => {
  const { commercialDecisionFixture } = await import("./fixtures/core.ts");
  const { buildShipmentOptions } = await import("../shared/shipmentOptions.ts");
  const f = commercialDecisionFixture(Date.now());
  const offer = {
    ...f.offers[0],
    polCode: "USNY2",
    podCode: "EGPSD",
    legs: [],
    placeOfReceiptDate: new Date(Date.now() + 86400000).toISOString(),
  };
  const route = buildShipmentOptions([], [offer]).options[0];
  assert.ok(route);
  for (const port of [route.pol, route.pod]) {
    assert.equal(port.name, port.unlocode);
    assert.equal(port.country, "");
    assert.equal(port.timezone, "");
    assert.deepEqual(port.terminals, []);
  }
  assert.equal(route.etdTimezone, "UTC", "UTC describes the offer instant, not the unknown port");
});

// GFL customs reference import: the catalog supplies labels, not route authority.
test("catalog import preserves each example record and domestic-name precedence", async () => {
  const { readFile } = await import("node:fs/promises");
  const { createLocationCatalog, parseLocationCsv, loadLocationCatalog } =
    await import("../backend/locationCatalog.ts");
  const bytes = await readFile(
    new URL("../backend/data/community-locations.csv", import.meta.url),
  );
  const [header, ...rows] = parseLocationCsv(bytes.toString("utf8"));
  assert.equal(header.length, 9);
  assert.equal(rows.length, 37);
  assert.equal(new Set(rows.map((r) => r[0])).size, 37);
  assert.equal(rows.filter((r) => r[0].length === 5).length, 33);
  assert.equal(rows.filter((r) => r[0].length === 6).length, 4);
  const catalog = createLocationCatalog(bytes.toString("utf8"));
  assert.equal(catalog.size, 37);
  for (const row of rows) {
    assert.equal(row.length, 9);
    assert.equal(row[1], row[2] || row[3], row[0]);
  }
  for (const code of ["VNXQA", "VNXQB", "VNXQBL", "VNXQCl"]) {
    const row = rows.find((r) => r[0] === code)!;
    assert.deepEqual(
      catalog.search(code).items.find((r) => r.code === code),
      { code, displayName: row[1] },
    );
  }
  assert.equal(catalog.search("vnxqa").items[0].displayName, "Cảng Mô Phỏng");
  assert.ok(
    catalog
      .search("Alternate depot")
      .items.some((r) => r.code === "VNXQB" && r.displayName === "Kho Ví Dụ"),
  );
  assert.ok(
    catalog.search("mô phỏng").items.some((r) => r.displayName === "Cảng Mô Phỏng"),
  );
  assert.deepEqual(
    catalog.search("vnxqcl").items.map((r) => r.code),
    ["VNXQCL", "VNXQCl"],
    "case variants remain separate original reference records",
  );
  assert.equal(catalog.search("VN").items.length, 20);
  assert.equal(catalog.search("VN").hasMore, true);
  assert.deepEqual(catalog.search("").items, []);
  assert.deepEqual(catalog.search("v").items, []);
  assert.deepEqual(catalog.search("<script> no such place").items, []);
  assert.ok(Buffer.byteLength(JSON.stringify(catalog.search("VN"))) < 4096);
  assert.strictEqual(
    await loadLocationCatalog(),
    await loadLocationCatalog(),
    "one server index per process",
  );
  assert.equal(classifyPortCode("VNXQA").kind, "UNVERIFIED");
  assert.equal(classifyPortCode("VNADTT").kind, "INVALID");
  assert.equal(normalizeUnlocode("VNADTT"), "VNADTT");
  assert.equal(normalizeUnlocode("VNXQBL"), "VNXQBL");
  assert.deepEqual(portRefForCode("VNXQA"), {
    unlocode: "VNXQA",
    name: "VNXQA",
    country: "",
    timezone: "",
    terminals: [],
  });
});

test("catalog CSV parser retains quoted values and rejects corrupted imports", async () => {
  const { createLocationCatalog, parseLocationCsv } = await import("../backend/locationCatalog.ts");
  assert.deepEqual(parseLocationCsv('\uFEFFcode,name\r\nVNXQCl,"Kho, \""A\""\nB"\r\n'), [
    ["code", "name"],
    ["VNXQCl", 'Kho, "A"\nB'],
  ]);
  assert.throws(() => parseLocationCsv('a,"unclosed'), /Unclosed/);
  assert.throws(() => parseLocationCsv('a,"closed"x'), /Invalid/);
  assert.throws(() => createLocationCatalog("bad,header\n"), /columns/);
  const header = "code,display_name,source_name_trong_nuoc,source_name_ngoai_nuoc,source_sheets,code_length,classification,import_status,flags\n";
  assert.throws(() => createLocationCatalog(header), /columns/);
  const row = "VNXQA,Approved,Approved,,Trong nuoc,5,REFERENCE,REFERENCE_ONLY,\n";
  assert.throws(() => createLocationCatalog(header + row + row), /duplicate/);
  assert.throws(() => createLocationCatalog(header + row.replace(",Approved,Approved,", ",Changed,Approved,")), /Invalid/);
});

test("reference client rejects oversized/invalid/error responses and preserves original labels", async (t) => {
  const { searchLocationReferences } = await import("../frontend/src/api/operationsApi.ts");
  const controller = new AbortController();
  const valid = { source: "GFL_CUSTOMS_REFERENCE", items: [{ code: "VNXQCl", displayName: "Bến Mẫu Nam" }], hasMore: false };
  let reply: unknown = valid, status = 200;
  t.mock.method(globalThis, "fetch", async (url: unknown, init: RequestInit) => {
    assert.match(String(url), /\/api\/reference\/locations\?q=c%E1%BA%A3ng/);
    assert.equal(init.credentials, "same-origin"); assert.strictEqual(init.signal, controller.signal);
    return Response.json(reply, { status });
  });
  assert.deepEqual(await searchLocationReferences("cảng", controller.signal), valid);
  for (const invalid of [{ ...valid, items: Array(21).fill(valid.items[0]) }, { ...valid, source: "OFFICIAL_UNLOCODE" }, { ...valid, items: [null] }, { ...valid, items: [{ code: "VNXQA" }] }]) {
    reply = invalid;
    await assert.rejects(searchLocationReferences("cảng", controller.signal), /Invalid location reference/);
  }
  status = 503; reply = { error: "unavailable" };
  await assert.rejects(searchLocationReferences("cảng", controller.signal), /unavailable/);
});


test("P21. Planner presents one primary failure, neutral successful empty results and no port warnings", async () => {
  const { AIShipmentPlanner } = await import("../frontend/src/components/AIShipmentPlanner.tsx");
  const { computeRouteIntelligence } = await import("../shared/intelligence.ts");
  const filters = { ...buildInitialPlannerSearchFilters(), polCode: "VNHPH", podCode: UNVERIFIED };
  const noop = () => {};
  const props: React.ComponentProps<typeof AIShipmentPlanner> = {
    now: Date.now(), filters, schedules: [], rateOffers: [], carrierDiagnostics: [], rateDiagnostics: [],
    searchedRoute: { polCode: filters.polCode, podCode: filters.podCode },
    intelligence: computeRouteIntelligence([], filters, []), sortBy: filters.priority,
    onUpdateFilters: noop, linkedRequest: null, onClearLinkedRequest: noop, onNavigateToRequests: noop,
    onChangeSortBy: noop, compareIds: [], onToggleCompare: noop, onOpenCompareModal: noop,
    onClearCompare: noop, onSelectScheduleDetail: noop, watchlistIds: [], onToggleWatchlist: noop,
    isSearching: false, onTriggerSearch: noop, highlightedScheduleId: null, onClearHighlight: noop,
  };
  const render = (overrides: Partial<typeof props> = {}) => renderToStaticMarkup(React.createElement(AIShipmentPlanner, { ...props, ...overrides }));
  const empty = render();
  assert.equal((empty.match(/Không tìm thấy lịch trong điều kiện hiện tại/g) || []).length, 1);
  assert.doesNotMatch(empty, /chưa xác minh|danh mục mẫu|chưa rõ tên cảng|hãng hỗ trợ|Hãng chưa trả lịch/);
  assert.doesNotMatch(render({ searchedRoute: null }), /Không tìm thấy lịch/);
  for (const [code, category, message] of [
    ["HTTP_401", "AUTH_ERROR", "Xác thực thất bại (401). Liên hệ quản trị viên kiểm tra quyền API."],
    ["7003", "VALIDATION_ERROR", "Không chấp nhận cảng đến EGPSD. Kiểm tra mã cảng đến."],
    ["HTTP_TIMEOUT", "TIMEOUT", "Kết nối quá thời gian. Vui lòng thử lại."],
    ["DCSA_LOCAL_DAILY_QUOTA_GUARD", "RATE_LIMIT", "Đã hết lượt tra cứu. Vui lòng chờ hoặc dùng kết quả đã lưu."],
  ] as const) {
    const failure = diag({ status: "ERROR", items: [], error: { carrierCode: "HLCU", carrierName: "Hapag-Lloyd", code, category, messageVi: message, technicalDetail: "synthetic diagnostic", providerCorrelationReference: "SAFE-REFERENCE" } });
    const html = render({ carrierDiagnostics: [failure], rateDiagnostics: [{ ...failure, items: [] }] });
    assert.equal((html.match(new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) || []).length, 1);
    assert.match(html, /Hapag-Lloyd/);
    assert.equal((html.match(/role="alert"/g) || []).length, 1);
    const stale = render({ filters: { ...filters, podCode: "DEHAM" }, carrierDiagnostics: [failure] });
    assert.doesNotMatch(stale, /role="alert"|Không tìm thấy lịch trong điều kiện hiện tại|SAFE-REFERENCE/);
    assert.match(render({ rateDiagnostics: [{ ...failure, items: [] }] }), /role="alert"/);
    const separate = render({ carrierDiagnostics: [failure], rateDiagnostics: [{ ...failure, sourceMode: "MOCK", items: [] }] });
    assert.equal((separate.match(/role="alert"/g) || []).length, 2, "different source modes are not merged");
    assert.doesNotMatch(html, /Không tìm thấy lịch trong điều kiện hiện tại/);
    assert.match(html, /<details[^>]*><summary[^>]*>Chi tiết tra cứu/);
    assert.equal((html.match(/Thử tra cứu lại/g) || []).length, 1);
  }
  const same = { ...filters, podCode: filters.polCode };
  const selfRoute = render({ filters: same });
  assert.equal((selfRoute.match(/Cảng đi và cảng đến không được trùng nhau/g) || []).length, 1);
  assert.doesNotMatch(selfRoute, /Không tìm thấy lịch trong điều kiện hiện tại/);
});
