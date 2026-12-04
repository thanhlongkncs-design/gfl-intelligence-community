import type {
  AlertCategory,
  CarrierCode,
  CarrierDefinition,
  ContainerEquipmentType,
  DemoFreightRateOffer,
  MatchedScheduleRate,
  MonitoringRecord,
  OperationalAlertItem,
  PortRef,
  QuoteProductFilter,
  RecordLifecycleStatus,
  ScheduleOption,
  SmartEmailRequest,
  WatchlistEntry,
} from "./types.ts";
import {
  explicitReferenceHolds,
  matchOfferAcrossSchedules,
  matchOfferToSchedule,
  type SourceMatchResult,
} from "./sourceMatching.ts";

export const CARRIER_DIRECTORY: CarrierDefinition[] = [
  {
    code: "HLCU",
    name: "Hapag-Lloyd",
    shortName: "Hapag-Lloyd",
    sourceProvider: "HAPAG_LLOYD_DEMO",
  },
  {
    code: "MAEU",
    name: "Maersk",
    shortName: "Maersk",
    sourceProvider: "MAERSK_DEMO",
  },
  {
    code: "ONEY",
    name: "ONE (Ocean Network Express)",
    shortName: "ONE",
    sourceProvider: "ONE_DEMO",
  },
];

export const CARRIER_MAP: Record<string, CarrierDefinition> =
  CARRIER_DIRECTORY.reduce(
    (acc, c) => {
      acc[c.code] = c;
      return acc;
    },
    {} as Record<string, CarrierDefinition>,
  );

export function getCarrierDisplayName(
  carrierCode?: CarrierCode,
  carrierName?: string,
): string {
  if (carrierName && carrierName.trim()) return carrierName;
  if (carrierCode && CARRIER_MAP[carrierCode]) {
    return CARRIER_MAP[carrierCode].name;
  }
  if (carrierCode) return carrierCode;
  return "Tất cả hãng";
}

export function getCarrierBadgeMeta(
  carrierCode?: CarrierCode,
  carrierName?: string,
): {
  code: string;
  label: string;
  badgeClass: string;
  sourceLabel: string;
} {
  const code = (carrierCode || "").toUpperCase();
  if (code === "MAEU" || (carrierName || "").toLowerCase().includes("maersk")) {
    return {
      code: "MAEU",
      label: "Maersk",
      badgeClass: "bg-sky-50 text-sky-800 border-sky-200",
      sourceLabel: "MAERSK_DEMO",
    };
  }
  if (code === "HLCU" || (carrierName || "").toLowerCase().includes("hapag")) {
    return {
      code: "HLCU",
      label: "Hapag-Lloyd",
      badgeClass: "bg-orange-50/80 text-orange-800 border-orange-200",
      sourceLabel: "HAPAG_LLOYD_DEMO",
    };
  }
  if (code === "ONEY" || (carrierName || "").toLowerCase().includes("one")) {
    return {
      code: "ONEY",
      label: "ONE",
      badgeClass: "bg-rose-50 text-rose-800 border-rose-200",
      sourceLabel: "ONE_DEMO",
    };
  }
  if (code || (carrierName && carrierName.trim())) {
    return {
      code: code || "OTHER",
      label: carrierName || code,
      badgeClass: "bg-slate-100 text-slate-700 border-slate-200",
      sourceLabel: "DEMO_PROVIDER",
    };
  }
  return {
    code: "ALL",
    label: "Đa hãng tàu",
    badgeClass: "bg-slate-100 text-slate-600 border-slate-200",
    sourceLabel: "MULTI_CARRIER_DEMO",
  };
}

export const PORT_DIRECTORY: PortRef[] = [
  {
    unlocode: "VNHPH",
    name: "Hải Phòng",
    country: "Vietnam",
    timezone: "UTC+7",
    terminals: [
      "HHIT (Hateco Hai Phong International Terminal)",
      "HICT (Lach Huyen)",
      "Nam Hai Dinh Vu",
    ],
  },
  {
    unlocode: "VNSGN",
    name: "TP. Hồ Chí Minh (Cát Lái / Cái Mép)",
    country: "Vietnam",
    timezone: "UTC+7",
    terminals: [
      "Cat Lai Terminal",
      "CMIT (Cai Mep International Terminal)",
      "TCIT",
    ],
  },
  {
    unlocode: "VNDAD",
    name: "Đà Nẵng",
    country: "Vietnam",
    timezone: "UTC+7",
    terminals: ["Tien Sa Port Terminal"],
  },
  {
    unlocode: "DEHAM",
    name: "Hamburg",
    country: "Germany",
    timezone: "UTC+1",
    terminals: [
      "CTA (Container Terminal Altenwerder)",
      "CTB (Burchardkai)",
      "CTT (Tollerort)",
    ],
  },
  {
    unlocode: "NLRTM",
    name: "Rotterdam",
    country: "Netherlands",
    timezone: "UTC+1",
    terminals: [
      "ECT Delta Terminal",
      "APM Terminals Maasvlakte II",
      "Rotterdam World Gateway",
    ],
  },
  {
    unlocode: "USLAX",
    name: "Los Angeles",
    country: "United States",
    timezone: "UTC-8",
    terminals: ["APM Terminals Pier 400", "Yusen Terminals", "TraPac Terminal"],
  },
  {
    unlocode: "MYTPP",
    name: "Tanjung Pelepas",
    country: "Malaysia",
    timezone: "UTC+8",
    terminals: ["PTP Terminal"],
  },
  {
    unlocode: "SGSIN",
    name: "Singapore",
    country: "Singapore",
    timezone: "UTC+8",
    terminals: ["PSA Tuas Mega Port", "PSA Pasir Panjang"],
  },
  {
    unlocode: "CNSHA",
    name: "Shanghai",
    country: "China",
    timezone: "UTC+8",
    terminals: ["Yangshan Deepwater Port Phase IV", "Waigaoqiao"],
  },
  {
    unlocode: "BEANR",
    name: "Antwerp",
    country: "Belgium",
    timezone: "UTC+1",
    terminals: ["PSA Antwerp Noordzee Terminal", "MPET"],
  },
  // Real LIVE pilot lane (VNHPH → SAJED, 2026-11-11); terminal as returned by Schedules.
  {
    unlocode: "SAJED",
    name: "Jeddah",
    country: "Saudi Arabia",
    timezone: "UTC+3",
    terminals: ["Jeddah South Terminal"],
  },
  // Additional simulation routes; no carrier terminals are asserted.
  { unlocode: "GBFXT", name: "Felixstowe", country: "United Kingdom", timezone: "UTC", terminals: [] },
  { unlocode: "AUSYD", name: "Sydney", country: "Australia", timezone: "Australia/Sydney", terminals: [] },
  { unlocode: "USNYC", name: "New York", country: "United States", timezone: "America/New_York", terminals: [] },
  { unlocode: "HKHKG", name: "Hong Kong", country: "Hong Kong", timezone: "UTC+8", terminals: [] },

];

export const PORT_MAP: Record<string, PortRef> = PORT_DIRECTORY.reduce(
  (acc, port) => {
    acc[port.unlocode] = port;
    return acc;
  },
  {} as Record<string, PortRef>,
);

/**
 * ============================================================================
 * SMART LIFECYCLE MANAGEMENT — REUSABLE RULES & EVIDENCE ENGINE
 * ============================================================================
 */

export function getLifecycleStatusMeta(
  statusOrRecord:
    RecordLifecycleStatus | MonitoringRecord | string | undefined | null,
): {
  status: RecordLifecycleStatus;
  label: string;
  labelVi: string;
  badgeClass: string;
  dotClass: string;
  isTerminal: boolean;
} {
  const resolvedStatus: RecordLifecycleStatus =
    typeof statusOrRecord === "object" && statusOrRecord !== null
      ? statusOrRecord.lifecycleStatus ||
        (statusOrRecord.type === "ROUTE_REQUIREMENT"
          ? "SEARCHING"
          : statusOrRecord.type === "BOOKING_RECORD"
            ? "IN_TRANSIT"
            : "WATCHING")
      : (statusOrRecord as RecordLifecycleStatus) || "WATCHING";

  switch (resolvedStatus) {
    case "SEARCHING":
    case "ACTIVE_SEARCH":
      return {
        status: "SEARCHING",
        label: "Đang tìm chuyến",
        labelVi: "Đang tìm chuyến",
        badgeClass: "bg-blue-50 text-blue-700 border-blue-200",
        dotClass: "bg-blue-600",
        isTerminal: false,
      };
    case "WATCHING":
    case "SAVED_WATCH":
      return {
        status: "WATCHING",
        label: "Đang theo dõi lịch",
        labelVi: "Đang theo dõi lịch",
        badgeClass: "bg-slate-100 text-slate-700 border-slate-200",
        dotClass: "bg-teal-600",
        isTerminal: false,
      };
    case "BOOKED":
      return {
        status: "BOOKED",
        label: "Đã có booking",
        labelVi: "Đã có booking",
        badgeClass: "bg-blue-50 text-blue-700 border-blue-200",
        dotClass: "bg-blue-600",
        isTerminal: false,
      };
    case "IN_TRANSIT":
      return {
        status: "IN_TRANSIT",
        label: "Đang vận chuyển",
        labelVi: "Đang vận chuyển",
        badgeClass: "bg-indigo-50 text-indigo-700 border-indigo-200",
        dotClass: "bg-indigo-600",
        isTerminal: false,
      };
    case "ARRIVED":
      return {
        status: "ARRIVED",
        label: "Đã đến cảng",
        labelVi: "Đã đến cảng",
        badgeClass: "bg-amber-50 text-amber-800 border-amber-200",
        dotClass: "bg-amber-500",
        isTerminal: false,
      };
    case "DELIVERED":
      return {
        status: "DELIVERED",
        label: "Đã giao hàng",
        labelVi: "Đã giao hàng",
        badgeClass: "bg-teal-50 text-teal-800 border-teal-200",
        dotClass: "bg-teal-600",
        isTerminal: false,
      };
    case "COMPLETED":
      return {
        status: "COMPLETED",
        label: "Hoàn thành",
        labelVi: "Hoàn thành",
        badgeClass: "bg-emerald-50 text-emerald-700 border-emerald-200",
        dotClass: "bg-emerald-600",
        isTerminal: true,
      };
    case "CANCELLED":
      return {
        status: "CANCELLED",
        label: "Đã hủy",
        labelVi: "Đã hủy",
        badgeClass: "bg-slate-100 text-slate-600 border-slate-300",
        dotClass: "bg-slate-400",
        isTerminal: true,
      };
    case "CLOSED":
      return {
        status: "CLOSED",
        label: "Đã đóng",
        labelVi: "Đã đóng",
        badgeClass: "bg-slate-100 text-slate-600 border-slate-300",
        dotClass: "bg-slate-400",
        isTerminal: true,
      };
    default:
      return {
        status: "WATCHING",
        label: "Đang theo dõi lịch",
        labelVi: "Đang theo dõi lịch",
        badgeClass: "bg-slate-100 text-slate-700 border-slate-200",
        dotClass: "bg-teal-600",
        isTerminal: false,
      };
  }
}

/**
 * Returns true if the record is in an active lifecycle state AND not paused.
 */
export function isRecordActivelyMonitored(
  record: MonitoringRecord | undefined | null,
): boolean {
  if (!record) return false;
  if (record.activeStatus === "PAUSED" || record.activeStatus === "CLOSED") {
    return false;
  }
  if (
    record.lifecycleStatus === "COMPLETED" ||
    record.lifecycleStatus === "CANCELLED" ||
    record.lifecycleStatus === "CLOSED"
  ) {
    return false;
  }
  return true;
}

/**
 * SINGLE REUSABLE SMART ALERT APPLICABILITY RULE (Section 3)
 * Determines whether a specific alert category is applicable to a record's current lifecycle & monitoring state.
 */
export function isAlertApplicableToRecord(
  alertCategory: AlertCategory | "ETD_CHANGED",
  record: MonitoringRecord | undefined,
  options?: {
    isExistingUnresolvedException?: boolean;
    explicitlyRequestedRouteSuggestion?: boolean;
  },
): boolean {
  if (!record) return false;

  // PAUSED / CLOSED: Temporarily disable monitoring checks and new notifications without changing lifecycle status
  if (record.activeStatus === "PAUSED" || record.activeStatus === "CLOSED") {
    return false;
  }

  const status = record.lifecycleStatus;

  // COMPLETED / CANCELLED / CLOSED: Stop generating new operational schedule alerts & exclude from active monitoring
  if (status === "COMPLETED" || status === "CANCELLED" || status === "CLOSED") {
    return false;
  }

  // DELIVERED: Stop ordinary schedule-change alerts; allow user to confirm final completion
  if (status === "DELIVERED") {
    return false;
  }

  // ARRIVED: Suppress ordinary future ETA-change alerts for already completed arrival leg;
  // preserve meaningful unresolved exceptions for review
  if (status === "ARRIVED") {
    if (
      options?.isExistingUnresolvedException &&
      alertCategory === "DEADLINE_RISK"
    ) {
      return true;
    }
    return false;
  }

  // IN_TRANSIT:
  if (status === "IN_TRANSIT") {
    if (alertCategory === "ETA_CHANGED" || alertCategory === "DEADLINE_RISK") {
      return true;
    }
    if (
      alertCategory === "NEW_MATCHING_SCHEDULE" &&
      options?.explicitlyRequestedRouteSuggestion
    ) {
      return true;
    }
    return false;
  }

  // WATCHING / SAVED_WATCH / BOOKED:
  if (
    status === "WATCHING" ||
    status === "SAVED_WATCH" ||
    status === "BOOKED"
  ) {
    if (
      alertCategory === "ETA_CHANGED" ||
      alertCategory === "DEADLINE_RISK" ||
      alertCategory === "CUTOFF_UPCOMING" ||
      alertCategory === "ETD_CHANGED"
    ) {
      return true;
    }
    return false;
  }

  // SEARCHING / ACTIVE_SEARCH (Route Requirement):
  if (status === "SEARCHING" || status === "ACTIVE_SEARCH") {
    return (
      alertCategory === "NEW_MATCHING_SCHEDULE" ||
      alertCategory === "ETA_CHANGED" ||
      alertCategory === "DEADLINE_RISK"
    );
  }

  return false;
}

/**
 * Selector to check whether an existing OperationalAlertItem contributes to active operational views & Dashboard priorities.
 * Preserves historical alerts without deleting or mutating their status!
 */
export function isOperationalAlertActiveForRecord(
  alert: OperationalAlertItem,
  records: MonitoringRecord[],
): boolean {
  if (alert.status !== "OPEN") return false;
  const record = records.find((r) => r.id === alert.monitoringRecordId);
  if (!record) return false;
  return isAlertApplicableToRecord(alert.category, record, {
    isExistingUnresolvedException: alert.severity === "CRITICAL",
  });
}

/**
 * AUTOMATIC COMPLETION SUGGESTION ENGINE (Section 4)
 * Never marks a shipment COMPLETED automatically just because ETA passed, vessel arrived, or container discharged.
 * Suggests completion ONLY when structured demo evidence includes both gate-out and delivery confirmation (or DELIVERED status).
 */
export function shouldSuggestBookingCompletion(
  record: MonitoringRecord | undefined | null,
): boolean {
  if (!record) return false;
  if (record.type !== "BOOKING_RECORD") return false;
  if (
    record.lifecycleStatus === "COMPLETED" ||
    record.lifecycleStatus === "CANCELLED" ||
    record.lifecycleStatus === "CLOSED"
  ) {
    return false;
  }
  if (record.completionSuggestionDismissed) return false;

  const codes = new Set((record.simulatedEvidence || []).map((ev) => ev.code));
  const hasGateOut = codes.has("CONTAINER_GATE_OUT");
  const hasDeliveryConfirm = codes.has("DELIVERY_CONFIRMED");

  return (
    (hasGateOut && hasDeliveryConfirm) || record.lifecycleStatus === "DELIVERED"
  );
}

function formatShortViDayMonth(dateStr?: string): string {
  if (!dateStr) return "—";
  const clean = dateStr.split(" ")[0];
  const parts = clean.split("-");
  if (parts.length !== 3) return dateStr;
  return `${parts[2]}/${parts[1]}`;
}

function formatFullViDate(dateStr?: string): string {
  if (!dateStr) return "—";
  const clean = dateStr.split(" ")[0];
  const parts = clean.split("-");
  if (parts.length !== 3) return dateStr;
  return `${parts[2]}/${parts[1]}/${parts[0]}`;
}

/**
 * Helper to check if a schedule matches a ROUTE_REQUIREMENT
 */
export function doesScheduleMatchRouteRequirement(
  opt: ScheduleOption,
  req: MonitoringRecord,
): boolean {
  if (opt.pol.unlocode !== req.polCode || opt.pod.unlocode !== req.podCode) {
    return false;
  }
  if (
    req.carrierCode &&
    req.carrierCode !== "ALL" &&
    opt.carrierCode !== req.carrierCode
  ) {
    return false;
  }
  if (
    req.maxTransshipments !== undefined &&
    opt.transshipmentCount !== undefined &&
    opt.transshipmentCount > req.maxTransshipments
  ) {
    return false;
  }
  const etdDate = opt.etd.split(" ")[0];
  if (req.etdFrom && etdDate < req.etdFrom) return false;
  if (req.etdTo && etdDate > req.etdTo) return false;

  const etaDate = opt.eta.split(" ")[0];
  if (req.latestEta && etaDate > req.latestEta) return false;

  return true;
}

/**
 * REAL JAVASCRIPT SNAPSHOT COMPARISON ENGINE (WITH SMART LIFECYCLE & MULTI-CARRIER CONSISTENCY)
 * Compares Snapshot A (Previous) vs Snapshot B (Updated) across all MonitoringRecord items.
 * - Never merges bookings from different carriers even when they share vesselName, route, ETD, and ETA.
 * - Every alert references its exact monitoringRecordId, carrierCode, carrierName, and carrierBookingReference.
 */
export function runDemoSnapshotComparison(
  records: MonitoringRecord[],
  existingAlerts: OperationalAlertItem[],
  snapshotA: ScheduleOption[],
  snapshotB: ScheduleOption[],
  checkTimestampLabel: string,
): {
  updatedRecords: MonitoringRecord[];
  updatedAlerts: OperationalAlertItem[];
  detectedChangesCount: number;
  deadlineExceededCount: number;
  summaryMessage: string;
} {
  const prevById = new Map<string, ScheduleOption>();
  snapshotA.forEach((s) => prevById.set(s.id, s));

  const nextById = new Map<string, ScheduleOption>();
  snapshotB.forEach((s) => nextById.set(s.id, s));

  const existingById = new Map<string, OperationalAlertItem>();
  existingAlerts.forEach((a) => existingById.set(a.id, a));

  const generatedAlertsMap = new Map<string, OperationalAlertItem>();
  // Always preserve existing & historical alerts (never delete history!)
  existingAlerts.forEach((a) => generatedAlertsMap.set(a.id, a));
  let detectedChangesCount = 0;
  let deadlineExceededCount = 0;

  const updatedRecords = records.map((record) => {
    // 1. Skip paused or terminal/closed records
    if (!isRecordActivelyMonitored(record)) {
      return record;
    }

    // 2. If record was reopened with baseline re-established at Snapshot B, do not generate stale alerts from Snapshot A
    if (record.reopenedBaselineSnapshot === "SNAPSHOT_B") {
      return {
        ...record,
        lastCheckedAt: checkTimestampLabel,
        latestStateSummary:
          "Đã kiểm tra theo mốc đối chiếu mới · Không phát hiện biến động mới",
      };
    }

    // =========================================================================
    // CASE 1: SAVED_ITINERARY or BOOKING_RECORD COMPARISON (by stable scheduleId & carrierCode)
    // =========================================================================
    if (
      (record.type === "SAVED_ITINERARY" || record.type === "BOOKING_RECORD") &&
      record.scheduleId
    ) {
      const canEmitEtaAlert = isAlertApplicableToRecord("ETA_CHANGED", record);
      if (!canEmitEtaAlert) {
        return {
          ...record,
          lastCheckedAt: checkTimestampLabel,
        };
      }

      const prevOpt = prevById.get(record.scheduleId);
      const nextOpt = nextById.get(record.scheduleId);

      // Ensure carrier consistency: never cross-match a schedule from a different carrier
      if (
        record.carrierCode &&
        nextOpt &&
        nextOpt.carrierCode &&
        record.carrierCode !== nextOpt.carrierCode
      ) {
        return record;
      }

      if (!record.isSeededDemo && prevOpt && nextOpt) {
        const prevEtaOnly = prevOpt.eta.split(" ")[0];
        const nextEtaOnly = nextOpt.eta.split(" ")[0];
        if (prevEtaOnly === nextEtaOnly && prevOpt.etd === nextOpt.etd) {
          return {
            ...record,
            schedule: nextOpt,
            etd: nextOpt.etd,
            eta: nextOpt.eta,
            lastCheckedAt: checkTimestampLabel,
            latestStateSummary: "Không thay đổi · Đúng lịch",
          };
        }
      }

      if (prevOpt && !nextOpt) {
        return {
          ...record,
          lastCheckedAt: checkTimestampLabel,
          latestStateSummary:
            "Chưa tìm thấy chuyến trong bản cập nhật (Cần kiểm tra)",
        };
      }

      if (prevOpt && nextOpt) {
        const prevEtaDate = prevOpt.eta.split(" ")[0];
        const nextEtaDate = nextOpt.eta.split(" ")[0];
        const prevEtdDate = prevOpt.etd.split(" ")[0];
        const nextEtdDate = nextOpt.etd.split(" ")[0];

        const prevEtaMs = new Date(`${prevEtaDate}T00:00:00Z`).getTime();
        const nextEtaMs = new Date(`${nextEtaDate}T00:00:00Z`).getTime();
        const etaDiffDays = Math.round(
          (nextEtaMs - prevEtaMs) / (1000 * 60 * 60 * 24),
        );

        const isEtdChanged = prevEtdDate !== nextEtdDate;
        const canEmitEtdAlert =
          isEtdChanged && isAlertApplicableToRecord("ETD_CHANGED", record);

        if (etaDiffDays !== 0 || canEmitEtdAlert) {
          detectedChangesCount += 1;
          const deadline = record.latestEta;
          let overdueDays = 0;

          if (deadline) {
            const deadMs = new Date(`${deadline}T00:00:00Z`).getTime();
            overdueDays = Math.round(
              (nextEtaMs - deadMs) / (1000 * 60 * 60 * 24),
            );
          }

          const isCritical = Boolean(deadline && overdueDays > 0);
          if (isCritical) {
            deadlineExceededCount += 1;
          }

          const alertId = `ALT-${record.id}-ETA`;
          const prevAlert = existingById.get(alertId);
          const sign = etaDiffDays > 0 ? `+${etaDiffDays}` : `${etaDiffDays}`;
          const shortChange = `ETA ${formatShortViDayMonth(
            prevEtaDate,
          )} → ${formatShortViDayMonth(nextEtaDate)}`;

          const shortStatus = isCritical
            ? `Vượt hạn ETA ${overdueDays} ngày.`
            : deadline
              ? "Vẫn đáp ứng thời hạn."
              : `Thay đổi ETA (${sign} ngày).`;

          const resolvedCarrierCode = record.carrierCode || nextOpt.carrierCode;
          const resolvedCarrierName = getCarrierDisplayName(
            resolvedCarrierCode,
            record.carrierName || nextOpt.carrierName,
          );
          const resolvedBookingRef =
            record.carrierBookingReference || record.bookingReference;

          const detailExplanation = isCritical
            ? `So sánh Hai phiên bản lịch đã lưu: Hãng tàu ${resolvedCarrierName}${
                resolvedBookingRef ? ` (BK: ${resolvedBookingRef})` : ""
              } — tàu vận hành ${nextOpt.motherVessel} (${
                nextOpt.motherVoyage
              }) lùi ETA từ ${formatFullViDate(
                prevEtaDate,
              )} sang ${formatFullViDate(
                nextEtaDate,
              )} (${sign} ngày), vượt hạn yêu cầu của ${
                record.customerName || "khách hàng"
              } (${formatFullViDate(deadline)}) ${overdueDays} ngày.`
            : `So sánh Hai phiên bản lịch đã lưu: Hãng tàu ${resolvedCarrierName}${
                resolvedBookingRef ? ` (BK: ${resolvedBookingRef})` : ""
              } — tàu vận hành ${nextOpt.motherVessel} (${
                nextOpt.motherVoyage
              }) điều chỉnh ETA từ ${formatFullViDate(
                prevEtaDate,
              )} sang ${formatFullViDate(nextEtaDate)} (${sign} ngày).${
                deadline
                  ? ` Ngày đến mới vẫn sớm hơn ${Math.abs(
                      overdueDays,
                    )} ngày so với thời hạn yêu cầu (${formatFullViDate(
                      deadline,
                    )}).`
                  : ""
              }`;

          const prevHistory = prevAlert?.detectionHistory || [
            `Bản ghi trước: ETD ${formatShortViDayMonth(
              prevEtdDate,
            )}, ETA ${formatFullViDate(prevEtaDate)}`,
          ];
          const latestHistoryLine = `${checkTimestampLabel} — Phát hiện cập nhật: ${shortChange} (${shortStatus})`;
          const history = prevHistory.includes(latestHistoryLine)
            ? prevHistory
            : [...prevHistory, latestHistoryLine];

          const newAlert: OperationalAlertItem = {
            id: alertId,
            monitoringRecordId: record.id,
            carrierCode: resolvedCarrierCode,
            carrierName: resolvedCarrierName,
            sourceProvider: record.sourceProvider || nextOpt.sourceProvider,
            carrierBookingReference: resolvedBookingRef,
            category: isCritical ? "DEADLINE_RISK" : "ETA_CHANGED",
            severity: isCritical ? "CRITICAL" : "WARNING",
            title: isCritical
              ? `Vượt hạn ETA ${overdueDays} ngày (${nextOpt.motherVessel})`
              : `Thay đổi ETA ${sign} ngày (${nextOpt.motherVessel})`,
            shortChangeText: shortChange,
            shortStatusText: shortStatus,
            routeLabel: record.routeLabel,
            polCode: record.polCode,
            podCode: record.podCode,
            vesselName: nextOpt.motherVessel,
            voyageNumber: nextOpt.motherVoyage,
            scheduleId: nextOpt.id,
            linkedRequestId: record.referenceCode,
            customerName: record.customerName || "Đang theo dõi",
            previousEtd: prevEtdDate,
            updatedEtd: nextEtdDate,
            previousEta: prevEtaDate,
            updatedEta: nextEtaDate,
            etaChangeDays: etaDiffDays,
            customerDeadline: deadline,
            interpretation: shortStatus,
            detailExplanation,
            primaryActionLabel: isCritical
              ? "Tìm chuyến thay thế"
              : "Xem chuyến liên quan",
            primaryActionType: isCritical
              ? "VIEW_ALTERNATIVE"
              : "VIEW_SCHEDULE_OPTION",
            requiresAction: isCritical,
            reviewStatus: prevAlert ? prevAlert.reviewStatus : "UNREVIEWED",
            status: prevAlert ? prevAlert.status : "OPEN",
            detectedAt: checkTimestampLabel,
            snapshotComparisonLabel: "So sánh phiên bản lịch đã lưu",
            detectionHistory: history,
            isSeededDemo: record.isSeededDemo,
          };

          generatedAlertsMap.set(alertId, newAlert);

          return {
            ...record,
            schedule: nextOpt,
            etd: nextOpt.etd,
            eta: nextOpt.eta,
            lastCheckedAt: checkTimestampLabel,
            latestStateSummary: `${shortChange} · ${shortStatus.replace(
              /\.$/,
              "",
            )}`,
          };
        }

        // Unchanged itinerary
        return {
          ...record,
          schedule: nextOpt,
          etd: nextOpt.etd,
          eta: nextOpt.eta,
          lastCheckedAt: checkTimestampLabel,
          latestStateSummary: "Không thay đổi · Đúng lịch",
        };
      }

      return {
        ...record,
        lastCheckedAt: checkTimestampLabel,
        latestStateSummary: "Đã kiểm tra · Không có biến động mới",
      };
    }

    // =========================================================================
    // CASE 2: TYPE A — ROUTE REQUIREMENT COMPARISON
    // =========================================================================
    if (record.type === "ROUTE_REQUIREMENT") {
      if (!isAlertApplicableToRecord("NEW_MATCHING_SCHEDULE", record)) {
        return record;
      }

      const prevMatches = snapshotA.filter((opt) =>
        doesScheduleMatchRouteRequirement(opt, record),
      );
      const nextMatches = snapshotB.filter((opt) =>
        doesScheduleMatchRouteRequirement(opt, record),
      );

      const prevIds = new Set(prevMatches.map((m) => m.id));
      const newlyMatching = nextMatches.filter((m) => !prevIds.has(m.id));

      if (newlyMatching.length > 0) {
        newlyMatching.forEach((matchOpt) => {
          detectedChangesCount += 1;
          const alertId = `ALT-${record.id}-${matchOpt.id}`;
          const prevAlert = existingById.get(alertId);
          const etaDate = matchOpt.eta.split(" ")[0];
          const etdDate = matchOpt.etd.split(" ")[0];

          const shortChange = `Chuyến mới: ${matchOpt.motherVessel} (ETD ${formatShortViDayMonth(
            etdDate,
          )} → ETA ${formatShortViDayMonth(etaDate)})`;
          const shortStatus = "Phù hợp điều kiện theo dõi tuyến.";

          const prevHistory = prevAlert?.detectionHistory || [
            "Bản ghi trước: 0 lịch tàu phù hợp",
          ];
          const latestLine = `${checkTimestampLabel} — Phát hiện lịch tàu mới ${matchOpt.motherVessel} (${matchOpt.motherVoyage}) đáp ứng điều kiện`;
          const history = prevHistory.includes(latestLine)
            ? prevHistory
            : [...prevHistory, latestLine];

          const newAlert: OperationalAlertItem = {
            id: alertId,
            monitoringRecordId: record.id,
            carrierCode: matchOpt.carrierCode,
            carrierName: matchOpt.carrierName,
            sourceProvider: matchOpt.sourceProvider,
            category: "NEW_MATCHING_SCHEDULE",
            severity: "INFO",
            title: `Lịch tàu mới phù hợp: ${matchOpt.motherVessel}`,
            shortChangeText: shortChange,
            shortStatusText: shortStatus,
            routeLabel: record.routeLabel,
            polCode: record.polCode,
            podCode: record.podCode,
            vesselName: matchOpt.motherVessel,
            voyageNumber: matchOpt.motherVoyage,
            scheduleId: matchOpt.id,
            linkedRequestId: record.referenceCode,
            customerName: record.customerName || "Theo dõi tuyến",
            updatedEtd: etdDate,
            updatedEta: etaDate,
            customerDeadline: record.latestEta,
            interpretation: shortStatus,
            detailExplanation: `So sánh Hai phiên bản lịch đã lưu: Phát hiện phương án mới của ${
              matchOpt.carrierName
            } — tàu ${matchOpt.motherVessel} (${matchOpt.motherVoyage}) trên tuyến ${
              record.routeLabel
            }, khởi hành ngày ${formatFullViDate(
              etdDate,
            )}, dự kiến đến ngày ${formatFullViDate(etaDate)} (${
              matchOpt.transitDays
            } ngày, ${matchOpt.transshipmentCount} lần chuyển tải)${
              record.latestEta
                ? `, đáp ứng hạn ETA trước ${formatFullViDate(record.latestEta)}.`
                : "."
            }`,
            primaryActionLabel: "Xem chuyến liên quan",
            primaryActionType: "VIEW_SCHEDULE_OPTION",
            requiresAction: false,
            reviewStatus: prevAlert ? prevAlert.reviewStatus : "UNREVIEWED",
            status: prevAlert ? prevAlert.status : "OPEN",
            detectedAt: checkTimestampLabel,
            snapshotComparisonLabel: "So sánh phiên bản lịch đã lưu",
            detectionHistory: history,
            isSeededDemo: record.isSeededDemo,
          };

          generatedAlertsMap.set(alertId, newAlert);
        });

        return {
          ...record,
          lastCheckedAt: checkTimestampLabel,
          latestStateSummary: `Phát hiện ${newlyMatching.length} lịch tàu mới phù hợp (${newlyMatching[0].motherVessel})`,
        };
      }

      if (nextMatches.length > 0) {
        return {
          ...record,
          lastCheckedAt: checkTimestampLabel,
          latestStateSummary: `Có ${nextMatches.length} chuyến phù hợp · Không có thay đổi mới`,
        };
      }

      return {
        ...record,
        lastCheckedAt: checkTimestampLabel,
        latestStateSummary: "Đã kiểm tra · Chưa có lịch tàu phù hợp",
      };
    }

    return record;
  });

  const severityOrder: Record<OperationalAlertItem["severity"], number> = {
    CRITICAL: 1,
    WARNING: 2,
    INFO: 3,
  };

  const updatedAlerts = Array.from(generatedAlertsMap.values()).sort(
    (a, b) => severityOrder[a.severity] - severityOrder[b.severity],
  );

  const summaryMessage =
    detectedChangesCount > 0
      ? `Phát hiện ${detectedChangesCount} thay đổi áp dụng cho các mục đang theo dõi, trong đó ${deadlineExceededCount} trường hợp vượt hạn ETA.`
      : "Không phát hiện thay đổi mới áp dụng cho các mục đang hoạt động.";

  return {
    updatedRecords,
    updatedAlerts,
    detectedChangesCount,
    deadlineExceededCount,
    summaryMessage,
  };
}

/**
 * STRICT DATA MATCHING RULE FOR FREIGHT RATES
 * Only associates a price with an itinerary when a proven reference or verifiable leg match exists,
 * AND carrier identity and sourceMode match (`MOCK` vs `LIVE` are never cross-attached):
 * 1. Explicit `scheduleId` link (`EXACT_REFERENCE`) OR deterministic `Offer.legs` match (`VERIFIED_LEG_MATCH`)
 * 2. Strict `sourceMode` match (`MOCK` offer never attaches to `LIVE` schedule and vice versa)
 * 3. Explicit `carrierCode` match (never associates a price from one carrier with another carrier's itinerary)
 * 4. Origin & Destination match
 * 5. Receipt/delivery haulage terms match
 * 6. Equipment type & Container quantity match
 * 7. Applicable departure date within offer validity window
 * 8. Offer product preference matches ('ALL' | 'QUICK_QUOTES' | 'QUICK_QUOTES_SPOT')
 */
export function matchApplicableRateForSchedule(
  schedule: ScheduleOption,
  criteria: {
    equipmentType?: ContainerEquipmentType;
    containerQuantity?: number;
    quoteProductFilter?: QuoteProductFilter;
  },
  offers: DemoFreightRateOffer[] = [],
  /** All schedules on screen: a leg-matched offer that also matches another one is ambiguous and not linked. */
  candidateSchedules?: ScheduleOption[],
  now: number = Date.now(),
): MatchedScheduleRate | null {
  if (!schedule || !schedule.id || !schedule.id.trim()) {
    return null;
  }

  const eqType: ContainerEquipmentType = criteria.equipmentType || "40HC";
  const qty = criteria.containerQuantity;
  if (!Number.isInteger(qty) || !qty || qty < 1) return null;
  const prodFilter: QuoteProductFilter = criteria.quoteProductFilter || "ALL";
  const etdDateOnly = schedule.etd.split(/[ T]/)[0];
  const scheduleMode = schedule.sourceMode || "MOCK";

  let matchConfidence: "EXACT_REFERENCE" | "VERIFIED_LEG_MATCH" =
    "EXACT_REFERENCE";
  let matchEvidence: SourceMatchResult | undefined;

  // Stable within each validity/product bucket: carrier order, never cheapest wins.
  const expired = (offer: DemoFreightRateOffer) => {
    const end = Date.parse(offer.offerValidTo || "");
    return Number.isFinite(end) && end <= now;
  };
  const ordered = [...offers].sort((a, b) =>
    Number(expired(a)) - Number(expired(b)) ||
    (prodFilter === "ALL" ? Number(a.productType === "QUICK_QUOTES_SPOT") - Number(b.productType === "QUICK_QUOTES_SPOT") : 0)
  );
  const matchedOffer = ordered.find((offer) => {
    // 1. Strict sourceMode separation: never attach a MOCK quote to a LIVE schedule or vice versa
    const offerMode = offer.sourceMode || "MOCK";
    if (offerMode !== scheduleMode) {
      return false;
    }

    // 2. Strict carrier identity match (never mix rates across carriers)
    if (offer.carrierCode !== schedule.carrierCode) return false;

    // 3. Origin and destination check
    if (
      offer.polCode !== schedule.pol.unlocode ||
      offer.podCode !== schedule.pod.unlocode
    ) {
      return false;
    }

    // 3b. Haulage / receipt & delivery mode check when specified on both
    if (
      offer.receiptTypeAtOrigin &&
      schedule.receiptTypeAtOrigin &&
      offer.receiptTypeAtOrigin !== schedule.receiptTypeAtOrigin
    ) {
      return false;
    }
    if (
      offer.deliveryTypeAtDestination &&
      schedule.deliveryTypeAtDestination &&
      offer.deliveryTypeAtDestination !== schedule.deliveryTypeAtDestination
    ) {
      return false;
    }

    // 4. Offer product preference check
    if (prodFilter !== "ALL" && offer.productType !== prodFilter) {
      return false;
    }

    // 5. Applicable departure / validity window check
    if (etdDateOnly < offer.validFrom || etdDateOnly > offer.validTo) {
      return false;
    }

    // 6. Quantity check
    if (qty < offer.minQuantity || qty > offer.maxQuantity) {
      return false;
    }

    // 7. Equipment type check
    if (!offer.equipmentRates[eqType]) {
      return false;
    }

    // 8. Verifiable link check: either explicit `scheduleId` reference OR deterministic `Offer.legs` match
    if (offer.scheduleId?.trim() && explicitReferenceHolds(offer, schedule)) {
      matchConfidence = "EXACT_REFERENCE";
      return true;
    }

    // No reference, or one that does not hold for any candidate: evidence only.
    const referenceHolds =
      Boolean(offer.scheduleId?.trim()) &&
      (candidateSchedules || [schedule]).some((c) => explicitReferenceHolds(offer, c));
    if (!referenceHolds) {
      const evidence =
        candidateSchedules && candidateSchedules.length > 1
          ? matchOfferAcrossSchedules(offer, candidateSchedules)
          : matchOfferToSchedule(offer, schedule);
      if (evidence.status === "MATCHED" && evidence.scheduleId === schedule.id) {
        matchConfidence = "VERIFIED_LEG_MATCH";
        matchEvidence = evidence;
        return true;
      }
    }

    return false;
  });

  if (!matchedOffer) return null;

  const breakdown = matchedOffer.equipmentRates[eqType]!;
  const resolvedCurrency = breakdown.currency || matchedOffer.currency;
  return {
    offer: matchedOffer,
    breakdown,
    carrierCode: matchedOffer.carrierCode,
    carrierName: matchedOffer.carrierName,
    equipmentType: eqType,
    quantity: qty,
    unitPrice: breakdown.comparableUnitRate,
    totalEstimatedPrice: breakdown.comparableUnitRate * qty,
    currency: resolvedCurrency,
    isDirectlyComparable:
      matchedOffer.isCompleteComparable &&
      (breakdown.isCompleteComparable ?? true) &&
      resolvedCurrency === "USD" &&
      matchedOffer.currency === "USD",
    incomparabilityReason:
      breakdown.incomparabilityReason || matchedOffer.incomparabilityReason,
    matchConfidence,
    ...(matchEvidence ? { matchEvidence } : {}),
  };
}

/**
 * Returns valid freight rate offers for the active route/criteria that do NOT have a proven
 * schedule match in `schedules`, so the UI can display schedules and unmatched price offers
 * independently without guessing or hiding valid carrier offers.
 */
export function getUnmatchedOffersForRoute(
  schedules: ScheduleOption[],
  offers: DemoFreightRateOffer[],
  criteria: {
    pol?: string;
    pod?: string;
    equipmentType?: ContainerEquipmentType;
    containerQuantity?: number;
    quoteProductFilter?: QuoteProductFilter;
  },
): DemoFreightRateOffer[] {
  const eqType: ContainerEquipmentType = criteria.equipmentType || "40HC";
  const qty = criteria.containerQuantity;
  if (!Number.isInteger(qty) || !qty || qty < 1) return [];
  const prodFilter: QuoteProductFilter = criteria.quoteProductFilter || "ALL";

  const matchedOfferIds = new Set<string>();
  // With both products requested, a routing can carry a QQ and a Spot offer: both are matched.
  const products: QuoteProductFilter[] =
    prodFilter === "ALL" ? ["ALL", "QUICK_QUOTES", "QUICK_QUOTES_SPOT"] : [prodFilter];
  for (const s of schedules) {
    for (const quoteProductFilter of products) {
      const matched = matchApplicableRateForSchedule(s, { ...criteria, quoteProductFilter }, offers, schedules);
      if (matched) matchedOfferIds.add(matched.offer.id);
    }
  }

  return offers.filter((offer) => {
    if (matchedOfferIds.has(offer.id)) return false;
    if (criteria.pol && offer.polCode !== criteria.pol) return false;
    if (criteria.pod && offer.podCode !== criteria.pod) return false;
    if (prodFilter !== "ALL" && offer.productType !== prodFilter) return false;
    if (qty < offer.minQuantity || qty > offer.maxQuantity) return false;
    if (!offer.equipmentRates[eqType]) return false;
    return true;
  });
}
