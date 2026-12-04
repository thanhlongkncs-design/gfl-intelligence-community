/**
 * Which published port call is the watched sailing — and did its vessel or voyage change?
 *
 * The saved itinerary names a vessel and a voyage. If the carrier moves the sailing to another vessel
 * or renumbers its voyage, looking the ORIGINAL vessel/voyage up again finds nothing, so the change
 * could never be seen. This module re-identifies the sailing from the carrier's own evidence, with the
 * same rules as the cross-API matching (sourceMatching.ts): carrier port calls only, real vessels only,
 * the POL, the EXPORT voyage, and a departure within the same rotation window. Nothing is guessed:
 * anything short of one unambiguous call is reported as "cannot say" (the caller states a limitation),
 * never as a change.
 *
 *   exact        same vessel + same voyage at the POL            → the sailing, unchanged
 *   vessel swap  same export voyage + departure within 48 h,
 *                carrier names another (real, verifiable) vessel → the sailing, vessel changed
 *   renumbered   same real IMO + departure within 48 h,
 *                another export voyage number                    → the sailing, voyage changed
 *
 * A vessel is only "different" when both IMOs are real and differ, or neither side has an IMO and the
 * names differ. An unassigned/placeholder vessel, or an IMO on one side only, cannot prove a change.
 * Pure: no I/O.
 */
import type { NormalizedTransportCall, NormalizedVesselSchedule } from "./types.ts";
import { isUnknownVessel, realImo, stampInstant, withinRotation } from "./sourceMatching.ts";

export interface SailingBaseline {
  vesselName?: string;
  vesselIMONumber?: string;
  voyage?: string;
  polCode: string;
  baselineEtd?: string;
  baselineEtdTimezone?: string;
}

export type SailingBasis = "VESSEL_AND_VOYAGE" | "VOYAGE_OTHER_VESSEL" | "VESSEL_OTHER_VOYAGE";

export type SailingIdentity =
  | {
      status: "IDENTIFIED";
      vessel: NormalizedVesselSchedule;
      call: NormalizedTransportCall;
      vesselChanged: boolean;
      voyageChanged: boolean;
      basis: SailingBasis;
    }
  | { status: "NOT_FOUND" | "AMBIGUOUS" | "UNVERIFIABLE"; reasonVi: string };

const norm = (v?: string) => (v || "").trim().toUpperCase();

type Relation = "SAME" | "DIFFERENT" | "UNKNOWN";

/** Whether the carrier's vessel is the saved vessel: only a real IMO, or names when no IMO exists on either side, can say. */
function vesselRelation(base: SailingBaseline, v: NormalizedVesselSchedule): Relation {
  if (v.isDummyVessel || isUnknownVessel(v.vesselName, v.vesselIMONumber)) return "UNKNOWN";
  if (isUnknownVessel(base.vesselName, base.vesselIMONumber)) return "UNKNOWN";
  const a = realImo(base.vesselIMONumber);
  const b = realImo(v.vesselIMONumber);
  if (a && b) return a === b ? "SAME" : "DIFFERENT";
  const sameName = Boolean(norm(base.vesselName)) && norm(base.vesselName) === norm(v.vesselName);
  if (a || b) return sameName ? "SAME" : "UNKNOWN"; // an IMO on one side only: a rename cannot be told from a swap
  if (!norm(base.vesselName) || !norm(v.vesselName)) return "UNKNOWN";
  return sameName ? "SAME" : "DIFFERENT";
}

export function identifySailing(vessels: NormalizedVesselSchedule[], baseline: SailingBaseline): SailingIdentity {
  const polCalls = vessels.flatMap((vessel) =>
    vessel.transportCalls.filter((c) => norm(c.unlocode) === norm(baseline.polCode)).map((call) => ({ vessel, call, relation: vesselRelation(baseline, vessel) })),
  );
  const voyage = norm(baseline.voyage);

  // 1) The saved vessel on the saved voyage.
  const exact = polCalls.filter((p) => p.relation === "SAME" && (!voyage || norm(p.call.carrierExportVoyageNumber) === voyage));
  if (exact.length === 1) return { status: "IDENTIFIED", vessel: exact[0].vessel, call: exact[0].call, vesselChanged: false, voyageChanged: false, basis: "VESSEL_AND_VOYAGE" };
  if (exact.length > 1) return { status: "AMBIGUOUS", reasonVi: "Hãng trả nhiều chuyến khớp tàu/số chuyến đã lưu nên chưa xác định được chuyến đang theo dõi." };

  // 2) The saved vessel/voyage is gone: another call may be the same sailing, but only on carrier evidence.
  const etd = stampInstant(baseline.baselineEtd, baseline.baselineEtdTimezone);
  if (!Number.isFinite(etd))
    return { status: "UNVERIFIABLE", reasonVi: "Không còn thấy tàu/chuyến đã lưu và mốc ETD đã lưu thiếu múi giờ nên không thể xác định chuyến thay thế." };
  if (!voyage) return { status: "NOT_FOUND", reasonVi: "Không thấy tàu đã lưu tại cảng đi trong lịch hãng (chuyến đã lưu không có số chuyến để đối chiếu)." };
  const sameRotation = (c: NormalizedTransportCall) => withinRotation(etd, stampInstant(c.departureDateTime, c.departureTimezone));
  const candidates = polCalls.filter(
    (p) =>
      sameRotation(p.call) &&
      ((norm(p.call.carrierExportVoyageNumber) === voyage && p.relation !== "SAME") ||
        (p.relation === "SAME" && Boolean(realImo(baseline.vesselIMONumber)) && Boolean(realImo(p.vessel.vesselIMONumber)) && norm(p.call.carrierExportVoyageNumber) !== voyage)),
  );
  if (candidates.length > 1)
    return { status: "AMBIGUOUS", reasonVi: "Hãng trả nhiều chuyến có thể là chuyến đang theo dõi (cùng thời điểm khởi hành) nên chưa xác định được." };
  if (!candidates.length)
    return { status: "NOT_FOUND", reasonVi: "Không thấy tàu/chuyến đã lưu tại cảng đi trong lịch hãng, và không có chuyến nào khác xác định chắc chắn là cùng chuyến." };
  const [only] = candidates;
  if (only.relation === "UNKNOWN")
    return { status: "UNVERIFIABLE", reasonVi: "Hãng công bố chuyến này nhưng chưa chỉ định tàu hoặc không đủ IMO để xác nhận có đổi tàu." };
  return {
    status: "IDENTIFIED",
    vessel: only.vessel,
    call: only.call,
    vesselChanged: only.relation === "DIFFERENT",
    voyageChanged: norm(only.call.carrierExportVoyageNumber) !== voyage,
    basis: only.relation === "DIFFERENT" ? "VOYAGE_OTHER_VESSEL" : "VESSEL_OTHER_VOYAGE",
  };
}
