/** Example carrier payloads for loopback contract tests. */
import { readFileSync } from "node:fs";
import type { HlOfferRequest, HlOfferResponse, HlRate } from "../../backend/carriers/hapagLloydPricesAdapter.ts";
import type { DcsaPointToPoint, DcsaServiceSchedule } from "../../backend/carriers/hapagLloydScheduleAdapter.ts";

const iso = (base: Date, hours: number) => new Date(base.getTime() + hours * 3_600_000).toISOString();
/** "+07:00"-style wall clock for a UTC instant. */
const local = (base: Date, hours: number, offsetHours: number) => {
  const t = new Date(base.getTime() + (hours + offsetHours) * 3_600_000).toISOString().slice(0, 19);
  const sign = offsetHours >= 0 ? "+" : "-";
  return `${t}${sign}${String(Math.abs(offsetHours)).padStart(2, "0")}:00`;
};

export const B2_FEEDER = { name: "SYNTHETIC FEEDER", imo: "9100001", exportVoyage: "101S", importVoyage: "100N" };
export const B2_MOTHER = { name: "SYNTHETIC MOTHER", imo: "9100002", exportVoyage: "201W", importVoyage: "200E" };

const rate = (
  code: string,
  currency: string,
  amount: number,
  locationProposal: HlRate["locationProposal"],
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
  locationProposal,
});

/** Example charges for main carriage, local handling, and documentation. */
export function b2Rates(sea = 4610): HlRate[] {
  return [
    rate("SEA", "USD", sea, "MAIN_CARRIAGE"),
    rate("CSU", "USD", 3000, "MAIN_CARRIAGE", true),
    rate("DGP", "USD", 250, "MAIN_CARRIAGE"),
    rate("PSS", "USD", 1000, "MAIN_CARRIAGE", true),
    rate("CSF", "USD", 13, "MAIN_CARRIAGE", true),
    rate("MFR", "USD", 602, "MAIN_CARRIAGE"),
    rate("THO", "VND", 4270000, "BASE_PORT_FROM"),
    rate("MTD", "VND", 680000, "BASE_PORT_FROM", false, "DOCUMENT"),
    rate("DDF", "SAR", 325, "BASE_PORT_TO", false, "DOCUMENT"),
    rate("EMF", "USD", 25, "BASE_PORT_TO"),
  ];
}

/** Prices response echoing the request: QQ matches the schedule legs, QQS uses another mother voyage. */
export function b2PricesResponse(request: HlOfferRequest, departure: Date, validForHours = 48): HlOfferResponse {
  const eq = request.requestedEquipment;
  const legs = (motherVoyage: string) => [
    {
      modeOfTransport: "VESSEL" as const,
      departureLocation: { unLocationCode: "VNHPH" },
      arrivalLocation: { unLocationCode: "MYTPP" },
      departureDateTime: iso(departure, 0),
      arrivalDateTime: iso(departure, 90),
      vesselName: B2_FEEDER.name,
      vesselImoNumber: B2_FEEDER.imo,
      scheduleVoyageNumber: B2_FEEDER.exportVoyage,
    },
    {
      modeOfTransport: "VESSEL" as const,
      departureLocation: { unLocationCode: "MYTPP" },
      arrivalLocation: { unLocationCode: "DEHAM" },
      departureDateTime: iso(departure, 132),
      arrivalDateTime: iso(departure, 132 + 24 * 24),
      vesselName: B2_MOTHER.name,
      vesselImoNumber: B2_MOTHER.imo,
      scheduleVoyageNumber: motherVoyage,
    },
  ];
  const offer = (ref: string, product: "QUICK_QUOTES" | "QUICK_QUOTES_SPOT", motherVoyage: string, sea: number) => ({
    carrierOfferRequestReference: ref,
    productIdentifier: product,
    placeOfReceipt: "VNHPH",
    placeOfDelivery: "DEHAM",
    receiptTypeAtOrigin: "CY" as const,
    deliveryTypeAtDestination: "CY" as const,
    placeOfReceiptDate: iso(departure, 0),
    placeOfDeliveryDateTime: iso(departure, 132 + 24 * 24),
    offerValidTo: new Date(Date.now() + validForHours * 3_600_000).toISOString(),
    potentialQuotationValidFrom: iso(departure, -96).slice(0, 10),
    potentialQuotationValidTo: iso(departure, 24 * 40).slice(0, 10),
    potentialQuotationExpiryDate: iso(departure, 24 * 30).slice(0, 10),
    cutOffDateTime: iso(departure, -30),
    legs: legs(motherVoyage),
    equipments: [
      {
        requestedEquipment: { ...eq },
        dangerousGoods: request.commodity.isHazardous
          ? {
              isHazardous: true,
              imoClass: request.commodity.imoClass || "",
              unNumber: request.commodity.unNumber || "",
            }
          : undefined,
        rates: b2Rates(sea),
      },
    ],
  });
  return {
    carrierPriceRequestReference: "SYNTHETIC-B2-REQUEST",
    request,
    offers: [
      offer("SYNTHETIC-B2-QQ", "QUICK_QUOTES", B2_MOTHER.exportVoyage, 4610),
      offer("SYNTHETIC-B2-QQS", "QUICK_QUOTES_SPOT", "299W", 8100),
    ],
  } as HlOfferResponse;
}

/** DCSA point-to-point route whose legs match the QQ offer (feeder + mother, IMO, export voyages). */
export function b2PointToPoint(departure: Date): DcsaPointToPoint[] {
  return [
    {
      placeOfReceipt: { location: { UNLocationCode: "VNHPH" }, dateTime: local(departure, 0, 7) },
      placeOfDelivery: { location: { UNLocationCode: "DEHAM" }, dateTime: local(departure, 132 + 24 * 24, 1) },
      receiptTypeAtOrigin: "CY",
      deliveryTypeAtDestination: "CY",
      solutionNumber: 1,
      transitTime: 30,
      cutOffTimes: [
        { cutOffDateTimeCode: "STA", cutOffDateTime: local(departure, -72, 7) },
        { cutOffDateTimeCode: "SPA", cutOffDateTime: local(departure, -96, 7) },
        { cutOffDateTimeCode: "FCO", cutOffDateTime: local(departure, -30, 7) },
      ],
      legs: [
        {
          sequenceNumber: 1,
          transport: {
            modeOfTransport: "VESSEL",
            vessel: { vesselIMONumber: B2_FEEDER.imo, name: B2_FEEDER.name },
            servicePartners: [
              {
                carrierCode: "HLCU",
                carrierServiceCode: "FE1",
                carrierImportVoyageNumber: B2_FEEDER.importVoyage,
                carrierExportVoyageNumber: B2_FEEDER.exportVoyage,
              },
            ],
          },
          departure: { location: { UNLocationCode: "VNHPH" }, dateTime: local(departure, 0, 7) },
          arrival: { location: { UNLocationCode: "MYTPP" }, dateTime: local(departure, 90, 8) },
        },
        {
          sequenceNumber: 2,
          transport: {
            modeOfTransport: "VESSEL",
            vessel: { vesselIMONumber: B2_MOTHER.imo, name: B2_MOTHER.name },
            servicePartners: [
              {
                carrierCode: "HLCU",
                carrierServiceCode: "FE4",
                carrierImportVoyageNumber: B2_MOTHER.importVoyage,
                carrierExportVoyageNumber: B2_MOTHER.exportVoyage,
              },
            ],
          },
          departure: { location: { UNLocationCode: "MYTPP" }, dateTime: local(departure, 132, 8) },
          arrival: { location: { UNLocationCode: "DEHAM" }, dateTime: local(departure, 132 + 24 * 24, 1) },
        },
      ],
    },
  ];
}

/** DCSA vessel schedule for the mother service FE4: Hamburg arrival `etaDelayHours` later (EST) than the route plan. */
export function b2VesselSchedule(departure: Date, etaDelayHours = 0): DcsaServiceSchedule[] {
  const eta = 132 + 24 * 24;
  return [
    {
      carrierServiceCode: "FE4",
      carrierServiceName: "Synthetic Far East 4",
      vesselSchedules: [
        {
          isDummyVessel: false,
          vessel: { vesselIMONumber: B2_MOTHER.imo, name: B2_MOTHER.name },
          transportCalls: [
            {
              transportCallReference: "SYNTHETIC-FE4-MYTPP",
              carrierImportVoyageNumber: B2_MOTHER.importVoyage,
              carrierExportVoyageNumber: B2_MOTHER.exportVoyage,
              location: { UNLocationCode: "MYTPP" },
              timestamps: [{ eventTypeCode: "DEPA", eventClassifierCode: "PLN", eventDateTime: local(departure, 132, 8) }],
            },
            {
              transportCallReference: "SYNTHETIC-FE4-DEHAM",
              carrierImportVoyageNumber: B2_MOTHER.exportVoyage,
              carrierExportVoyageNumber: "202E",
              location: { UNLocationCode: "DEHAM" },
              timestamps: [
                { eventTypeCode: "ARRI", eventClassifierCode: "PLN", eventDateTime: local(departure, eta, 1) },
                ...(etaDelayHours
                  ? [{ eventTypeCode: "ARRI", eventClassifierCode: "EST", eventDateTime: local(departure, eta + etaDelayHours, 1) }]
                  : []),
              ],
            },
          ],
        },
      ],
    },
  ];
}

// ---------------------------------------------------------------------------
// Community carrier examples for unit and loopback browser tests.
// ---------------------------------------------------------------------------

export type SyntheticCarrierFixture =
  | "prices-qq-qqs-dg.json"
  | "point-to-point.json"
  | "vessel-schedules.json"
  | "track-trace-booking.json"
  | "quotation.json"
  | "response-meta.json"
  | "synthetic-qqs-only-nondg.json";

/** Clock anchor for the example price payload: `offerValidTo` (17:34:48Z) − 6 h. */
export const PILOT_REQUEST_AT = Date.parse("2026-11-11T11:34:48Z");

export function syntheticCarrierFixture<T = any>(name: SyntheticCarrierFixture): T {
  const raw = readFileSync(new URL(`./synthetic-carrier/${name}`, import.meta.url), "utf8");
  return JSON.parse(raw) as T;
}

const DATE_TIME = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:\d{2})$/;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
/** Instants measured from when the carrier answered (validity), not calendar facts. */
const EXACT_INSTANT_KEYS = new Set(["offerValidTo"]);

/**
 * Shifts every timestamp so the pilot response looks as if it was answered on the
 * day of `now`: instants and date-only values by the same whole number of days
 * (keeping each value's own UTC offset), so every relationship inside the response,
 * including calendar days, is kept at any hour the tests run.
 */
export function rebasePilot<T>(value: T, now: number = Date.now()): T {
  const delta = now - PILOT_REQUEST_AT;
  const days = Math.round(delta / 86_400_000);
  const shift = (s: string, key: string): string => {
    const m = DATE_TIME.exec(s);
    if (m) {
      // Sailings, cut-offs and events move by whole days, like date-only values: an
      // exact-millisecond shift moved some of them across a calendar day relative to
      // the date-only fields at certain hours (schedules and offers stopped matching).
      // Only the offer's validity is "answered now" and keeps the exact delta.
      const t = Date.parse(s) + (EXACT_INSTANT_KEYS.has(key) ? delta : days * 86_400_000);
      if (m[3] === "Z") return new Date(t).toISOString();
      const sign = m[3][0] === "-" ? -1 : 1;
      const offsetMin = sign * (Number(m[3].slice(1, 3)) * 60 + Number(m[3].slice(4, 6)));
      return `${new Date(t + offsetMin * 60_000).toISOString().slice(0, 19)}${m[3]}`;
    }
    if (DATE_ONLY.test(s)) return new Date(Date.parse(`${s}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
    return s;
  };
  const walk = (v: unknown, key = ""): unknown =>
    typeof v === "string" ? shift(v, key) : Array.isArray(v) ? v.map((x) => walk(x, key)) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)])) : v;
  return walk(value) as T;
}
