import test from "node:test";
import assert from "node:assert/strict";
import {
  applyRfqEditPatch,
  applySearchEdit,
  alertResolveBlockers,
  contactCreateBlockers,
  customerCreateBlockers,
  customerEditBlockers,
  evidenceFor,
  matchCustomerByName,
  normalizeContactEmail,
  normalizeCustomerName,
  normalizeRfqEditFields,
  normalizeSearchParams,
  normalizeWatchEdit,
  normalizeWatchPriceSetting,
  priceBaselineExpired,
  resolveCardPosition,
  reviewedConfirmationsFor,
  rfqAssignBlockers,
  rfqEditBlockers,
  normalizeQuoteMarkup,
  quoteCustomerBlockers,
  rfqReviewBlockReason,
  rfqReviewConfirmBlockers,
  searchBlockers,
  searchFiltersFor,
  shipmentCreateBlockers,
  shipmentUpdateBlockers,
  uncheckedMaterialFields,
  watchBlockers,
  watchDeliveryVi,
  watchEditBlockers,
  SEARCH_CARD_TTL_MS,
  SHIPMENT_UPDATE_STATUSES,
} from "../shared/aiProposals.ts";
import { emptyEmailFields } from "../shared/intelligence.ts";
import { buildInitialPlannerSearchFilters } from "../shared/carrierCore.ts";

test("search params: normalized, aliases mapped, invalid values reported, DG details dropped without DG", () => {
  const { params, errors } = normalizeSearchParams({
    polCode: " vnhph ",
    podCode: "DEHAM",
    equipmentType: "40hq",
    containerQuantity: "2",
    etdFrom: "2026-13-01",
    imoClass: "3",
    unNumber: "1993",
    customerIdentifier: "ignored",
  });
  assert.deepEqual(params, { polCode: "VNHPH", podCode: "DEHAM", equipmentType: "40HC", containerQuantity: 2 });
  assert.ok(errors.etdFrom);
  assert.equal(normalizeSearchParams({ equipmentType: "45R1" }).errors.equipmentType, "Loại cont chỉ gồm 20GP, 40GP, 40HC.");
  assert.ok(normalizeSearchParams({ containerQuantity: 21 }).errors.containerQuantity);
  assert.ok(normalizeSearchParams({ isHazardous: true, imoClass: "7" }).errors.imoClass, "a class Prices does not quote is refused");
  assert.deepEqual(normalizeSearchParams({ isHazardous: true, imoClass: "3", unNumber: "1993" }).params, { isHazardous: true, imoClass: "3", unNumber: "1993" });
});

test("evidence: ambiguous and unsupported values remain editable without being verified", () => {
  const texts = ["Khách cần 2 x 40'HQ từ Hai Phong (VNHPH) đi Hamburg, ETD 05/12, 18.500 kg"];
  assert.deepEqual(evidenceFor("polCode", "VNHPH", "Hai Phong (VNHPH)", texts, false), { source: "VERIFIED_TEXT", quote: "Hai Phong (VNHPH)" });
  assert.equal(evidenceFor("podCode", "DEHAM", "Hamburg", texts, false)?.source, "VERIFIED_TEXT", "port name supports its code");
  assert.equal(evidenceFor("cargoGrossWeightKg", 18500, "18.500 kg", texts, false)?.source, "VERIFIED_TEXT");
  assert.equal(evidenceFor("etdFrom", "2026-12-05", "ETD 05/12", texts, false)?.source, "AI_UNVERIFIED");
  assert.equal(evidenceFor("containerQuantity", 3, "2 x 40'HQ", texts, false).source, "AI_UNVERIFIED");
  assert.deepEqual(evidenceFor("cargoGrossWeightKg", 20000, "20 tấn", texts, false), { source: "AI_UNVERIFIED" });
  assert.deepEqual(evidenceFor("polCode", "VNHPH", undefined, texts, false), { source: "AI_UNVERIFIED" });
  assert.equal(evidenceFor("polCode", "VNHPH", "VNHPH", texts, false, true).source, "AI_UNVERIFIED");
  assert.equal(evidenceFor("isHazardous", true, "non-DG", ["non-DG"], false).source, "AI_UNVERIFIED");
  assert.equal(evidenceFor("isHazardous", false, "non-DG", ["non-DG"], false).source, "VERIFIED_TEXT");
  assert.deepEqual(evidenceFor("polCode", "VNHPH", "POL VNHPH", texts, true), { source: "AI_UNVERIFIED", quote: "POL VNHPH" });
  assert.deepEqual(evidenceFor("polCode", "VNHPH", "", texts, true), { source: "AI_UNVERIFIED" });
});

test("blockers: route required; unverified material fields and LIVE need the staff check", () => {
  const evidence = { polCode: { source: "AI_UNVERIFIED" as const }, podCode: { source: "VERIFIED_TEXT" as const } };
  const params = { polCode: "VNHPH", podCode: "DEHAM", equipmentType: "40HC" as const, containerQuantity: 2, cargoGrossWeightKg: 18000, isHazardous: false };
  assert.deepEqual(uncheckedMaterialFields(params, evidence), ["polCode"]);
  assert.match(searchBlockers(params, evidence, "TEST")[0], /Cảng đi/);
  assert.deepEqual(searchBlockers({ ...params, cargoChecked: true }, evidence, "TEST"), []);
  assert.match(searchBlockers({ polCode: "VNHPH", podCode: "VNHPH" }, {}, "TEST")[0], /trùng/);
  assert.match(searchBlockers({ polCode: "VNHPH" }, {}, "TEST")[0], /cảng đi và cảng đến/);
  assert.ok(searchBlockers({ ...params, cargoChecked: false }, {}, "LIVE").some((b) => /LIVE/.test(b)));
  assert.deepEqual(searchBlockers({ ...params, cargoChecked: true }, {}, "LIVE"), []);
  const uncertainWeight = { cargoGrossWeightKg: { source: "AI_UNVERIFIED" as const } };
  const schedule = { ...params, searchMode: "SCHEDULES_ONLY" as const, cargoGrossWeightKg: 18000 };
  assert.deepEqual(searchBlockers(schedule, uncertainWeight, "TEST"), []);
  assert.ok(searchBlockers({ ...schedule, saveAsRfq: true }, uncertainWeight, "TEST").length);
  for (const searchMode of [undefined, "WITH_PRICES"] as const) {
    const priced = { ...params, searchMode };
    assert.deepEqual(searchBlockers(priced, {}, "TEST"), []);
    for (const cargo of [{ equipmentType: undefined }, { containerQuantity: 0 }, { cargoGrossWeightKg: -1 }]) {
      assert.match(searchBlockers({ ...priced, ...cargo }, {}, "TEST").join(" "), /trọng lượng/);
    }
    assert.match(searchBlockers({ ...priced, isHazardous: undefined }, {}, "TEST").join(" "), /DG/);
  }
  assert.ok(normalizeSearchParams({ etdFrom: "2027-02-29" }).errors.etdFrom);
  const now = Date.parse("2026-11-18T10:00:00Z");
  assert.match(searchBlockers({ ...params, etdFrom: "2026-11-01" }, {}, "TEST", now)[0], /đã qua/);
  assert.deepEqual(searchBlockers({ ...params, etdFrom: "2026-11-18" }, {}, "TEST", now), []);
  assert.match(searchBlockers({ ...params, etdFrom: "2026-12-10", latestEta: "2026-12-01" }, {}, "TEST", now)[0], /muộn nhất/);
});

test("staff edits: allowlisted, changed fields become STAFF, unchanged values are not marked", () => {
  const start = { params: { polCode: "VNHPH", containerQuantity: 2 }, evidence: { polCode: { source: "AI_UNVERIFIED" as const } } };
  const edit = applySearchEdit(start.params, start.evidence, { polCode: "VNHPH", containerQuantity: 1, isHazardous: false, foo: 1 });
  assert.deepEqual(edit.changed, ["containerQuantity", "isHazardous"]);
  assert.equal(edit.evidence.polCode?.source, "AI_UNVERIFIED");
  assert.equal(edit.evidence.containerQuantity?.source, "STAFF");
  assert.ok(applySearchEdit(start.params, start.evidence, { podCode: "XX" }).errors.podCode);
  const cleared = applySearchEdit({ ...start.params, podCode: "DEHAM" }, {}, { podCode: "" });
  assert.equal(cleared.params.podCode, undefined);
  assert.deepEqual(applySearchEdit(start.params, {}, { cargoChecked: true }).changed, ["cargoChecked"]);
});

test("search filters: the Planner request shape with confirmed cargo", () => {
  const f = searchFiltersFor(buildInitialPlannerSearchFilters("MOCK"), {
    polCode: "VNHPH", podCode: "DEHAM", equipmentType: "20GP", containerQuantity: 3, etdFrom: "2026-12-01", isHazardous: false, imoClass: "3",
  });
  assert.deepEqual([f.polCode, f.podCode, f.equipmentType, f.containerQuantity, f.etdFrom, f.imoClass], ["VNHPH", "DEHAM", "20GP", 3, "2026-12-01", ""]);
  assert.deepEqual(f.unconfirmedCargoFields, []);
});

test("card positions fail closed; watch and price baselines expire", () => {
  assert.deepEqual(resolveCardPosition(["a", "b", "c"], 2), { scheduleId: "b" });
  assert.match(resolveCardPosition(["a"], 2).error!, /chỉ có 1/);
  assert.ok(resolveCardPosition(["a"], "hai").error);
  assert.ok(resolveCardPosition(["a"], 0).error);
  const now = Date.parse("2026-11-18T10:00:00Z");
  assert.deepEqual(watchBlockers(new Date(now - 1000).toISOString(), now), []);
  assert.match(watchBlockers(new Date(now - SEARCH_CARD_TTL_MS).toISOString(), now)[0], /6 giờ/);
  assert.ok(watchBlockers(undefined, now).length);
  assert.equal(priceBaselineExpired({ price: { product: "QUICK_QUOTES", amount: 1, currency: "USD", equipment: "40HC", validTo: "2026-11-18T09:00:00Z" } }, now), true);
  assert.equal(priceBaselineExpired({ price: null }, now), false);
});

test("watch status reads saved, background and notification separately", () => {
  const off = watchDeliveryVi({ dataKind: "LIVE", liveEnabled: false, schedulerEnabled: true, pushEnabled: false });
  assert.equal(off.background.on, false);
  assert.match(off.background.textVi, /LIVE đang tắt/);
  assert.match(watchDeliveryVi({ dataKind: "TEST", liveEnabled: false, schedulerEnabled: true, pushEnabled: true }).notification, /push/);
  assert.match(watchDeliveryVi({ dataKind: "TEST", liveEnabled: true, schedulerEnabled: false, pushEnabled: false }).background.textVi, /máy chủ/);
});

test("watch edit: normalizes pause/interval; blocks when nothing is proposed", () => {
  const { params, errors } = normalizeWatchEdit({ pause: true, intervalMinutes: 60 });
  assert.deepEqual(params, { pause: true, intervalMinutes: 60 });
  assert.deepEqual(errors, {});
  assert.deepEqual(watchEditBlockers(params), []);
  assert.ok(watchEditBlockers({}).length, "nothing proposed yet is blocked");
  assert.ok(normalizeWatchEdit({ intervalMinutes: 5 }).errors.intervalMinutes, "below the minimum interval");
  assert.ok(normalizeWatchEdit({ intervalMinutes: 999999 }).errors.intervalMinutes, "above the maximum interval");
  assert.ok(normalizeWatchEdit({ pause: "yes" }).errors.pause);
  assert.deepEqual(normalizeWatchEdit({}).params, {}, "an empty patch normalizes to nothing, not an error");
});

test("watch edit: price threshold/mode use the same WatchSettings validation as the manual form, e.g. \"báo khi giá tăng quá 5%\"", () => {
  assert.deepEqual(normalizeWatchPriceSetting("priceThresholdPct", 5), { value: 5 });
  assert.deepEqual(normalizeWatchPriceSetting("priceThresholdPct", ""), {});
  assert.deepEqual(normalizeWatchPriceSetting("priceThresholdPct", undefined), {});
  assert.ok(normalizeWatchPriceSetting("priceThresholdPct", 0).error, "below the 0.1% minimum");
  assert.ok(normalizeWatchPriceSetting("priceThresholdPct", 51).error, "above the 50% maximum");
  assert.deepEqual(normalizeWatchPriceSetting("priceAlertMode", "PERCENT_THRESHOLD"), { value: "PERCENT_THRESHOLD" });
  assert.ok(normalizeWatchPriceSetting("priceAlertMode", "SOMETHING_ELSE").error);
  const { params, errors } = normalizeWatchEdit({ priceThresholdPct: 5, priceAlertMode: "PERCENT_THRESHOLD" });
  assert.deepEqual(params, { priceThresholdPct: 5, priceAlertMode: "PERCENT_THRESHOLD" });
  assert.deepEqual(errors, {});
  assert.deepEqual(watchEditBlockers({ priceThresholdPct: 5 }), [], "a threshold alone is a valid proposed change");
  assert.ok(normalizeWatchEdit({ priceThresholdPct: 999 }).errors.priceThresholdPct);
});

test("rfq assign customer: blocked until a real customerId is chosen; name hint matches only an exact, unique customer", () => {
  assert.deepEqual(rfqAssignBlockers({ customerId: "c1" }), []);
  assert.match(rfqAssignBlockers({}).join(" "), /Chọn khách hàng/);
  const customers = [
    { id: "a", name: "Example Shipper 03" },
    { id: "b", name: "Example Shipper Asia" },
    { id: "c", name: "Example Shipper 02" },
  ];
  assert.equal(matchCustomerByName("Example Shipper 03", customers), "a");
  assert.equal(matchCustomerByName("  example shipper 03  ", customers), "a", "case/whitespace-insensitive");
  assert.equal(matchCustomerByName("Example Shipper", customers), undefined, "ambiguous prefix never silently picks one");
  assert.equal(matchCustomerByName("Nobody Ltd", customers), undefined);
  assert.equal(matchCustomerByName("", customers), undefined);
});

test("rfq edit: fields validated and evidence-checked the same way as SEARCH_OPTIONS; staff edits are allowlisted", () => {
  const texts = ["Đổi tuyến sang Hamburg (DEHAM), hàng sẵn sàng 2026-12-01"];
  const { fields, evidence, errors } = normalizeRfqEditFields(
    { destinationLocode: "DEHAM", cargoReadyDate: "2026-12-01", quantity: "99" },
    { destinationLocode: "Hamburg (DEHAM)", cargoReadyDate: "2026-12-01" },
    texts,
    false,
  );
  assert.equal(evidence.destinationLocode?.source, "VERIFIED_TEXT");
  assert.equal(evidence.cargoReadyDate?.source, "VERIFIED_TEXT");
  assert.ok(errors.quantity, "a quantity outside 1-20 is rejected, not silently dropped");
  assert.equal(fields.quantity, undefined, "no quote at all for quantity: dropped, not guessed");
  assert.deepEqual(fields, { destinationLocode: "DEHAM", cargoReadyDate: "2026-12-01" });
  assert.deepEqual(rfqEditBlockers(fields), []);
  assert.match(rfqEditBlockers({}).join(" "), /Chưa có trường nào/);
  assert.match(rfqEditBlockers({ originLocode: "VNHPH", destinationLocode: "VNHPH" }).join(" "), /trùng nhau/);
  const edit = applyRfqEditPatch(fields, evidence, { quantity: "3" });
  assert.equal(edit.fields.quantity, "3");
  assert.equal(edit.evidence.quantity?.source, "STAFF");
  assert.deepEqual(edit.changed, ["quantity"]);
  assert.ok(applyRfqEditPatch(fields, evidence, { quantity: "0" }).errors.quantity);
});

test("alert resolve: a note is always required", () => {
  assert.deepEqual(alertResolveBlockers({ note: "Đã gọi khách xác nhận." }), []);
  assert.match(alertResolveBlockers({ note: "" }).join(" "), /ghi chú/);
  assert.match(alertResolveBlockers({ note: undefined as any }).join(" "), /ghi chú/);
});

test("customer/contact: name required and bounded, email validated, blockers fail closed", () => {
  assert.deepEqual(normalizeCustomerName("  Example Shipper 03  "), { value: "Example Shipper 03" });
  assert.deepEqual(normalizeCustomerName(""), {});
  assert.ok(normalizeCustomerName("x".repeat(201)).error);
  assert.deepEqual(normalizeContactEmail(""), { value: "" });
  assert.deepEqual(normalizeContactEmail("ops@gfl.test"), { value: "ops@gfl.test" });
  assert.ok(normalizeContactEmail("not-an-email").error);
  assert.deepEqual(customerCreateBlockers({ name: "A" }), []);
  assert.match(customerCreateBlockers({}).join(" "), /tên khách hàng/i);
  assert.deepEqual(customerEditBlockers({ name: "A" }), []);
  assert.deepEqual(customerEditBlockers({}), [], "nothing proposed to change is not itself blocked");
  assert.match(customerEditBlockers({ name: "" }).join(" "), /không được để trống/);
  assert.deepEqual(contactCreateBlockers({ name: "Nguyen Van A" }), []);
  assert.match(contactCreateBlockers({}).join(" "), /tên người liên hệ/i);
});

test("rfq review confirm: blocked reason mirrors the manual review's own validation; confirmations reuse the shared rule", () => {
  const incomplete = emptyEmailFields();
  assert.match(rfqReviewBlockReason(incomplete) || "", /thiếu hoặc sai/);
  assert.deepEqual(rfqReviewConfirmBlockers({ blockedReasonVi: rfqReviewBlockReason(incomplete) }).length, 1);
  const complete = {
    ...incomplete,
    originLocode: "VNHPH", destinationLocode: "DEHAM", equipment: "40HC", quantity: "2",
    cargoReadyDate: "2026-12-01", commodity: "General cargo",
  };
  assert.equal(rfqReviewBlockReason(complete), undefined);
  assert.deepEqual(rfqReviewConfirmBlockers({ blockedReasonVi: undefined }), []);
  const confirmations = reviewedConfirmationsFor(complete, {});
  assert.equal(confirmations.originLocode, true);
  assert.equal(confirmations.destinationLocode, true);
});

test("quote customer: markup is an absolute amount (not a percentage), blocked without a priced option or a chosen customer", () => {
  assert.deepEqual(normalizeQuoteMarkup(""), {});
  assert.deepEqual(normalizeQuoteMarkup(undefined), {});
  assert.deepEqual(normalizeQuoteMarkup("25.5"), { value: "25.5" });
  assert.deepEqual(normalizeQuoteMarkup("0"), { value: "0" });
  assert.ok(normalizeQuoteMarkup("-5").error);
  assert.ok(normalizeQuoteMarkup("25.555").error);
  assert.ok(normalizeQuoteMarkup("abc").error);
  const priced = { price: { product: "QUICK_QUOTES_SPOT", amount: 1200, currency: "USD", equipment: "40HC" } };
  const unpriced = { price: null };
  assert.deepEqual(quoteCustomerBlockers({ option: priced as any, customerId: "c1" }), []);
  assert.match(quoteCustomerBlockers({ option: unpriced as any, customerId: "c1" }).join(" "), /chưa có giá/);
  assert.match(quoteCustomerBlockers({ option: priced as any, customerId: undefined }).join(" "), /chọn khách hàng/i);
});

test("shipment create: blocked until customer, reference and a distinct route are all present", () => {
  const ok = { customerId: "c1", reference: "REF-1", polCode: "VNHPH", podCode: "DEHAM" };
  assert.deepEqual(shipmentCreateBlockers(ok), []);
  assert.match(shipmentCreateBlockers({ ...ok, customerId: undefined }).join(" "), /chọn khách hàng/i);
  assert.match(shipmentCreateBlockers({ ...ok, reference: "" }).join(" "), /mã tham chiếu/);
  assert.match(shipmentCreateBlockers({ ...ok, polCode: undefined }).join(" "), /cảng đi và cảng đến/i);
  assert.match(shipmentCreateBlockers({ ...ok, polCode: "VNHPH", podCode: "VNHPH" }).join(" "), /không được trùng nhau/);
});

test("shipment update: a real change and a note are both required; the status list matches the shipment lifecycle", () => {
  assert.deepEqual(SHIPMENT_UPDATE_STATUSES, ["BOOKED", "IN_TRANSIT", "ARRIVED", "DELIVERED", "COMPLETED", "CANCELLED"]);
  assert.deepEqual(shipmentUpdateBlockers({ status: "ARRIVED", note: "Đã cập nhật theo email hãng tàu." }), []);
  assert.match(shipmentUpdateBlockers({ note: "Có gì đó" }).join(" "), /sửa gì/);
  assert.match(shipmentUpdateBlockers({ status: "ARRIVED", note: "" }).join(" "), /ghi chú/);
});
