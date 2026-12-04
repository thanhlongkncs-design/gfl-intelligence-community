/**
 * Sanitized deterministic Prices v2 regression contract, modeled after a
 * representative 7-offer 45GP DG Prices API response (no carrier credentials,
 * customer addresses, external requests or actual offer identifiers).
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  HapagLloydPricesHttpClient,
  type HlOfferResponse,
  type HlRate,
  normalizeHapagOfferResponse,
} from "../backend/carriers/hapagLloydPricesAdapter.ts";
import { summarizeOfferPrice } from "../shared/offerPricePresentation.ts";

const charge = (
  code: string,
  currency: string,
  amount: number,
  origin: "MAIN_CARRIAGE" | "BASE_PORT_FROM" | "BASE_PORT_TO",
  included = false,
  basis: "CONTAINER" | "DOCUMENT" = "CONTAINER",
): HlRate => ({
  chargeTypeCode: code,
  chargeTypeShortDescription: code,
  currency,
  amount,
  included,
  chargeable: true,
  rateBaseType: basis,
  unitOfMeasure: basis === "DOCUMENT" ? "BL" : "CONTAINER",
  seaFreightIndicator: code === "SEA",
  locationProposal: origin,
});

const rates: HlRate[] = [
  charge("SEA", "USD", 4610, "MAIN_CARRIAGE"),
  charge("CSU", "USD", 3000, "MAIN_CARRIAGE", true),
  charge("DGP", "USD", 250, "MAIN_CARRIAGE"),
  charge("PSS", "USD", 1000, "MAIN_CARRIAGE", true),
  charge("CSF", "USD", 13, "MAIN_CARRIAGE", true),
  charge("MFR", "USD", 602, "MAIN_CARRIAGE"),
  charge("DDC", "SAR", 21, "BASE_PORT_TO"),
  charge("GFD", "SAR", 128, "BASE_PORT_TO"),
  charge("DDF", "SAR", 325, "BASE_PORT_TO", false, "DOCUMENT"),
  charge("LFD", "SAR", 100, "BASE_PORT_TO"),
  charge("RHD", "SAR", 601.25, "BASE_PORT_TO"),
  charge("SEC", "VND", 280000, "BASE_PORT_FROM"),
  charge("EPD", "SAR", 20, "BASE_PORT_TO", false, "DOCUMENT"),
  charge("PDO", "SAR", 30, "BASE_PORT_TO", false, "DOCUMENT"),
  charge("THO", "VND", 4270000, "BASE_PORT_FROM"),
  charge("MTD", "VND", 680000, "BASE_PORT_FROM", false, "DOCUMENT"),
  charge("EMF", "USD", 25, "BASE_PORT_TO"),
];

function payload(count = 7): HlOfferResponse {
  return {
    carrierPriceRequestReference: "SYNTHETIC-REQUEST-NO-PII",
    request: {
      placeOfReceipt: { locode: "VNHPH" },
      placeOfDelivery: { locode: "SAJED" },
      requestedEquipment: {
        requestedEquipmentSizeType: "45GP",
        requestedEquipmentUnits: 1,
        isNonOperatingReefer: false,
        shippersOwnedContainer: false,
      },
      commodity: {
        cargoGrossWeight: 28000,
        cargoGrossWeightUnit: "KG",
        isHazardous: true,
        imoClass: "4.2",
        unNumber: "1361",
      },
      receiptTypeAtOrigin: "CY",
      deliveryTypeAtDestination: "CY",
      earliestDepartureDate: "2026-11-11",
      productIdentifiers: ["QUICK_QUOTES"],
      customerIdentifier: "contact-18@example.test",
    },
    overarchingErrorReason: undefined,
    offers: Array.from({ length: count }, (_, index) => ({
      carrierOfferRequestReference: `SYNTHETIC-${index}`,
      productIdentifier: "QUICK_QUOTES" as const,
      placeOfReceipt: "VNHPH",
      placeOfDelivery: "SAJED",
      receiptTypeAtOrigin: "CY" as const,
      deliveryTypeAtDestination: "CY" as const,
      placeOfReceiptDate: "2026-11-20T20:00:00Z",
      placeOfDeliveryDateTime: "2026-11-29T02:00:00Z",
      offerValidTo: "2026-11-10T19:41:05.186153118Z",
      potentialQuotationValidFrom: "2026-11-14",
      potentialQuotationValidTo: "2026-12-31",
      potentialQuotationExpiryDate: "2026-12-10",
      legs: [{
        departureLocation: { unLocationCode: "VNHPH" },
        arrivalLocation: { unLocationCode: "MYTPP" },
        departureDateTime: "2026-11-20T20:00:00Z",
        arrivalDateTime: "2026-11-24T14:30:00Z",
        vesselName: "SYNTHETIC FEEDER",
        scheduleVoyageNumber: "001S",
      }, {
        departureLocation: { unLocationCode: "MYTPP" },
        arrivalLocation: { unLocationCode: "SAJED" },
        departureDateTime: "2026-11-26T08:00:00Z",
        arrivalDateTime: "2026-11-29T02:00:00Z",
        vesselName: "SYNTHETIC MOTHER",
        scheduleVoyageNumber: "001W",
      }],
      equipments: [{
        requestedEquipment: {
          requestedEquipmentSizeType: "45GP",
          requestedEquipmentUnits: 1,
          isNonOperatingReefer: false,
          shippersOwnedContainer: false,
        },
        dangerousGoods: { isHazardous: true, imoClass: "4.2", unNumber: "1361" },
        rates: rates.map((r) => ({ ...r })),
      }],
    })),
  };
}

test("Prices v2: seven 45GP offers preserve USD/VND/SAR and document basis without double counting", () => {
  const res = normalizeHapagOfferResponse(payload(), "LIVE");
  assert.equal(res.offers.length, 7);
  assert.deepEqual(res.errors, []);
  for (const offer of res.offers) {
    const breakdown = offer.equipmentRates["40HC"];
    assert.ok(breakdown);
    assert.equal(breakdown.isoEquipmentSizeType, "45GP");
    assert.equal(breakdown.oceanFreight, 4610);
    assert.equal(breakdown.comparableUnitRate, 5487);
    assert.equal(offer.offerValidTo, "2026-11-10T19:41:05.186153118Z");
    assert.equal(offer.potentialQuotationValidTo, "2026-12-31");
    assert.equal(offer.legs?.length, 2);
    assert.equal(offer.isCompleteComparable, false);

    const summary = summarizeOfferPrice(breakdown);
    assert.equal(summary.oceanFreightAmount, 4610);
    assert.equal(summary.subtotalPerContainer, 5487);
    assert.deepEqual(summary.includedInLumpSum.map((r) => r.code), ["CSU", "PSS", "CSF"]);
    const get = (cur: string, basis: string) =>
      summary.additionalGroups
        .filter((g) => g.currency === cur && g.basis === basis)
        .reduce((sum, g) => sum + g.amount, 0);
    assert.equal(get("VND", "PER_CONTAINER"), 4550000);
    assert.equal(get("VND", "PER_BL"), 680000);
    assert.equal(get("SAR", "PER_CONTAINER"), 850.25);
    assert.equal(get("SAR", "PER_BL"), 375);
    assert.equal(summary.additionalGroups.some((g) => g.charges.some((c) => c.code === "MFR")), false);
    assert.equal(summary.additionalGroups.some((g) => g.charges.some((c) => c.code === "EMF")), false);
  }
});

test("Prices v2: HTTP 200 offer response is valid even when Swagger documents 201", async () => {
  let calls = 0;
  const client = new HapagLloydPricesHttpClient({
    clientId: "SYNTHETIC_ID",
    clientSecret: "SYNTHETIC_SECRET",
    fetchImpl: async (_input, init) => {
      calls += 1;
      assert.equal(init?.method, "POST");
      return new Response(JSON.stringify(payload()), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  const res = await client.postPrices(payload().request!);
  assert.equal(calls, 1);
  assert.equal(res.ok, true);
  if (res.ok) assert.equal(res.data.offers.length, 7);
});

test("Prices v2: business errors do not erase seven valid offers in a mixed nine-offer payload", () => {
  const data = payload();
  data.overarchingErrorReason = "RESTRICTIONS";
  data.offers.push(
    { ...data.offers[0], carrierOfferRequestReference: "UNAVAILABLE-A", equipments: [], errorReason: "CAN_NOT_BE_OFFERED" },
    { ...data.offers[0], carrierOfferRequestReference: "UNAVAILABLE-B", equipments: [], errorReason: "CAN_NOT_BE_OFFERED" },
  );
  const res = normalizeHapagOfferResponse(data, "LIVE");
  assert.equal(res.offers.length, 7);
  assert.ok(res.errors.some((e) => e.code === "RESTRICTIONS"));
  assert.equal(res.errors.filter((e) => e.code === "CAN_NOT_BE_OFFERED").length, 2);
});

test("Prices v2: malformed equipment does not promote unsupported types to 40HC", () => {
  const data = payload(2);
  data.offers[0].equipments![0].requestedEquipment!.requestedEquipmentSizeType = "UNSUPPORTED";
  const res = normalizeHapagOfferResponse(data, "LIVE");
  assert.equal(res.offers.length, 1);
  assert.ok(res.errors.some((e) => e.code === "PRICES_UNSUPPORTED_EQUIPMENT_CODE"));
  assert.equal(res.offers[0].equipmentRates["40HC"]?.comparableUnitRate, 5487);
});

test("Prices v2: one requested 45GP may return separate 22GP/42GP/45GP rates without type confusion", () => {
  const data = payload(1);
  const requested = data.offers[0].equipments![0];
  const other = (code: "22GP" | "42GP") => ({
    ...requested,
    requestedEquipment: {
      ...requested.requestedEquipment!,
      requestedEquipmentSizeType: code,
    },
    rates: requested.rates!.map((r) => ({ ...r })),
  });
  data.offers[0].equipments = [other("22GP"), other("42GP"), requested];
  const result = normalizeHapagOfferResponse(data, "LIVE");
  assert.equal(result.offers.length, 1);
  assert.deepEqual(result.errors, []);
  // The requested 45GP (40HC) is the only answer; unasked sizes are reference only.
  assert.deepEqual(Object.keys(result.offers[0].equipmentRates), ["40HC"]);
  assert.equal(result.offers[0].equipmentRates["40HC"]?.isoEquipmentSizeType, "45GP");
  assert.equal(result.offers[0].requestedEquipmentType, "40HC");
  assert.equal(result.offers[0].referenceEquipmentRates?.["20GP"]?.isoEquipmentSizeType, "22GP");
  assert.equal(result.offers[0].referenceEquipmentRates?.["40GP"]?.isoEquipmentSizeType, "42GP");
});

test("Prices v2: undetermined required per-B/L charge is not converted into a fabricated total", () => {
  const data = payload(1);
  data.offers[0].equipments![0].rates!.push({
    ...charge("UNKNOWN_DOC", "VND", 0, "BASE_PORT_FROM", false, "DOCUMENT"),
    amount: undefined,
  });
  const result = normalizeHapagOfferResponse(data, "LIVE");
  const breakdown = result.offers[0].equipmentRates["40HC"];
  assert.ok(breakdown);
  const summary = summarizeOfferPrice(breakdown);
  assert.ok(summary.nonQuantifiedCharges.some((c) => c.code === "UNKNOWN_DOC"));
  assert.equal(summary.subtotalPerContainer, 5487);
  assert.equal(
    summary.additionalGroups.filter((g) => g.currency === "VND" && g.basis === "PER_BL")
      .reduce((sum, g) => sum + g.amount, 0),
    680000,
  );
});

test("single-currency EUR comparability preserves all pricing safety checks and legacy USD flag", () => {
  const data = payload(1);
  data.offers[0].equipments![0].rates = [
    charge("SEA", "EUR", 1000, "MAIN_CARRIAGE"),
  ];
  const normalized = normalizeHapagOfferResponse(data, "LIVE").offers[0];
  assert.equal(normalized.isCompleteComparable, false);
  assert.equal(normalized.equipmentRates["40HC"]!.isComparableInCurrency, true);
  for (const unsafe of [
    charge("DOC", "EUR", 10, "BASE_PORT_FROM", false, "DOCUMENT"),
    charge("THC", "USD", 10, "BASE_PORT_TO"),
  ]) {
    data.offers[0].equipments![0].rates = [
      charge("SEA", "EUR", 1000, "MAIN_CARRIAGE"),
      unsafe,
    ];
    assert.equal(
      normalizeHapagOfferResponse(data, "LIVE").offers[0].equipmentRates[
        "40HC"
      ]!.isComparableInCurrency,
      false,
    );
  }
});

test("Prices expiry and applicable sailing dates remain independent, including missing window evidence", () => {
  const data = payload(1);
  const raw = data.offers[0];
  const normalized = normalizeHapagOfferResponse(data, "LIVE").offers[0];
  assert.equal(normalized.validTo, "2026-12-31");
  assert.equal(normalized.offerValidTo, raw.offerValidTo);
  Reflect.deleteProperty(raw, "potentialQuotationValidTo");
  assert.equal(normalizeHapagOfferResponse(data, "LIVE").offers[0].validTo, "2026-11-20");
  Reflect.deleteProperty(raw, "placeOfReceiptDate");
  assert.equal(
    normalizeHapagOfferResponse(data, "LIVE").offers[0].validTo,
    "",
    "offer expiry cannot supply missing sailing validity",
  );
});
