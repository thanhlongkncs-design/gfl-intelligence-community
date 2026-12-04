import type { SmartEmailRequest, ExtractedEmailFields } from "./types.ts";
import { describeRouteProblem, isUsablePortCode } from './ports.ts';

export const confirmationKeys = [
  "originLocode",
  "destinationLocode",
  "equipment",
  "quantity",
  "cargoWeightKg",
  "cargoWeightBasis",
  "isHazardous",
  "imoClass",
  "unNumber",
  "cargoReadyDate",
  "etdFrom",
  "etdTo",
  "latestEta",
  "commodity",
  "serviceMode",
  "maxTransshipments",
  "priority",
] as const;
export type Confirmations = Partial<
  Record<(typeof confirmationKeys)[number], boolean>
>;
export function resetChangedConfirmations(
  confirmed: Confirmations,
  previous: ExtractedEmailFields,
  next: ExtractedEmailFields,
  sourceChanged = false,
): Confirmations {
  const result = { ...confirmed };
  for (const key of confirmationKeys) {
    if (
      sourceChanged ||
      previous[key] !== next[key] ||
      (["cargoWeightKg", "cargoWeightBasis"].includes(key) &&
        previous.cargoWeightBasis !== next.cargoWeightBasis) ||
      (["isHazardous", "imoClass", "unNumber"].includes(key) &&
        (["isHazardous", "imoClass", "unNumber"] as const).some(
          (k) => previous[k] !== next[k],
        ))
    )
      result[key] = false;
  }
  // The two ports jointly identify a route. Neither can remain attested while
  // a draft temporarily gives the same origin and destination.
  if (describeRouteProblem(next.originLocode, next.destinationLocode)) {
    result.originLocode = false;
    result.destinationLocode = false;
  }
  return result;
}

/** Draft/autosave may revoke confirmations, but cannot grant a new one. */
export function confirmationsForDraft(
  previous:
    | Pick<
        RequestInput,
        "customerId" | "emailBody" | "attachmentIds" | "extracted" | "confirmations"
      >
    | undefined,
  next: Pick<
    RequestInput,
    "customerId" | "emailBody" | "attachmentIds" | "extracted" | "confirmations"
  >,
): Confirmations {
  const retained: Confirmations = {};
  for (const key of confirmationKeys)
    retained[key] = Boolean(
      previous?.confirmations[key] && next.confirmations[key],
    );
  return previous
    ? resetChangedConfirmations(
        retained,
        previous.extracted,
        next.extracted,
        previous.emailBody !== next.emailBody ||
          previous.customerId !== next.customerId ||
          JSON.stringify(previous.attachmentIds||[]) !== JSON.stringify(next.attachmentIds||[]),
      )
    : retained;
}

export function requiredRfqConfirmations(
  ext: ExtractedEmailFields,
): (typeof confirmationKeys)[number][] {
  const present = (v?:string) => Boolean(v && !/^(Not provided|Chưa cung cấp)$/i.test(v));
  return [
    "originLocode",
    "destinationLocode",
    "equipment",
    "quantity",
    ...(present(ext.cargoWeightKg) ? ["cargoWeightKg" as const] : []),
    ...(present(ext.isHazardous) || present(ext.imoClass) || present(ext.unNumber)
      ? ["isHazardous" as const]
      : []),
    ...(ext.isHazardous === "YES" && present(ext.imoClass) ? ["imoClass" as const] : []),
    ...(ext.isHazardous === "YES" && present(ext.unNumber) ? ["unNumber" as const] : []),
  ];
}

/** Review the actual displayed values; drafts may remain incomplete. No defaults. */
export function rfqReviewErrors(ext: ExtractedEmailFields): Partial<Record<keyof Confirmations, string>> {
  const errors: Partial<Record<keyof Confirmations, string>> = {};
  const has = (v?: string) => Boolean(v?.trim() && !/^(Not provided|Chưa cung cấp)$/i.test(v));
  if (!isUsablePortCode(ext.originLocode)) errors.originLocode = 'Chọn hoặc nhập mã cảng đi hợp lệ.';
  if (!isUsablePortCode(ext.destinationLocode)) errors.destinationLocode = 'Chọn hoặc nhập mã cảng đến hợp lệ.';
  if (describeRouteProblem(ext.originLocode, ext.destinationLocode)) errors.destinationLocode = 'Cảng đi và cảng đến không được trùng nhau.';
  if (!['20GP','40GP','40HC'].includes(ext.equipment)) errors.equipment = 'Chọn loại container.';
  if (!/^\d+$/.test(ext.quantity) || Number(ext.quantity) < 1 || Number(ext.quantity) > 20) errors.quantity = 'Nhập số lượng container từ 1 đến 20.';
  if (!has(ext.cargoReadyDate) && !has(ext.etdFrom)) errors.cargoReadyDate = 'Bổ sung ngày hàng sẵn sàng hoặc ETD từ.';
  for (const key of ['cargoReadyDate','etdFrom','etdTo','latestEta'] as const) {
    const v = ext[key];
    if (has(v) && (!/^\d{4}-\d{2}-\d{2}$/.test(v) || !Number.isFinite(Date.parse(v)) || new Date(v).toISOString().slice(0,10) !== v)) errors[key] = 'Nhập ngày hợp lệ.';
  }
  const from = has(ext.etdFrom) ? ext.etdFrom : ext.cargoReadyDate;
  if (!errors.etdTo && has(ext.etdTo) && has(from) && ext.etdTo < from) errors.etdTo = 'ETD đến phải bằng hoặc sau ngày đi sớm nhất.';
  if (has(ext.cargoWeightKg) && (!Number.isFinite(Number(ext.cargoWeightKg)) || Number(ext.cargoWeightKg) <= 0)) errors.cargoWeightKg = 'Nhập trọng lượng dương hoặc để trống nếu chưa rõ.';
  if ((has(ext.imoClass) || has(ext.unNumber)) && ext.isHazardous !== 'YES') errors.isHazardous = 'Đối chiếu DG với IMO/UN; không thể xác nhận thông tin mâu thuẫn.';
  if (has(ext.imoClass) && !/^(?:1(?:\.[1-6])?|2\.[1-3]|3|4\.[1-3]|5\.[12]|6\.[12]|7|8|9)$/.test(ext.imoClass!)) errors.imoClass = 'Kiểm tra IMO Class.';
  if (has(ext.unNumber) && !/^\d{4}$/.test(ext.unNumber!)) errors.unNumber = 'UN Number cần đúng 4 chữ số.';
  if (has(ext.maxTransshipments) && (!/^\d+$/.test(ext.maxTransshipments) || Number(ext.maxTransshipments) > 99)) errors.maxTransshipments = 'Nhập số lần chuyển tải từ 0 đến 99.';
  return errors;
}

/** Granted only by the explicit full-review gesture, never analysis or draft save. */
export function reviewedRfqConfirmations(ext: ExtractedEmailFields, previous: Confirmations = {}): Confirmations {
  const displayed = new Set<keyof Confirmations>([
    ...requiredRfqConfirmations(ext), 'cargoWeightBasis', 'commodity',
    'cargoReadyDate', 'etdFrom', 'etdTo', 'latestEta',
  ]);
  // Collapsed optional preferences are not newly attested by the main review.
  return Object.fromEntries(confirmationKeys.map(key => [key, Boolean(
    (displayed.has(key) || previous[key]) && ext[key]?.trim() &&
    !/^(Not provided|Chưa cung cấp|UNSPECIFIED)$/i.test(ext[key]!),
  )]));
}

/** Prices expects per-container gross weight; never assume an even split of a total. */
export function rfqPlannerWeight(
  ext: ExtractedEmailFields,
): number | undefined {
  const value = Number(ext.cargoWeightKg);
  if (!ext.cargoWeightKg || !Number.isFinite(value) || value <= 0)
    return undefined;
  if (
    ext.cargoWeightBasis !== undefined &&
    ext.cargoWeightBasis !== "PER_CONTAINER" &&
    Number(ext.quantity) !== 1
  )
    return undefined;
  return value;
}

export const VISIBILITY_ENTITY_TYPES = ['REQUEST','QUOTE','SHIPMENT','WATCH','NOTIFICATION','CARRIER_QUOTATION'] as const;
export type VisibilityEntityType = typeof VISIBILITY_ENTITY_TYPES[number];

export interface RequestInput {
  /** null = not assigned to a customer yet (assign before quoting). */
  customerId: string | null;
  contactId: string | null;
  subject: string;
  emailBody: string;
  attachmentIds?: string[];
  status: SmartEmailRequest["status"];
  extracted: ExtractedEmailFields;
  confirmations: Confirmations;
}
export interface Customer {
  id: string;
  name: string;
  notes: string;
  version: number;
  dataKind: "TEST" | "LIVE";
  fixtureOrigin: string | null;
}
export interface Contact {
  id: string;
  customerId: string;
  name: string;
  email: string;
}
export interface OperationalRequest extends SmartEmailRequest {
  customerId: string | null;
  contactId: string | null;
  version: number;
  confirmations: Confirmations;
  dataKind: "TEST" | "LIVE";
  fixtureOrigin: string | null;
  updatedAt: string;
  /** Seeded TEST RFQ shown on the MOCK demo timeline: days its dates were moved (email unchanged). */
  demoShiftDays?: number;
}

export interface QuoteCalculation {
  baseUnit: string;
  markup: string;
  sellUnit: string;
  quantity: number;
  currency: string;
  total: string;
}
export interface QuoteRevision {
  id: string;
  quote_id: string;
  revision: number;
  version: number;
  markup: string;
  notes: string;
  calculation: QuoteCalculation;
  issued_at: string | null;
  issued_by: string | null;
}
export interface QuoteEvidence {
  schedule: import("./types.ts").ScheduleOption;
  offer: import("./types.ts").DemoFreightRateOffer;
  /** Partial same-currency per-container subtotal from the source offer — not all-in. */
  baseUnit: string;
  /** Present on quotes created from B2 on; older evidence infers it from the offer. */
  equipmentType?: import("./types.ts").ContainerEquipmentType;
  quantity: number;
  currency: string;
  /** Quantified same-currency source scope; not an all-in or current-validity claim. */
  comparable: boolean;
  warning: string;
  sourceMode: "MOCK" | "LIVE";
  /** Source Offer.offerValidTo only; never the applicable sailing window. */
  validUntil?: string;
  customerName: string;
  rfqId: string | null;
  rfqVersion: number | null;
}
export interface Quotation {
  id: string;
  customer_id: string;
  search_id: string;
  data_kind: "TEST" | "LIVE";
  evidence: QuoteEvidence;
  revisions: QuoteRevision[];
  events: {
    id: string;
    created_at: string;
    action: string;
    actor?: string | null;
    snapshot: QuoteRevision;
  }[];
}
export interface QuotationSummary {
  id: string;
  customer_name: string;
  data_kind: "TEST" | "LIVE";
  revision: number;
  issued_at: string | null;
  calculation: QuoteCalculation;
}

/** Record selectors only. Operational facts are resolved by the authenticated server. */
export interface OperationalCopilotRefs {
  carrierQuotationId?: string;
  customerId?: string;
  rfqId?: string;
  rfqVersion?: number;
  searchId?: string;
  quoteRevisionId?: string;
  shipmentId?: string;
  monitorId?: string;
  observationId?: string;
  alertId?: string;
}
