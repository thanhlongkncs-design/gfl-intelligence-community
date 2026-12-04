import { simulationFetch } from "../simulationTransport.ts";
import { knownTransitDays } from "../../shared/shipmentInsights.ts";
import type {
  CutOffMilestone,
  NormalizedTransportCall,
  NormalizedVesselSchedule,
  PortRef,
  ScheduleOption,
  TransportLeg,
} from '../../shared/types.ts';
import { PORT_MAP } from '../../shared/oceanDomain.ts';
import { portRefForCode } from '../../shared/ports.ts';
import {
  mapReceiptDeliveryToServiceMode,
  type NormalizedCarrierError,
  type NormalizedScheduleQuery,
  type NormalizedVesselScheduleQuery,
  redactSensitiveCarrierText,
  resolveCutOffCode,
} from '../../shared/carrierCore.ts';

/**
 * ============================================================================
 * DCSA COMMERCIAL SCHEDULES API v1.0.2 CONTRACT TYPES & SERVERS
 * Technical Source of Truth:
 * `DCSA Commercial Schedules API - Point to Point Routes and Vessel Schedules-v1.0.2.yaml`
 * ============================================================================
 */
export const HL_DCSA_SCHEDULES_PRODUCTION_SERVER_URL =
  'https://api.hlag.com/hlag/external/v1';
export const HL_DCSA_SCHEDULES_PORTAL_MOCK_SERVER_URL =
  'https://mock.api-portal.hlag.com/v1';

export type DcsaReceiptDeliveryType = 'CY' | 'SD' | 'CFS';

/** `CutOffTime.cutOffDateTimeCode` — labels live in `SCHEDULE_CUTOFF_DICTIONARY` (shared/carrierCore.ts). */
export type DcsaCutOffCode =
  | 'DCO' | 'VCO' | 'FCO' | 'LCO' | 'PCO' | 'ECP' | 'EFC' | 'RCO'
  | 'DGC' | 'OBC' | 'TCO'
  | 'STA' // Standard booking acceptance (cut-off)
  | 'SPA' // Special booking acceptance (cut-off)
  | 'CUA' | 'AFC';

export interface DcsaPointToPointQueryParams {
  placeOfReceipt: string; // Required: 5-char UNLocationCode ^[A-Z]{2}[A-Z2-9]{3}$
  placeOfDelivery: string; // Required: 5-char UNLocationCode ^[A-Z]{2}[A-Z2-9]{3}$
  departureStartDate?: string; // YYYY-MM-DD
  departureEndDate?: string; // YYYY-MM-DD
  arrivalStartDate?: string; // YYYY-MM-DD
  arrivalEndDate?: string; // YYYY-MM-DD
  maxTranshipment?: number; // integer >= 0
  receiptTypeAtOrigin?: DcsaReceiptDeliveryType;
  deliveryTypeAtDestination?: DcsaReceiptDeliveryType;
  limit?: number; // integer >= 1
  cursor?: string;
}

/**
 * Query parameters for `GET /vessel-schedules` (YAML lines 511-754)
 * Note: `startDate` and `endDate` must only be used in combination with at least one other filter parameter.
 */
export interface DcsaVesselScheduleQueryParams {
  carrierServiceCode?: string;
  universalServiceReference?: string; // ^SR\d{5}[A-Z]$
  vesselIMONumber?: string; // ^\d{7,8}$
  vesselName?: string;
  carrierVoyageNumber?: string;
  universalVoyageReference?: string; // ^\d{2}[0-9A-Z]{2}[NEWSR]$
  UNLocationCode?: string; // ^[A-Z]{2}[A-Z2-9]{3}$
  facilitySMDGCode?: string;
  vesselOperatorCarrierCode?: string;
  startDate?: string; // YYYY-MM-DD
  endDate?: string; // YYYY-MM-DD
  limit?: number;
  cursor?: string;
}

export interface DcsaLocation {
  locationName?: string;
  UNLocationCode?: string;
  facility?: {
    facilityCode: string;
    facilityCodeListProvider: 'BIC' | 'SMDG';
  };
}

export interface DcsaPlaceMilestone {
  facilityTypeCode?:
    | 'BOCR'
    | 'CLOC'
    | 'COFS'
    | 'COYA'
    | 'OFFD'
    | 'DEPO'
    | 'INTE'
    | 'POTE'
    | 'RAMP';
  date?: string; // YYYY-MM-DD
  dateTime?: string; // ISO date-time e.g. 2026-10-25T14:30:00+07:00
  location: DcsaLocation;
}

export interface DcsaCutOffTime {
  cutOffDateTimeCode: DcsaCutOffCode | string;
  cutOffDateTime: string; // ISO date-time
}

export interface DcsaVessel {
  vesselIMONumber?: string; // 7-8 digits
  MMSINumber?: string;
  name?: string;
  flag?: string;
  callSign?: string;
  operatorCarrierCode?: string;
  operatorCarrierCodeListProvider?: 'SMDG' | 'NMFTA';
  isDummyVessel?: boolean;
}

export interface DcsaServicePartner {
  carrierCode: string;
  carrierCodeListProvider?: 'SMDG' | 'NMFTA';
  carrierServiceName?: string;
  carrierServiceCode: string;
  carrierImportVoyageNumber?: string;
  carrierExportVoyageNumber: string;
}

export interface DcsaTransport {
  modeOfTransport: 'VESSEL' | 'BARGE' | 'RAIL' | 'TRUCK' | string;
  universalServiceReference?: string; // ^SR\d{5}[A-Z]$
  universalExportVoyageReference?: string;
  universalImportVoyageReference?: string;
  vessel?: DcsaVessel;
  servicePartners?: DcsaServicePartner[];
}

export interface DcsaLeg {
  sequenceNumber: number;
  transport: DcsaTransport;
  departure: DcsaPlaceMilestone;
  arrival: DcsaPlaceMilestone;
}

export interface DcsaPointToPoint {
  /** Optional internal fixture id for deterministic linking in demo mode */
  _fixtureId?: string;
  _optionLabel?: string;
  _notes?: string;
  placeOfReceipt: DcsaPlaceMilestone;
  placeOfDelivery: DcsaPlaceMilestone;
  receiptTypeAtOrigin?: DcsaReceiptDeliveryType;
  deliveryTypeAtDestination?: DcsaReceiptDeliveryType;
  cutOffTimes?: DcsaCutOffTime[];
  solutionNumber?: number;
  transitTime: number;
  legs: DcsaLeg[];
}

/**
 * `#/components/schemas/Timestamp` (YAML lines 1349-1393)
 */
export interface DcsaTimestamp {
  eventTypeCode: 'ARRI' | 'DEPA' | string;
  eventClassifierCode: 'PLN' | 'EST' | 'ACT' | string;
  eventDateTime: string; // ISO 8601 date-time with offset
}

/**
 * `#/components/schemas/TransportCallLocation` (YAML lines 2114-2156)
 */
export interface DcsaTransportCallLocation {
  locationName?: string;
  UNLocationCode?: string;
  facilitySMDGCode?: string;
  address?: Record<string, unknown>;
}

/**
 * `#/components/schemas/TransportCall` (YAML lines 1254-1348)
 */
export interface DcsaTransportCall {
  portVisitReference?: string;
  transportCallReference: string;
  carrierImportVoyageNumber: string;
  carrierExportVoyageNumber?: string;
  universalImportVoyageReference?: string;
  universalExportVoyageReference?: string;
  cutOffTimes?: DcsaCutOffTime[];
  location?: DcsaTransportCallLocation;
  timestamps: DcsaTimestamp[];
}

/**
 * `#/components/schemas/VesselSchedule` (YAML lines 1430-1446)
 */
export interface DcsaVesselSchedule {
  vessel?: DcsaVessel;
  isDummyVessel: boolean;
  transportCalls?: DcsaTransportCall[];
}

/**
 * `#/components/schemas/ServiceSchedule` (YAML lines 1394-1429)
 */
export interface DcsaServiceSchedule {
  carrierServiceName: string;
  carrierServiceCode: string;
  universalServiceReference?: string;
  vesselSchedules: DcsaVesselSchedule[];
}

export interface DcsaDetailedError {
  errorCode?: number; // 7000..9999
  property?: string;
  value?: string;
  jsonPath?: string;
  errorCodeText: string;
  errorCodeMessage: string;
}

export interface DcsaErrorResponse {
  httpMethod: string;
  requestUri: string;
  statusCode: number;
  statusCodeText: string;
  statusCodeMessage?: string;
  providerCorrelationReference?: string;
  errorDateTime: string;
  errors: DcsaDetailedError[];
}

const UNLOCODE_REGEX = /^[A-Z]{2}[A-Z2-9]{3}$/;
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const IMO_NUMBER_REGEX = /^\d{7,8}$/;
const UNIVERSAL_SERVICE_REF_REGEX = /^SR\d{5}[A-Z]$/;
const UNIVERSAL_VOYAGE_REF_REGEX = /^\d{2}[0-9A-Z]{2}[NEWSR]$/;

/** Spec codes, carrier aliases (DOC/DGD/OOG/REF) and unknown carrier codes (SHI) — none dropped. */
function cutOffMeta(rawCode: string): { uiCode: string; name: string; definition: string } {
  const r = resolveCutOffCode(rawCode);
  return { uiCode: r.uiCode, name: r.name, definition: r.definitionVi };
}

/**
 * Validates and maps a NormalizedScheduleQuery to DCSA Point-to-Point query parameters
 */
export function validateAndMapHapagScheduleQuery(
  query: NormalizedScheduleQuery,
  options?: { strictLiveMode?: boolean; referenceToday?: string }
):
  | { valid: true; params: DcsaPointToPointQueryParams }
  | { valid: false; error: NormalizedCarrierError } {
  const strictLiveMode = Boolean(options?.strictLiveMode);
  const pol = (query.placeOfReceipt || '').trim().toUpperCase();
  const pod = (query.placeOfDelivery || '').trim().toUpperCase();

  if (!UNLOCODE_REGEX.test(pol)) {
    return {
      valid: false,
      error: {
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        category: 'VALIDATION_ERROR',
        code: 'DCSA_INVALID_PLACE_OF_RECEIPT',
        property: 'placeOfReceipt',
        messageVi: `Mã cảng đi (placeOfReceipt="${query.placeOfReceipt || ''}") không đúng chuẩn UN/LOCODE 5 ký tự.`,
        technicalDetail:
          'placeOfReceipt must match DCSA UNLocationCode pattern ^[A-Z]{2}[A-Z2-9]{3}$',
      },
    };
  }

  if (!UNLOCODE_REGEX.test(pod)) {
    return {
      valid: false,
      error: {
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        category: 'VALIDATION_ERROR',
        code: 'DCSA_INVALID_PLACE_OF_DELIVERY',
        property: 'placeOfDelivery',
        messageVi: `Mã cảng đến (placeOfDelivery="${query.placeOfDelivery || ''}") không đúng chuẩn UN/LOCODE 5 ký tự.`,
        technicalDetail:
          'placeOfDelivery must match DCSA UNLocationCode pattern ^[A-Z]{2}[A-Z2-9]{3}$',
      },
    };
  }

  if (query.departureStartDate && !ISO_DATE_REGEX.test(query.departureStartDate)) {
    return {
      valid: false,
      error: {
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        category: 'VALIDATION_ERROR',
        code: 'DCSA_INVALID_DEPARTURE_DATE',
        property: 'departureStartDate',
        messageVi: `Ngày khởi hành bắt đầu (${query.departureStartDate}) không đúng định dạng YYYY-MM-DD.`,
        technicalDetail: 'departureStartDate must be an ISO 8601 date string YYYY-MM-DD.',
      },
    };
  }

  if (strictLiveMode && query.departureStartDate) {
    const todayYmd =
      options?.referenceToday || new Date().toISOString().slice(0, 10);
    if (
      query.departureStartDate < todayYmd
    ) {
      return {
        valid: false,
        error: {
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          category: 'VALIDATION_ERROR',
          code: 'DCSA_HISTORICAL_OR_DEMO_DATE_IN_LIVE',
          property: 'departureStartDate',
          messageVi: `Chế độ LIVE không cho phép sử dụng ngày mặc định của bộ dữ liệu DEMO hoặc ngày trong quá khứ (departureStartDate="${query.departureStartDate}"). Vui lòng chọn ngày khởi hành hiện tại hoặc tương lai (>= ${todayYmd}).`,
          technicalDetail: `Historical or demo default departureStartDate (${query.departureStartDate}) rejected in strictLiveMode (today=${todayYmd}).`,
        },
      };
    }
  }

  if (
    query.maxTranshipment !== undefined &&
    (typeof query.maxTranshipment !== 'number' ||
      query.maxTranshipment < 0 ||
      !Number.isInteger(query.maxTranshipment))
  ) {
    return {
      valid: false,
      error: {
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        category: 'VALIDATION_ERROR',
        code: 'DCSA_INVALID_MAX_TRANSHIPMENT',
        property: 'maxTranshipment',
        messageVi: 'Số lần chuyển tải tối đa (maxTranshipment) phải là số nguyên không âm.',
        technicalDetail: 'maxTranshipment must be an integer >= 0.',
      },
    };
  }

  const params: DcsaPointToPointQueryParams = {
    placeOfReceipt: pol,
    placeOfDelivery: pod,
    ...(query.departureStartDate ? { departureStartDate: query.departureStartDate } : {}),
    ...(query.departureEndDate ? { departureEndDate: query.departureEndDate } : {}),
    ...(query.arrivalStartDate ? { arrivalStartDate: query.arrivalStartDate } : {}),
    ...(query.arrivalEndDate ? { arrivalEndDate: query.arrivalEndDate } : {}),
    ...(query.maxTranshipment !== undefined && query.maxTranshipment < 99
      ? { maxTranshipment: query.maxTranshipment }
      : {}),
    receiptTypeAtOrigin: query.receiptTypeAtOrigin || 'CY',
    deliveryTypeAtDestination: query.deliveryTypeAtDestination || 'CY',
    ...(query.limit ? { limit: Math.max(1, query.limit) } : {}),
    ...(query.cursor ? { cursor: query.cursor } : {}),
  };

  return { valid: true, params };
}

/**
 * Parses an ISO dateTime or date string into UI `YYYY-MM-DD HH:mm` and timezone offset label
 */
export function parseDcsaDateTime(
  dateTime?: string,
  dateOnly?: string,
  // No offset in the value and no known port timezone → unknown (""), never "UTC".
  fallbackTimezone = ''
): { formatted: string; timezone: string } {
  if (dateTime && typeof dateTime === 'string') {
    const clean = dateTime.trim();
    const tzMatch = clean.match(/([+-]\d{2}):?(\d{2})$|Z$/);
    let timezone = fallbackTimezone;
    if (tzMatch) {
      if (tzMatch[0] === 'Z') {
        timezone = 'UTC';
      } else if (tzMatch[1]) {
        const hours = Number(tzMatch[1]);
        const minutes = Number(tzMatch[2] || 0);
        // Keep half-hour offsets (e.g. +05:30) instead of silently truncating them.
        timezone = `UTC${tzMatch[1].startsWith('-') ? '-' : '+'}${Math.abs(hours)}${minutes ? `:${String(minutes).padStart(2, '0')}` : ''}`;
      }
    }

    const [datePart, timeWithZone] = clean.split('T');
    if (datePart && ISO_DATE_REGEX.test(datePart)) {
      const timePart = (timeWithZone || '00:00').slice(0, 5);
      return {
        formatted: `${datePart} ${/^\d{2}:\d{2}$/.test(timePart) ? timePart : '00:00'}`,
        timezone,
      };
    }
  }

  if (dateOnly && ISO_DATE_REGEX.test(dateOnly.trim())) {
    return {
      formatted: `${dateOnly.trim()} 00:00`,
      timezone: fallbackTimezone,
    };
  }

  return {
    formatted: 'Not provided',
    timezone: fallbackTimezone,
  };
}

function resolvePortRef(unlocode?: string, fallbackName?: string): PortRef {
  // Shared rule: directory metadata when known; otherwise the code (or the
  // carrier's own location name) with country/timezone/terminals left unknown.
  const ref = portRefForCode(unlocode, fallbackName);
  return ref.unlocode
    ? ref
    : { ...ref, unlocode: 'UNKNW', name: fallbackName || 'Cảng chưa xác định' };
}

/**
 * Normalizes a single DCSA `PointToPoint` route object into `ScheduleOption`
 */
export function normalizeHapagPointToPointRoute(
  rawRoute: DcsaPointToPoint,
  index: number,
  sourceMode: 'MOCK' | 'LIVE' = 'MOCK',
  snapshotDate = ''
): ScheduleOption | null {
  if (
    !rawRoute ||
    typeof rawRoute !== 'object' ||
    !Array.isArray(rawRoute.legs) ||
    rawRoute.legs.length === 0
  ) {
    return null;
  }

  const sortedLegs = [...rawRoute.legs].sort(
    (a, b) => (a.sequenceNumber || 0) - (b.sequenceNumber || 0)
  );
  const firstLeg = sortedLegs[0];
  const lastLeg = sortedLegs[sortedLegs.length - 1];

  const polLocode =
    rawRoute.placeOfReceipt?.location?.UNLocationCode ||
    firstLeg?.departure?.location?.UNLocationCode;
  const podLocode =
    rawRoute.placeOfDelivery?.location?.UNLocationCode ||
    lastLeg?.arrival?.location?.UNLocationCode;

  if (!polLocode || !podLocode) {
    return null;
  }

  const polPort = resolvePortRef(
    polLocode,
    rawRoute.placeOfReceipt?.location?.locationName
  );
  const podPort = resolvePortRef(
    podLocode,
    rawRoute.placeOfDelivery?.location?.locationName
  );

  const normalizedLegs: TransportLeg[] = sortedLegs.map((leg, idx) => {
    const legPolCode =
      leg.departure?.location?.UNLocationCode || (idx === 0 ? polPort.unlocode : 'UNKNW');
    const legPodCode =
      leg.arrival?.location?.UNLocationCode ||
      (idx === sortedLegs.length - 1 ? podPort.unlocode : 'UNKNW');
    const legPol = resolvePortRef(legPolCode, leg.departure?.location?.locationName);
    const legPod = resolvePortRef(legPodCode, leg.arrival?.location?.locationName);

    const depParsed = parseDcsaDateTime(
      leg.departure?.dateTime,
      leg.departure?.date,
      legPol.timezone
    );
    const arrParsed = parseDcsaDateTime(
      leg.arrival?.dateTime,
      leg.arrival?.date,
      legPod.timezone
    );

    const partner = leg.transport?.servicePartners?.[0];
    const voyageNumber =
      partner?.carrierExportVoyageNumber ||
      leg.transport?.universalExportVoyageReference ||
      'TBA';
    const vesselName = leg.transport?.vessel?.name || 'TBA VESSEL';
    const imoNumber = leg.transport?.vessel?.vesselIMONumber || '0000000';

    // Calculate leg transit days
    let legTransitDays: number | undefined;
    const depDatePart = depParsed.formatted.split(' ')[0];
    const arrDatePart = arrParsed.formatted.split(' ')[0];
    if (ISO_DATE_REGEX.test(depDatePart) && ISO_DATE_REGEX.test(arrDatePart)) {
      const diffMs =
        new Date(`${arrDatePart}T00:00:00Z`).getTime() -
        new Date(`${depDatePart}T00:00:00Z`).getTime();
      if (Number.isFinite(diffMs) && diffMs > 0)
        legTransitDays = Math.ceil(diffMs / (1000 * 60 * 60 * 24));
    }

    const role: TransportLeg['role'] =
      sortedLegs.length === 1 ? 'DIRECT' : idx === 0 ? 'FEEDER' : 'MOTHER';

    return {
      legSequence: leg.sequenceNumber || idx + 1,
      role,
      vesselName,
      imoNumber,
      voyageNumber,
      polCode: legPol.unlocode,
      polName: leg.departure?.location?.locationName || legPol.name,
      originTerminal:
        leg.departure?.location?.facility?.facilityCode ||
        'Not specified in snapshot',
      originSmdgCode: leg.departure?.location?.facility?.facilityCode,
      podCode: legPod.unlocode,
      podName: leg.arrival?.location?.locationName || legPod.name,
      destinationTerminal:
        leg.arrival?.location?.facility?.facilityCode ||
        'Not specified in snapshot',
      destinationSmdgCode: leg.arrival?.location?.facility?.facilityCode,
      etd: depParsed.formatted,
      etdTimezone: depParsed.timezone,
      eta: arrParsed.formatted,
      etaTimezone: arrParsed.timezone,
      transitDays: legTransitDays,
      modeOfTransport: leg.transport?.modeOfTransport || 'VESSEL',
      universalServiceReference: leg.transport?.universalServiceReference,
      carrierServiceCode: partner?.carrierServiceCode,
      carrierServiceName: partner?.carrierServiceName,
      operatorCarrierCode: leg.transport?.vessel?.operatorCarrierCode,
      ...(partner?.carrierImportVoyageNumber
        ? { importVoyageNumber: partner.carrierImportVoyageNumber }
        : {}),
      ...(leg.transport?.vessel?.isDummyVessel ? { isDummyVessel: true } : {}),
    };
  });

  const mainLeg =
    normalizedLegs.find((l) => l.role === 'MOTHER') ||
    normalizedLegs[normalizedLegs.length - 1];
  const feederLeg = normalizedLegs.find((l) => l.role === 'FEEDER');

  const routeEtd = parseDcsaDateTime(
    rawRoute.placeOfReceipt?.dateTime || firstLeg?.departure?.dateTime,
    rawRoute.placeOfReceipt?.date || firstLeg?.departure?.date,
    polPort.timezone
  );
  const routeEta = parseDcsaDateTime(
    rawRoute.placeOfDelivery?.dateTime || lastLeg?.arrival?.dateTime,
    rawRoute.placeOfDelivery?.date || lastLeg?.arrival?.date,
    podPort.timezone
  );

  // Transshipment calculation
  const transshipmentCount = Math.max(0, normalizedLegs.length - 1);
  let transshipmentPort: string | undefined;
  let transshipmentLocode: string | undefined;
  let transshipmentDwellHours: number | undefined;

  if (transshipmentCount > 0 && normalizedLegs.length >= 2) {
    transshipmentLocode = normalizedLegs[0].podCode;
    transshipmentPort =
      PORT_MAP[transshipmentLocode]?.name || normalizedLegs[0].podName;

    const leg1ArrIso = sortedLegs[0]?.arrival?.dateTime;
    const leg2DepIso = sortedLegs[1]?.departure?.dateTime;
    if (leg1ArrIso && leg2DepIso) {
      const diffHours = Math.round(
        (new Date(leg2DepIso).getTime() - new Date(leg1ArrIso).getTime()) /
          (1000 * 60 * 60)
      );
      if (!isNaN(diffHours) && diffHours >= 0) {
        transshipmentDwellHours = diffHours;
      }
    }
  }

  // Cut-off times normalization
  const cutOffs: CutOffMilestone[] = [];
  if (Array.isArray(rawRoute.cutOffTimes) && rawRoute.cutOffTimes.length > 0) {
    for (const co of rawRoute.cutOffTimes) {
      if (!co || !co.cutOffDateTimeCode) continue;
      const dcsaCode = co.cutOffDateTimeCode.toUpperCase();
      const meta = cutOffMeta(dcsaCode);
      const parsedCo = parseDcsaDateTime(
        co.cutOffDateTime,
        undefined,
        polPort.timezone
      );
      cutOffs.push({
        code: meta.uiCode,
        dcsaCode,
        name: meta.name,
        timestamp:
          parsedCo.formatted !== 'Not provided' ? parsedCo.formatted : undefined,
        timezone: parsedCo.timezone || undefined,
        status:
          parsedCo.formatted !== 'Not provided'
            ? 'PROVIDED_IN_SNAPSHOT'
            : 'NOT_IN_SNAPSHOT',
        standardDefinition: meta.definition,
      });
    }
  }

  if (cutOffs.length === 0) {
    cutOffs.push({
      code: 'FCL',
      dcsaCode: 'FCO',
      name: 'CY / Container Yard Cut-off',
      status: 'NOT_IN_SNAPSHOT',
      standardDefinition: 'Chưa ghi nhận trong phản hồi lịch tàu.',
    });
  }

  const solNum = rawRoute.solutionNumber ?? index + 1;
  // Stable identity from the physical routing, not `solutionNumber` (the real API
  // repeats it: [1, 2, 2]): every leg's export voyage at its POL + the UTC ETD.
  // The same response always yields the same ids; distinct voyages never collide.
  const etdInstant = Date.parse(sortedLegs[0]?.departure?.dateTime || '');
  const routingFingerprint = [
    ...sortedLegs.map(
      (leg) =>
        `${leg.transport?.servicePartners?.[0]?.carrierExportVoyageNumber || leg.transport?.vessel?.vesselIMONumber || 'NA'}_${leg.departure?.location?.UNLocationCode || 'NA'}`
    ),
    Number.isFinite(etdInstant)
      ? new Date(etdInstant).toISOString().slice(0, 16).replace(/[-:]/g, '')
      : `SOL${solNum}`,
  ].join('-');
  const id =
    rawRoute._fixtureId ||
    `HL-${polPort.unlocode}-${podPort.unlocode}-${routingFingerprint}`;
  const optionLabel =
    rawRoute._optionLabel ||
    `Option ${String.fromCharCode(65 + (index % 26))}`;

  return {
    id,
    optionLabel,
    corridorKey: `${polPort.unlocode}-${podPort.unlocode}`,
    carrierCode: "HLCU",
    carrierName: "Hapag-Lloyd",
    sourceProvider:
      sourceMode === "LIVE" ? "HAPAG_LLOYD_DCSA_LIVE" : "HAPAG_LLOYD_DEMO",
    sourceMode,
    sourceLabelVi:
      sourceMode === "LIVE"
        ? "API Trực tiếp (Hapag-Lloyd DCSA)"
        : "Dữ liệu mô phỏng (DEMO)",
    solutionNumber: solNum,
    receiptTypeAtOrigin: rawRoute.receiptTypeAtOrigin || "CY",
    deliveryTypeAtDestination: rawRoute.deliveryTypeAtDestination || "CY",
    vesselName: mainLeg.vesselName,
    voyageNumber: mainLeg.voyageNumber,
    dataSource: sourceMode === "LIVE" ? "LIVE_API" : "HISTORICAL_SNAPSHOT_DEMO",
    snapshotDate,
    pol: polPort,
    pod: podPort,
    originTerminal: normalizedLegs[0].originTerminal,
    destinationTerminal:
      normalizedLegs[normalizedLegs.length - 1].destinationTerminal,
    etd: routeEtd.formatted,
    etdTimezone: routeEtd.timezone,
    eta: routeEta.formatted,
    etaTimezone: routeEta.timezone,
    transitDays:
      typeof rawRoute.transitTime === "number" && rawRoute.transitTime > 0
        ? rawRoute.transitTime
        : normalizedLegs.length &&
            normalizedLegs.every((l) => knownTransitDays(l.transitDays))
          ? normalizedLegs.reduce((acc, l) => acc + l.transitDays!, 0)
          : undefined,
    transshipmentCount,
    transshipmentPort,
    transshipmentLocode,
    transshipmentDwellHours,
    feederVessel: feederLeg?.vesselName,
    feederVoyage: feederLeg?.voyageNumber,
    motherVessel: mainLeg.vesselName,
    motherVoyage: mainLeg.voyageNumber,
    serviceMode: mapReceiptDeliveryToServiceMode(
      rawRoute.receiptTypeAtOrigin,
      rawRoute.deliveryTypeAtDestination,
    ),
    legs: normalizedLegs,
    cutOffs,
    notes: rawRoute._notes,
  };
}

/**
 * Normalizes a DCSA `PointToPoint[]` array payload.
 * Validates each element against the DCSA v1.0.2 PointToPoint schema and distinguishes
 * valid empty array responses (`[]`) from malformed non-array or malformed route objects.
 */
export function normalizeHapagPointToPointResponse(
  payload: unknown,
  sourceMode: 'MOCK' | 'LIVE' = 'MOCK'
): {
  schedules: ScheduleOption[];
  errors: NormalizedCarrierError[];
  warnings: string[];
} {
  const errors: NormalizedCarrierError[] = [];
  const warnings: string[] = [];
  if (!Array.isArray(payload)) {
    errors.push({
      carrierCode: 'HLCU',
      carrierName: 'Hapag-Lloyd',
      category: 'API_ERROR',
      code: 'DCSA_INVALID_RESPONSE_ARRAY',
      messageVi: 'Phản hồi DCSA PointToPoint không phải mảng JSON hợp lệ.',
      technicalDetail: `Expected PointToPoint[] array, received ${typeof payload}.`,
    });
    warnings.push('Phản hồi DCSA PointToPoint không phải mảng hợp lệ.');
    return { schedules: [], errors, warnings };
  }

  const schedules: ScheduleOption[] = [];
  payload.forEach((item, idx) => {
    const normalized = normalizeHapagPointToPointRoute(
      item as DcsaPointToPoint,
      idx,
      sourceMode
    );
    if (normalized) {
      // Ids come from the routing itself; only an exact duplicate itinerary (same
      // voyages, ports, ETD) gets a deterministic occurrence suffix.
      const dup = schedules.filter((x) => x.id === normalized.id || x.id.startsWith(`${normalized.id}~`)).length;
      if (dup > 0) normalized.id = `${normalized.id}~${dup + 1}`;
      schedules.push(normalized);
    } else {
      errors.push({
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        category: 'API_ERROR',
        code: 'DCSA_MALFORMED_SCHEDULE_ITEM',
        property: `pointToPoint[${idx}]`,
        messageVi: `Bản ghi lịch tàu #${idx + 1} trong phản hồi DCSA bị thiếu cấu trúc bắt buộc (placeOfReceipt, placeOfDelivery hoặc legs).`,
        technicalDetail: `PointToPoint item at index ${idx} failed DCSA schema validation.`,
      });
      warnings.push(
        `Đã bỏ qua bản ghi lịch tàu #${idx + 1} do thiếu thông tin chặng (legs) hoặc cảng (UNLocationCode).`
      );
    }
  });

  return { schedules, errors, warnings };
}

/**
 * Normalizes a DCSA `ErrorResponse` or HTTP error payload into `NormalizedCarrierError`
 */
export function normalizeHapagDcsaError(
  errPayload: Partial<DcsaErrorResponse> | unknown,
  fallbackStatus = 500,
  secretsToMask: Array<string | undefined> = []
): NormalizedCarrierError {
  if (errPayload && typeof errPayload === 'object' && 'errors' in errPayload) {
    const dcsaErr = errPayload as DcsaErrorResponse;
    const status = dcsaErr.statusCode || fallbackStatus;
    const firstDetail = Array.isArray(dcsaErr.errors) ? dcsaErr.errors[0] : undefined;
    const codeStr = firstDetail?.errorCode
      ? String(firstDetail.errorCode)
      : `HTTP_${status}`;
    const rawDetailMsg =
      firstDetail?.errorCodeMessage ||
      dcsaErr.statusCodeMessage ||
      dcsaErr.statusCodeText ||
      'Lỗi từ DCSA Commercial Schedules API';
    const detailMsg = redactSensitiveCarrierText(rawDetailMsg, secretsToMask);

    const category =
      status === 401 || status === 403
        ? 'AUTH_ERROR'
        : status === 429
        ? 'RATE_LIMIT'
        : status >= 400 && status < 500
        ? 'VALIDATION_ERROR'
        : 'API_ERROR';

    return {
      carrierCode: 'HLCU',
      carrierName: 'Hapag-Lloyd',
      category,
      code: codeStr,
      property: firstDetail?.property,
      jsonPath: firstDetail?.jsonPath,
      httpStatus: status,
      providerCorrelationReference: dcsaErr.providerCorrelationReference,
      messageVi:
        status === 401 || status === 403
          ? `Xác thực thất bại với Hapag-Lloyd DCSA API (${status}): Kiểm tra X-IBM-Client-Id / X-IBM-Client-Secret hoặc quyền truy cập sản phẩm.`
          : status === 429
          ? `Vượt giới hạn tần suất gọi API (Rate Limit 429) từ Hapag-Lloyd DCSA API.`
          : `Hapag-Lloyd DCSA API trả về lỗi (${codeStr}): ${detailMsg}`,
      technicalDetail: detailMsg,
    };
  }

  // Non-DCSA bodies (e.g. gateway JSON, empty objects) must not render as "[object Object]".
  const rawMessage =
    errPayload instanceof Error
      ? errPayload.message
      : errPayload && typeof errPayload === 'object'
      ? String(
          (errPayload as { message?: unknown; error?: unknown }).message ||
            (errPayload as { error?: unknown }).error ||
            `HTTP ${fallbackStatus}`
        ).slice(0, 300)
      : String(errPayload || 'Unknown error');
  const message = redactSensitiveCarrierText(rawMessage, secretsToMask);
  const lower = message.toLowerCase();
  const isTimeout = lower.includes('timeout') || lower.includes('aborted');

  if (fallbackStatus === 401 || fallbackStatus === 403) {
    return {
      carrierCode: 'HLCU',
      carrierName: 'Hapag-Lloyd',
      category: 'AUTH_ERROR',
      code: `HTTP_${fallbackStatus}`,
      httpStatus: fallbackStatus,
      messageVi:
        fallbackStatus === 401
          ? 'Xác thực thất bại (HTTP 401): X-IBM-Client-Id hoặc X-IBM-Client-Secret không hợp lệ.'
          : 'Từ chối truy cập (HTTP 403): Tài khoản chưa được cấp quyền truy cập DCSA Commercial Schedules API.',
      technicalDetail: message,
    };
  }

  if (fallbackStatus === 429) {
    return {
      carrierCode: 'HLCU',
      carrierName: 'Hapag-Lloyd',
      category: 'RATE_LIMIT',
      code: 'HTTP_429',
      httpStatus: 429,
      messageVi: 'Hệ thống Hapag-Lloyd tạm thời giới hạn tần suất truy vấn (HTTP 429 Rate Limit). Vui lòng thử lại sau.',
      technicalDetail: message,
    };
  }

  return {
    carrierCode: 'HLCU',
    carrierName: 'Hapag-Lloyd',
    category: isTimeout ? 'TIMEOUT' : fallbackStatus >= 400 && fallbackStatus < 500 ? 'VALIDATION_ERROR' : 'API_ERROR',
    code: isTimeout ? 'DCSA_TIMEOUT' : `HTTP_${fallbackStatus}`,
    httpStatus: isTimeout ? 504 : fallbackStatus,
    messageVi: isTimeout
      ? 'Quá thời gian chờ phản hồi (Timeout) từ hệ thống lịch tàu Hapag-Lloyd.'
      : `Không thể truy vấn lịch tàu Hapag-Lloyd (HTTP ${fallbackStatus}): ${message}`,
    technicalDetail: message,
  };
}

/**
 * Validates and maps a NormalizedVesselScheduleQuery into DCSA v1.0.2 `DcsaVesselScheduleQueryParams`
 * Enforces the YAML rule (lines 592-628):
 * - At least one primary filter parameter must be provided (`carrierServiceCode`, `universalServiceReference`,
 *   `vesselIMONumber`, `vesselName`, `carrierVoyageNumber`, `universalVoyageReference`, `UNLocationCode`,
 *   `facilitySMDGCode`, `vesselOperatorCarrierCode`).
 * - `startDate` and `endDate` must only be used in combination with at least one primary filter parameter.
 */
export function validateAndMapHapagVesselScheduleQuery(
  query: NormalizedVesselScheduleQuery
):
  | { valid: true; params: DcsaVesselScheduleQueryParams }
  | { valid: false; error: NormalizedCarrierError } {
  const params: DcsaVesselScheduleQueryParams = {};

  if (query.carrierServiceCode?.trim()) {
    const code = query.carrierServiceCode.trim();
    if (code.length > 11) {
      return {
        valid: false,
        error: {
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          category: 'VALIDATION_ERROR',
          code: '7003',
          property: 'carrierServiceCode',
          messageVi: 'Mã tuyến dịch vụ (carrierServiceCode) không được vượt quá 11 ký tự.',
          technicalDetail: 'carrierServiceCode maxLength is 11.',
        },
      };
    }
    params.carrierServiceCode = code;
  }

  if (query.universalServiceReference?.trim()) {
    const usr = query.universalServiceReference.trim().toUpperCase();
    if (!UNIVERSAL_SERVICE_REF_REGEX.test(usr)) {
      return {
        valid: false,
        error: {
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          category: 'VALIDATION_ERROR',
          code: '7003',
          property: 'universalServiceReference',
          messageVi: `Mã tham chiếu dịch vụ DCSA (universalServiceReference="${usr}") không hợp lệ (định dạng SR12345A).`,
          technicalDetail: 'universalServiceReference must match ^SR\\d{5}[A-Z]$.',
        },
      };
    }
    params.universalServiceReference = usr;
  }

  if (query.vesselIMONumber?.trim()) {
    const imo = query.vesselIMONumber.trim();
    if (!IMO_NUMBER_REGEX.test(imo)) {
      return {
        valid: false,
        error: {
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          category: 'VALIDATION_ERROR',
          code: '7003',
          property: 'vesselIMONumber',
          messageVi: `Số IMO tàu (vesselIMONumber="${imo}") phải gồm 7 hoặc 8 chữ số.`,
          technicalDetail: 'vesselIMONumber must match ^\\d{7,8}$.',
        },
      };
    }
    params.vesselIMONumber = imo;
  }

  if (query.vesselName?.trim()) {
    const vName = query.vesselName.trim();
    if (vName.length > 50) {
      return {
        valid: false,
        error: {
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          category: 'VALIDATION_ERROR',
          code: '7003',
          property: 'vesselName',
          messageVi: 'Tên tàu (vesselName) không được vượt quá 50 ký tự.',
          technicalDetail: 'vesselName maxLength is 50.',
        },
      };
    }
    params.vesselName = vName;
  }

  if (query.carrierVoyageNumber?.trim()) {
    const voy = query.carrierVoyageNumber.trim().toUpperCase();
    if (voy.length > 50) {
      return {
        valid: false,
        error: {
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          category: 'VALIDATION_ERROR',
          code: '7003',
          property: 'carrierVoyageNumber',
          messageVi: 'Số chuyến (carrierVoyageNumber) không được vượt quá 50 ký tự.',
          technicalDetail: 'carrierVoyageNumber maxLength is 50.',
        },
      };
    }
    params.carrierVoyageNumber = voy;
  }

  if (query.universalVoyageReference?.trim()) {
    const uvr = query.universalVoyageReference.trim().toUpperCase();
    if (!UNIVERSAL_VOYAGE_REF_REGEX.test(uvr)) {
      return {
        valid: false,
        error: {
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          category: 'VALIDATION_ERROR',
          code: '7003',
          property: 'universalVoyageReference',
          messageVi: `Mã chuyến DCSA (universalVoyageReference="${uvr}") không đúng định dạng 5 ký tự (ví dụ: 2103N).`,
          technicalDetail: 'universalVoyageReference must match ^\\d{2}[0-9A-Z]{2}[NEWSR]$.',
        },
      };
    }
    params.universalVoyageReference = uvr;
  }

  if (query.UNLocationCode?.trim()) {
    const loc = query.UNLocationCode.trim().toUpperCase();
    if (!UNLOCODE_REGEX.test(loc)) {
      return {
        valid: false,
        error: {
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          category: 'VALIDATION_ERROR',
          code: '7003',
          property: 'UNLocationCode',
          messageVi: `Mã cảng UN/LOCODE ("${loc}") phải gồm 5 ký tự chuẩn.`,
          technicalDetail: 'UNLocationCode must match ^[A-Z]{2}[A-Z2-9]{3}$.',
        },
      };
    }
    params.UNLocationCode = loc;
  }

  if (query.facilitySMDGCode?.trim()) {
    const fac = query.facilitySMDGCode.trim().toUpperCase();
    if (fac.length > 6) {
      return {
        valid: false,
        error: {
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          category: 'VALIDATION_ERROR',
          code: '7003',
          property: 'facilitySMDGCode',
          messageVi: 'Mã cảng bến SMDG (facilitySMDGCode) không được vượt quá 6 ký tự.',
          technicalDetail: 'facilitySMDGCode maxLength is 6.',
        },
      };
    }
    params.facilitySMDGCode = fac;
  }

  if (query.vesselOperatorCarrierCode?.trim()) {
    params.vesselOperatorCarrierCode = query.vesselOperatorCarrierCode.trim().toUpperCase();
  }

  const hasPrimaryFilter = Boolean(
    params.carrierServiceCode ||
      params.universalServiceReference ||
      params.vesselIMONumber ||
      params.vesselName ||
      params.carrierVoyageNumber ||
      params.universalVoyageReference ||
      params.UNLocationCode ||
      params.facilitySMDGCode ||
      params.vesselOperatorCarrierCode
  );

  if (!hasPrimaryFilter) {
    return {
      valid: false,
      error: {
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        category: 'VALIDATION_ERROR',
        code: '7003',
        property: 'vesselSchedulesFilter',
        messageVi:
          'Tra cứu lịch trình tàu (/vessel-schedules) yêu cầu ít nhất một tiêu chí chính (Số IMO, Tên tàu, Mã tuyến dịch vụ, Số chuyến hoặc Mã cảng UN/LOCODE). Không thể chỉ truyền startDate/endDate.',
        technicalDetail:
          'DCSA /vessel-schedules requires at least one primary filter parameter; startDate and endDate must only be used in combination with another parameter.',
      },
    };
  }

  if (query.startDate?.trim()) {
    if (!ISO_DATE_REGEX.test(query.startDate.trim())) {
      return {
        valid: false,
        error: {
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          category: 'VALIDATION_ERROR',
          code: '7003',
          property: 'startDate',
          messageVi: `Ngày bắt đầu (startDate="${query.startDate}") phải có định dạng YYYY-MM-DD.`,
          technicalDetail: 'startDate must be an ISO date YYYY-MM-DD.',
        },
      };
    }
    params.startDate = query.startDate.trim();
  }

  if (query.endDate?.trim()) {
    if (!ISO_DATE_REGEX.test(query.endDate.trim())) {
      return {
        valid: false,
        error: {
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          category: 'VALIDATION_ERROR',
          code: '7003',
          property: 'endDate',
          messageVi: `Ngày kết thúc (endDate="${query.endDate}") phải có định dạng YYYY-MM-DD.`,
          technicalDetail: 'endDate must be an ISO date YYYY-MM-DD.',
        },
      };
    }
    params.endDate = query.endDate.trim();
  }

  if (query.limit && query.limit >= 1) {
    params.limit = Math.floor(query.limit);
  }
  if (query.cursor?.trim()) {
    params.cursor = query.cursor.trim();
  }

  return { valid: true, params };
}

/**
 * Normalizes DCSA `ServiceSchedule[]` from `GET /vessel-schedules` into `NormalizedVesselSchedule[]`.
 * Preserves missing fields as unavailable rather than inventing values.
 */
export function normalizeHapagVesselScheduleResponse(
  payload: unknown,
  sourceMode: 'MOCK' | 'LIVE' = 'MOCK'
): {
  vesselSchedules: NormalizedVesselSchedule[];
  errors: NormalizedCarrierError[];
  warnings: string[];
} {
  const errors: NormalizedCarrierError[] = [];
  const warnings: string[] = [];
  if (!Array.isArray(payload)) {
    errors.push({
      carrierCode: 'HLCU',
      carrierName: 'Hapag-Lloyd',
      category: 'API_ERROR',
      code: 'DCSA_INVALID_VESSEL_RESPONSE_ARRAY',
      messageVi: 'Phản hồi DCSA ServiceSchedule không phải mảng JSON hợp lệ.',
      technicalDetail: `Expected ServiceSchedule[] array, received ${typeof payload}.`,
    });
    warnings.push('Phản hồi DCSA ServiceSchedule không phải mảng hợp lệ.');
    return { vesselSchedules: [], errors, warnings };
  }

  const vesselSchedules: NormalizedVesselSchedule[] = [];

  payload.forEach((rawSvc, svcIdx) => {
    if (!rawSvc || typeof rawSvc !== 'object' || Array.isArray(rawSvc)) {
      errors.push({
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        category: 'API_ERROR',
        code: 'DCSA_MALFORMED_VESSEL_SCHEDULE_ITEM',
        property: `serviceSchedules[${svcIdx}]`,
        messageVi: `Bản ghi ServiceSchedule #${svcIdx + 1} không phải đối tượng hợp lệ.`,
        technicalDetail: `ServiceSchedule item at index ${svcIdx} is not an object.`,
      });
      return;
    }
    const svc = rawSvc as DcsaServiceSchedule;
    if (
      typeof svc.carrierServiceCode !== 'string' ||
      !svc.carrierServiceCode.trim() ||
      typeof svc.carrierServiceName !== 'string' ||
      !svc.carrierServiceName.trim() ||
      !Array.isArray(svc.vesselSchedules) ||
      svc.vesselSchedules.length === 0
    ) {
      errors.push({
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        category: 'API_ERROR',
        code: 'DCSA_MALFORMED_VESSEL_SCHEDULE_ITEM',
        property: `serviceSchedules[${svcIdx}]`,
        messageVi: `Bản ghi ServiceSchedule #${svcIdx + 1} thiếu trường bắt buộc (carrierServiceCode, carrierServiceName hoặc vesselSchedules).`,
        technicalDetail: `ServiceSchedule at index ${svcIdx} violates DCSA v1.0.2 required fields.`,
      });
      return;
    }

    const serviceCode = svc.carrierServiceCode.trim();
    const serviceName = svc.carrierServiceName.trim();
    const vList = svc.vesselSchedules;

    vList.forEach((vSched, vIdx) => {
      if (
        !vSched ||
        typeof vSched !== 'object' ||
        Array.isArray(vSched) ||
        typeof vSched.isDummyVessel !== 'boolean' ||
        (vSched.transportCalls !== undefined &&
          !Array.isArray(vSched.transportCalls))
      ) {
        errors.push({
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          category: 'API_ERROR',
          code: 'DCSA_MALFORMED_VESSEL_SCHEDULE_ITEM',
          property: `serviceSchedules[${svcIdx}].vesselSchedules[${vIdx}]`,
          messageVi: `Lịch tàu #${vIdx + 1} thuộc tuyến ${serviceCode} sai cấu trúc DCSA VesselSchedule.`,
          technicalDetail: `VesselSchedule item at [${svcIdx}][${vIdx}] is missing boolean isDummyVessel or has invalid transportCalls.`,
        });
        return;
      }
      const isDummy = Boolean(vSched.isDummyVessel);
      const vesselName =
        vSched.vessel?.name ||
        (isDummy ? 'Tàu dự kiến (Dummy Vessel)' : 'Chưa công bố tên tàu');
      const vesselImo = vSched.vessel?.vesselIMONumber || undefined;
      const callsRaw = Array.isArray(vSched.transportCalls)
        ? vSched.transportCalls
        : [];

      const transportCalls: NormalizedTransportCall[] = callsRaw
        .filter((tc): tc is DcsaTransportCall => Boolean(tc && typeof tc === 'object'))
        .map((tc, tcIdx) => {
          const unlocode = (tc.location?.UNLocationCode || 'UNKNW').toUpperCase();
          const portRef = PORT_MAP[unlocode];
          const locationName =
            tc.location?.locationName || portRef?.name || unlocode;
          // Directory timezone only; an unknown port's offset stays unknown.
          const tzFallback = portRef?.timezone || '';

          const timestamps = Array.isArray(tc.timestamps) ? tc.timestamps : [];
          const arriEvent =
            timestamps.find((t) => t.eventTypeCode === 'ARRI' && t.eventClassifierCode === 'ACT') ||
            timestamps.find((t) => t.eventTypeCode === 'ARRI' && t.eventClassifierCode === 'EST') ||
            timestamps.find((t) => t.eventTypeCode === 'ARRI');
          const depaEvent =
            timestamps.find((t) => t.eventTypeCode === 'DEPA' && t.eventClassifierCode === 'ACT') ||
            timestamps.find((t) => t.eventTypeCode === 'DEPA' && t.eventClassifierCode === 'EST') ||
            timestamps.find((t) => t.eventTypeCode === 'DEPA');

          const arriParsed = arriEvent
            ? parseDcsaDateTime(arriEvent.eventDateTime, undefined, tzFallback)
            : undefined;
          const depaParsed = depaEvent
            ? parseDcsaDateTime(depaEvent.eventDateTime, undefined, tzFallback)
            : undefined;

          const cutOffs: CutOffMilestone[] = [];
          if (Array.isArray(tc.cutOffTimes)) {
            for (const co of tc.cutOffTimes) {
              if (!co || !co.cutOffDateTimeCode) continue;
              const dcsaCode = co.cutOffDateTimeCode.toUpperCase();
              const meta = cutOffMeta(dcsaCode);
              const parsedCo = parseDcsaDateTime(
                co.cutOffDateTime,
                undefined,
                tzFallback
              );
              cutOffs.push({
                code: meta.uiCode,
                dcsaCode,
                name: meta.name,
                timestamp:
                  parsedCo.formatted !== 'Not provided'
                    ? parsedCo.formatted
                    : undefined,
                timezone: parsedCo.timezone || undefined,
                status:
                  parsedCo.formatted !== 'Not provided'
                    ? 'PROVIDED_IN_SNAPSHOT'
                    : 'NOT_IN_SNAPSHOT',
                standardDefinition: meta.definition,
              });
            }
          }

          return {
            transportCallReference:
              tc.transportCallReference ||
              `${serviceCode}-${vesselImo || vIdx}-${unlocode}-${tcIdx + 1}`,
            portVisitReference: tc.portVisitReference,
            unlocode,
            locationName,
            facilitySMDGCode: tc.location?.facilitySMDGCode,
            carrierImportVoyageNumber:
              tc.carrierImportVoyageNumber || 'Not provided',
            carrierExportVoyageNumber: tc.carrierExportVoyageNumber,
            universalImportVoyageReference: tc.universalImportVoyageReference,
            universalExportVoyageReference: tc.universalExportVoyageReference,
            arrivalDateTime:
              arriParsed && arriParsed.formatted !== 'Not provided'
                ? arriParsed.formatted
                : undefined,
            arrivalTimezone:
              arriParsed && arriParsed.formatted !== 'Not provided' && arriEvent?.eventDateTime?.match(/Z$|[+-]\d{2}:?\d{2}$/)
                ? arriParsed.timezone
                : undefined,
            arrivalClassifierCode: arriEvent?.eventClassifierCode,
            departureDateTime:
              depaParsed && depaParsed.formatted !== 'Not provided'
                ? depaParsed.formatted
                : undefined,
            departureTimezone:
              depaParsed && depaParsed.formatted !== 'Not provided' && depaEvent?.eventDateTime?.match(/Z$|[+-]\d{2}:?\d{2}$/)
                ? depaParsed.timezone
                : undefined,
            departureClassifierCode: depaEvent?.eventClassifierCode,
            cutOffs,
          };
        });

      // One vessel serves many voyages (pilot: 7 schedules of one IMO): key by voyage too.
      const firstVoyage =
        transportCalls[0]?.carrierExportVoyageNumber || transportCalls[0]?.carrierImportVoyageNumber;
      // Service code alone is not a voyage: vessel + first voyage + first port call.
      let vsId = `HL-VS-${serviceCode}-${vesselImo || vIdx + 1}${firstVoyage && firstVoyage !== 'Not provided' ? `-${firstVoyage}` : ''}${transportCalls[0]?.transportCallReference ? `-${transportCalls[0].transportCallReference}` : ''}`;
      const vsDup = vesselSchedules.filter((x) => x.id === vsId || x.id.startsWith(`${vsId}~`)).length;
      if (vsDup > 0) vsId = `${vsId}~${vsDup + 1}`;
      vesselSchedules.push({
        id: vsId,
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        sourceMode,
        sourceLabelVi:
          sourceMode === 'LIVE'
            ? 'API Trực tiếp (Hapag-Lloyd Vessel Schedules)'
            : 'Dữ liệu mô phỏng (DEMO · DCSA Vessel Schedules)',
        carrierServiceCode: serviceCode,
        carrierServiceName: serviceName,
        universalServiceReference: svc.universalServiceReference,
        isDummyVessel: isDummy,
        vesselName,
        vesselIMONumber: vesselImo,
        vesselFlag: vSched.vessel?.flag,
        vesselCallSign: vSched.vessel?.callSign,
        operatorCarrierCode: vSched.vessel?.operatorCarrierCode,
        transportCalls,
      });
    });
  });

  return { vesselSchedules, errors, warnings };
}

/**
 * ============================================================================
 * HAPAG-LLOYD COMMERCIAL SCHEDULES API v1.0.2 LIVE HTTP CLIENT (Backend-Only)
 * Exact paths derived from `DCSA Commercial Schedules API v1.0.2.yaml`:
 * - GET {baseUrl}/point-to-point-routes
 * - GET {baseUrl}/vessel-schedules
 * Auth headers:
 * - X-IBM-Client-Id
 * - X-IBM-Client-Secret
 * Optional header:
 * - API-Version: "1"
 * ============================================================================
 */
export interface HapagLloydSchedulesHttpConfig {
  baseUrl?: string; // Default: https://api.hlag.com/hlag/external/v1
  clientId?: string;
  clientSecret?: string;
  timeoutMs?: number; // Default: 15000ms
  apiVersionMajor?: string; // Default: '1'
  fetchImpl?: typeof fetch;
}

export interface HapagHttpCallOutcome<T> {
  ok: true;
  httpStatus: number;
  data: T;
  apiVersionHeader?: string;
  nextPageCursor?: string;
}

export interface HapagHttpCallFailure {
  ok: false;
  httpStatus?: number;
  authorizedGateway: boolean; // True if HTTP response proved credentials passed gateway (e.g. 400 validation error)
  error: NormalizedCarrierError;
}

export class HapagLloydSchedulesHttpClient {
  private readonly baseUrl: string;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly timeoutMs: number;
  private readonly apiVersionMajor: string;
  private readonly fetchImpl: typeof fetch;

  constructor(config: HapagLloydSchedulesHttpConfig = {}) {
    const rawBase = (
      config.baseUrl || HL_DCSA_SCHEDULES_PRODUCTION_SERVER_URL
    ).trim();
    this.baseUrl = rawBase.replace(/\/+$/, '');
    this.clientId = (config.clientId || '').trim();
    this.clientSecret = (config.clientSecret || '').trim();
    this.timeoutMs =
      typeof config.timeoutMs === 'number' && config.timeoutMs > 0
        ? config.timeoutMs
        : 15000;
    this.apiVersionMajor = (config.apiVersionMajor || '1').trim();
    this.fetchImpl = config.fetchImpl ?? simulationFetch;
  }

  hasCredentials(): boolean {
    return Boolean(this.clientId && this.clientSecret);
  }

  isConfigured(): boolean {
    return this.hasCredentials();
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  async fetchPointToPointRoutes(
    params: DcsaPointToPointQueryParams,
    signal?: AbortSignal
  ): Promise<HapagHttpCallOutcome<DcsaPointToPoint[]> | HapagHttpCallFailure> {
    return this.executeGet<DcsaPointToPoint[]>(
      '/point-to-point-routes',
      params as unknown as Record<string, string | number | undefined>,
      signal
    );
  }

  async fetchVesselSchedules(
    params: DcsaVesselScheduleQueryParams,
    signal?: AbortSignal
  ): Promise<HapagHttpCallOutcome<DcsaServiceSchedule[]> | HapagHttpCallFailure> {
    return this.executeGet<DcsaServiceSchedule[]>(
      '/vessel-schedules',
      params as unknown as Record<string, string | number | undefined>,
      signal
    );
  }

  private async executeGet<T>(
    endpointPath: '/point-to-point-routes' | '/vessel-schedules',
    queryParams: Record<string, string | number | undefined>,
    externalSignal?: AbortSignal
  ): Promise<HapagHttpCallOutcome<T> | HapagHttpCallFailure> {
    if (!this.hasCredentials()) {
      return {
        ok: false,
        authorizedGateway: false,
        error: {
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          category: 'AUTH_ERROR',
          code: 'SCHEDULES_CREDENTIALS_MISSING',
          messageVi:
            'Thiếu thông tin xác thực Hapag-Lloyd (X-IBM-Client-Id / X-IBM-Client-Secret) trên máy chủ cho DCSA Commercial Schedules API.',
          technicalDetail:
            'Missing HAPAG_LLOYD_CLIENT_ID or HAPAG_LLOYD_CLIENT_SECRET for live DCSA Commercial Schedules request.',
        },
      };
    }

    if (typeof this.fetchImpl !== 'function') {
      return {
        ok: false,
        authorizedGateway: false,
        error: {
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          category: 'API_ERROR',
          code: 'FETCH_UNAVAILABLE',
          messageVi: 'Môi trường máy chủ không hỗ trợ HTTP fetch.',
          technicalDetail: 'fetch implementation is unavailable.',
        },
      };
    }

    const searchParams = new URLSearchParams();
    for (const [k, v] of Object.entries(queryParams)) {
      if (v !== undefined && v !== null && String(v).trim() !== '') {
        searchParams.set(k, String(v).trim());
      }
    }

    const queryString = searchParams.toString();
    const fullUrl = `${this.baseUrl}${endpointPath}${
      queryString ? `?${queryString}` : ''
    }`;

    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(), this.timeoutMs);

    const onExternalAbort = () => timeoutController.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        clearTimeout(timer);
        return {
          ok: false,
          authorizedGateway: false,
          error: {
            carrierCode: 'HLCU',
            carrierName: 'Hapag-Lloyd',
            category: 'TIMEOUT',
            code: 'REQUEST_CANCELLED',
            messageVi: 'Yêu cầu tra cứu lịch tàu đã bị hủy.',
            technicalDetail: 'Request aborted by caller signal.',
          },
        };
      }
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    try {
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'X-IBM-Client-Id': this.clientId,
        'X-IBM-Client-Secret': this.clientSecret,
      };
      if (this.apiVersionMajor) {
        headers['API-Version'] = this.apiVersionMajor;
      }

      const response = await this.fetchImpl(fullUrl, {
        method: 'GET',
        headers,
        signal: timeoutController.signal,
      });

      const status = response.status;
      const apiVersionHeader =
        response.headers?.get('API-Version') ||
        response.headers?.get('api-version') ||
        undefined;
      const nextPageCursor =
        response.headers?.get('Next-Page-Cursor') ||
        response.headers?.get('next-page-cursor') ||
        undefined;

      const rawText = await response.text();
      let parsedBody: unknown = undefined;
      if (rawText && rawText.trim().length > 0) {
        try {
          parsedBody = JSON.parse(rawText);
        } catch {
          if (response.ok) {
            return {
              ok: false,
              httpStatus: status,
              authorizedGateway: true,
              error: {
                carrierCode: 'HLCU',
                carrierName: 'Hapag-Lloyd',
                category: 'API_ERROR',
                code: 'DCSA_MALFORMED_JSON',
                httpStatus: status,
                messageVi:
                  'Phản hồi từ Hapag-Lloyd DCSA Commercial Schedules API không đúng định dạng JSON.',
                technicalDetail: redactSensitiveCarrierText(
                  `Malformed JSON response from ${endpointPath} (HTTP ${status}).`,
                  [this.clientId, this.clientSecret]
                ),
              },
            };
          }
        }
      }

      if (!response.ok) {
        const normalizedErr = normalizeHapagDcsaError(
          parsedBody ?? rawText,
          status,
          [this.clientId, this.clientSecret]
        );
        return {
          ok: false,
          httpStatus: status,
          authorizedGateway: status !== 401 && status !== 403,
          error: normalizedErr,
        };
      }

      if (!Array.isArray(parsedBody)) {
        return {
          ok: false,
          httpStatus: status,
          authorizedGateway: true,
          error: {
            carrierCode: 'HLCU',
            carrierName: 'Hapag-Lloyd',
            category: 'API_ERROR',
            code: 'DCSA_UNEXPECTED_SCHEMA',
            httpStatus: status,
            messageVi:
              'Phản hồi từ Hapag-Lloyd DCSA API không phải danh sách lịch trình hợp lệ.',
            technicalDetail: `Expected JSON array from ${endpointPath}, received ${typeof parsedBody}.`,
          },
        };
      }

      return {
        ok: true,
        httpStatus: status,
        data: parsedBody as T,
        apiVersionHeader,
        nextPageCursor,
      };
    } catch (err: unknown) {
      const isAborted =
        timeoutController.signal.aborted ||
        (err instanceof Error &&
          (err.name === 'AbortError' ||
            err.message.toLowerCase().includes('abort') ||
            err.message.toLowerCase().includes('timeout')));

      if (isAborted) {
        return {
          ok: false,
          httpStatus: 504,
          authorizedGateway: false,
          error: {
            carrierCode: 'HLCU',
            carrierName: 'Hapag-Lloyd',
            category: 'TIMEOUT',
            code: 'DCSA_TIMEOUT',
            httpStatus: 504,
            messageVi: `Quá thời gian chờ phản hồi (${this.timeoutMs}ms) khi gọi Hapag-Lloyd DCSA Commercial Schedules API.`,
            technicalDetail: `Request timed out or aborted after ${this.timeoutMs}ms (${endpointPath}).`,
          },
        };
      }

      const safeDetail = redactSensitiveCarrierText(
        err instanceof Error ? err.message : String(err || 'Network error'),
        [this.clientId, this.clientSecret]
      );

      return {
        ok: false,
        authorizedGateway: false,
        error: {
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          category: 'API_ERROR',
          code: 'DCSA_NETWORK_ERROR',
          messageVi: `Lỗi kết nối mạng tới Hapag-Lloyd DCSA Commercial Schedules API: ${safeDetail}`,
          technicalDetail: safeDetail,
        },
      };
    } finally {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  }
}
