import { simulationFetch } from "../simulationTransport.ts";
import type {
  ContainerEquipmentType,
  DemoFreightRateOffer,
  EquipmentRateBreakdown,
  FreightChargeLine,
  NormalizedOfferLeg,
  NormalizedQuotationResult,
  NormalizedValueAddedService,
  OfferDepartureAvailability,
  QuoteProductType,
} from '../../shared/types.ts';
import {
  HL_SUPPORTED_ISO_EQUIPMENT_CODES,
  ISO_TO_UI_EQUIPMENT_MAP,
  type NormalizedCarrierError,
  type NormalizedQuotationCreateRequest,
  type NormalizedRateSearchRequest,
  redactSensitiveCarrierText,
  UI_TO_ISO_EQUIPMENT_MAP,
  PRICES_MIN_DEPARTURE_LEAD_DAYS,
  PRICES_MAX_CONTAINER_QUANTITY,
  PRICES_ALLOWED_DG_IMO_CLASSES,
  isProhibitedPricesImoClass,
  resolvePricesDgRequestMode,
} from '../../shared/carrierCore.ts';
import { routingKeyOf } from '../../shared/offerPricePresentation.ts';

/**
 * ============================================================================
 * HAPAG-LLOYD PRICES API v2.1.4 CONTRACT TYPES
 * Technical Source of Truth: `Prices API-v2.1.4.yaml`
 * ============================================================================
 */

/** Exact server URLs declared in `Prices API-v2.1.4.yaml` (lines 384-386) */
export const HL_PRICES_PRODUCTION_SERVER_URL =
  'https://api.hlag.com/hlag/external/v2/quotation-booking-engine/external';
export const HL_PRICES_PORTAL_MOCK_SERVER_URL =
  'https://mock.api-portal.hlag.com/v2/quotation-booking-engine/external';


/** 5-character UN/LOCODE string (`#/components/schemas/Locode`, pattern `^[a-z,A-Z,0-9]{5}$`) */
export type HlLocode = string;

/** Request location object (`#/components/schemas/Location`, required: `['locode']`) */
export interface HlLocation {
  locode: HlLocode;
}

/**
 * Documented ISO Container Type Group codes in `Prices API-v2.1.4.yaml` (lines 97-131 & 1327-1332)
 */
export type HlEquipmentSizeType =
  | '22GP'
  | '42GP'
  | '45GP'
  | '22RT'
  | '45RT'
  | '22PC'
  | '42PC'
  | '45PC'
  | '22UT'
  | '25UT'
  | '42UT'
  | '45UT'
  | '45UP'
  | '22KL'
  | '22TG'
  | '22TN'
  | '22TD'
  | string;

/**
 * Exact `UnitOfMeasure` enum from `Prices API-v2.1.4.yaml` (lines 1433-1452)
 */
export type HlUnitOfMeasure =
  | 'BL'
  | 'CUBIC_METER'
  | 'CONTAINER'
  | 'DAY'
  | 'FREIGHT_FREE'
  | 'FREIGHT_TONS'
  | 'HOUR'
  | 'KILOGRAM'
  | 'POUND_US'
  | 'LITRE'
  | 'PERCENT'
  | 'SHORT_TON'
  | 'METRIC_TON'
  | 'TON'
  | 'UNIT';

export const HL_UNIT_OF_MEASURE_VALUES = new Set<string>([
  'BL',
  'CUBIC_METER',
  'CONTAINER',
  'DAY',
  'FREIGHT_FREE',
  'FREIGHT_TONS',
  'HOUR',
  'KILOGRAM',
  'POUND_US',
  'LITRE',
  'PERCENT',
  'SHORT_TON',
  'METRIC_TON',
  'TON',
  'UNIT',
]);

/**
 * Exact `ErrorReason` schema enum (lines 726-747) + documented OpenAPI markdown table compatibility aliases
 * (`OPTIMIZED_ROUTINGS` on line 220 and `NO_OFFERS_FOUND_FOR_ROUTE` on line 250).
 */
export type HlErrorReason =
  | 'MISSING_INFORMATION'
  | 'RESTRICTIONS'
  | 'CAN_NOT_BE_OFFERED'
  | 'USER_UNKNOWN'
  | 'MISSING_PERMISSIONS'
  | 'TECHNICAL_ERROR'
  | 'JONES_ACT'
  | 'OPTIMIZED_ROUTING'
  | 'OPTIMIZED_ROUTINGS' // Documented OpenAPI description table compatibility alias
  | 'INLAND_UNAVAILABLE'
  | 'CAPACITY'
  | 'INLAND_RESTRICTIONS'
  | 'DANGEROUS_GOODS_RESTRICTION'
  | 'COMMODITY_PROHIBITED_FOR_REEFER_AND_SPOT'
  | 'IN_GAUGE_PROHIBITED'
  | 'QQS_CAN_NOT_BE_OFFERED_FOR_LIGHT_USER'
  | 'SOC_PROHIBITED_FOR_SPOT'
  | 'NO_ROUTE_FOR_EQUIPMENT'
  | 'NO_OFFERS_FOUND_FOR_ROUTE' // Documented OpenAPI description table compatibility alias
  | 'DEPARTURE_DATE_TO_EARLY';

export type HlRequestModeOfTransport =
  | 'VESSEL'
  | 'TRUCK'
  | 'RAIL'
  | 'WATERWAY'
  | 'COMBINED_RAIL'
  | 'COMBINED_WATERWAY';

export type HlModeOfTransport =
  | 'VESSEL'
  | 'TRUCK'
  | 'RAIL'
  | 'WATERWAY'
  | 'COMBINED_RAIL'
  | 'COMBINED_WATERWAY'
  | 'INLAND_TR_CR_CW'
  | 'OVERLAND_TR_CR';

export interface HlRequestedEquipment {
  requestedEquipmentSizeType: HlEquipmentSizeType;
  requestedEquipmentUnits: number; // integer 1..20
  isNonOperatingReefer: boolean;
  shippersOwnedContainer: boolean;
}

/**
 * `#/components/schemas/RequestCommodity` (lines 1362-1396)
 * Note: `commodityTypeGroupNumber` and `cargoGrossWeight` are `type: integer` in the YAML schema.
 */
export interface HlCommodityRequest {
  commodityTypeGroup?: string; // Default 'FAK'
  commodityTypeGroupNumber?: number; // integer
  cargoGrossWeight: number; // integer
  cargoGrossWeightUnit: 'LBS' | 'KG';
  isHazardous?: boolean;
  imoClass?: string;
  unNumber?: string;
}

/**
 * Prices v2 commodity contract: `commodityTypeGroup` and `commodityTypeGroupNumber`
 * are sent TOGETHER or not at all (a lone field is rejected by the carrier with
 * HTTP 400). Omitting both lets the carrier apply its documented default (FAK), so
 * "FAK" without a carrier-issued number is treated as that default, not as a value
 * to send. Any other group needs its carrier-issued number; none is ever invented.
 */
export function resolveCommodityFields(
  group: string | undefined,
  number: number | undefined,
):
  | { ok: true; fields: Pick<HlCommodityRequest, 'commodityTypeGroup' | 'commodityTypeGroupNumber'> }
  | { ok: false; code: 'PRICES_COMMODITY_GROUP_NUMBER_REQUIRED' | 'PRICES_COMMODITY_GROUP_REQUIRED'; property: string } {
  const name = group?.trim().toUpperCase() || undefined;
  if (name !== undefined && number !== undefined)
    return { ok: true, fields: { commodityTypeGroup: name, commodityTypeGroupNumber: number } };
  if (name === undefined && number === undefined) return { ok: true, fields: {} };
  if (name === 'FAK') return { ok: true, fields: {} };
  return name === undefined
    ? { ok: false, code: 'PRICES_COMMODITY_GROUP_REQUIRED', property: 'commodity.commodityTypeGroup' }
    : { ok: false, code: 'PRICES_COMMODITY_GROUP_NUMBER_REQUIRED', property: 'commodity.commodityTypeGroupNumber' };
}

/**
 * `#/components/schemas/OfferCommodity` (lines 1397-1411)
 * Required in schema: `commodityTypeGroup`, `commodityTypeGroupNumber` (integer)
 */
export interface HlOfferCommodity {
  commodityTypeGroup: string;
  commodityTypeGroupNumber: number;
  name?: string;
  description?: string;
  /** Compatibility fields if echoed from request */
  cargoGrossWeight?: number;
  cargoGrossWeightUnit?: 'LBS' | 'KG';
}

/**
 * `#/components/schemas/DangerousGoods` (lines 1343-1361)
 */
export interface HlDangerousGoods {
  isHazardous: boolean;
  imoClass: string;
  unNumber: string;
}

export interface HlOfferRequest {
  placeOfReceipt: HlLocation;
  placeOfDelivery: HlLocation;
  portOfLoading?: HlLocation;
  portOfDischarge?: HlLocation;
  exportMot?: HlRequestModeOfTransport;
  importMot?: HlRequestModeOfTransport;
  requestedEquipment: HlRequestedEquipment;
  commodity: HlCommodityRequest;
  receiptTypeAtOrigin: 'CY' | 'SD';
  deliveryTypeAtDestination: 'CY' | 'SD';
  earliestDepartureDate: string; // format: date (YYYY-MM-DD) or compatibility ISO date-time from YAML example
  latestArrivalDate?: string; // format: date (YYYY-MM-DD)
  productIdentifiers: ('QUICK_QUOTES' | 'QUICK_QUOTES_SPOT')[];
  customerIdentifier: string; // email
}

export interface HlBaseRate {
  chargeCode: string;
  chargeText: string;
}

/**
 * `#/components/schemas/Rate` (lines 1020-1120)
 */
export interface HlRate {
  chargeTypeCode: string; // e.g., 'SEA', 'MFR', 'ETS', 'CSF', 'THD'
  chargeTypeShortDescription?: string;
  currency?: string;
  unitOfMeasure?: HlUnitOfMeasure | string;
  amount?: number;
  subjectToGri?: boolean;
  /** `QuotationRateIncluded`: Flags whether charge is ALREADY included into lump sum */
  included: boolean;
  /** `QuotationRateChargeable`: Flags whether charge is chargeable */
  chargeable: boolean;
  graduatedLowValue?: number;
  graduatedHighValue?: number;
  graduatedCalculationRule?: 'ONE' | 'TWO' | 'THREE' | 'FOUR' | 'FIVE' | 'SIX' | 'SEVEN';
  graduatedUnitOfMeasure?: 'CBM' | 'CTR' | 'KMT' | 'SMI' | 'TON';
  graduatedUnitOfMeasureType?: 'DISTANCE' | 'QUANTITY' | 'VOLUME' | 'WEIGHT';
  modeOfTransport?: HlModeOfTransport;
  carrierServiceName?: string;
  exclusiveRate?: boolean;
  motDirectionIndicator?: 'LOCAL' | 'PRE' | 'POST';
  reeferOperationMode?: 'OPERATIVE' | 'NON_OPERATIVE' | 'NOT_RELEVANT';
  baseCharges?: HlBaseRate[];
  locationProposal?:
    | 'BASE_PORT_FROM'
    | 'BASE_PORT_TO'
    | 'MAIN_CARRIAGE'
    | 'ON_CARRIAGE'
    | 'PC_CARRIAGE';
  seaFreightIndicator: boolean;
  rateBaseType: 'CONTAINER' | 'CARGO_ITEM' | 'DOCUMENT';
  chargeTypeClass?: number;
  chargeTypeSequenceInClass?: number;
  graduatedLowerUpperUom?: 'CUBIC_METER' | 'CONTAINER' | 'KMT' | 'SMI' | 'TON';
  dangerousGoodsStatus?: string;
  invoiceItemGroup?: number;
  pcIndicator?: 'PREPAID' | 'COLLECT';
  baseAmount?: number;
  shippingInstructionReceival?: 'NON_ELECTRONICALLY' | 'ELECTRONICALLY';
}

/**
 * `#/components/schemas/ValueAddedService` (lines 1607-1648)
 * Matches the actual YAML schema: `vasId`, `productConfiguratorVasId`, `vasGroup`,
 * `vasCode`, `name`, `description`, `vasRates` (`Rate[]`), `included`, `freetimeDays`.
 */
export interface HlValueAddedService {
  vasId?: string;
  productConfiguratorVasId?: string;
  vasGroup?: string;
  vasCode?: string;
  name?: string;
  description?: string;
  vasRates?: Array<HlRate | Partial<HlRate>>;
  included?: boolean;
  freetimeDays?: number;
  /** Optional backward-compatibility fields */
  vasDescription?: string;
  isCombinable?: boolean;
  isMultipackage?: boolean;
}

export interface HlOfferEquipment {
  requestedEquipment?: HlRequestedEquipment;
  /** Schema defines `DangerousGoods` object; array also supported as compatibility case */
  dangerousGoods?: HlDangerousGoods | Array<Partial<HlDangerousGoods>>;
  commodity?: HlOfferCommodity;
  cancellationFeeAmount?: number;
  cancellationFeeCurrency?: string;
  cancellationFeeUoM?: HlUnitOfMeasure | string;
  noShowFeeAmount?: number;
  noShowFeeCurrency?: string;
  noShowFeeUoM?: HlUnitOfMeasure | string;
  compensationFeeAmount?: number;
  compensationFeeCurrency?: string;
  compensationFeeUoM?: HlUnitOfMeasure | string;
  rates?: HlRate[];
  valueAddedServices?: HlValueAddedService[];
  errorReason?: HlErrorReason;
}

/**
 * `#/components/schemas/Intermodal` & `#/components/schemas/Ocean` (lines 921-998)
 * Includes documented OpenAPI compatibility for `UnLocationLocation` (`UNLocationCode` in required vs `unLocationCode` in properties)
 * and `AddressLocation` (`Address` in required vs `address` in properties).
 */
export interface HlOfferLegLocation {
  locationName?: string;
  unLocationCode?: HlLocode;
  UNLocationCode?: HlLocode;
  facilityCode?: string;
  facilityCodeListProvider?: 'BIC' | 'SMDG';
  address?: Record<string, unknown>;
  Address?: Record<string, unknown>;
}

export interface HlOfferLeg {
  modeOfTransport?: HlModeOfTransport;
  departureLocation: HlOfferLegLocation | HlLocode;
  departureDateTime: string;
  arrivalLocation: HlOfferLegLocation | HlLocode;
  arrivalDateTime: string;
  vesselName?: string;
  vesselYearBuilt?: number;
  vesselCallSign?: string;
  vesselFlag?: string;
  vesselImoNumber?: string;
  carrierServiceName?: string;
  scheduleVoyageNumber?: string;
}

/**
 * `#/components/schemas/Offer` (lines 748-878)
 * Notice: In the YAML schema, `Offer.placeOfReceipt`, `Offer.placeOfDelivery`, `Offer.portOfLoading`,
 * and `Offer.portOfDischarge` reference `#/components/schemas/Locode` (`string`), whereas `OfferRequest`
 * references `#/components/schemas/Location` (`{ locode: string }`).
 * Additionally, `Offer.required` lists `offeredEquipment` while `Offer.properties` defines `equipments`.
 * Both are preserved as explicit OpenAPI compatibility cases.
 */
export interface HlOffer {
  /** Optional internal link to ScheduleOption.id ONLY when a proven schedule reference exists */
  _scheduleId?: string;
  _offerId?: string;
  _isCompleteComparable?: boolean;
  _incomparabilityReason?: string;
  carrierOfferRequestReference?: string;
  productIdentifier?: 'QUICK_QUOTES' | 'QUICK_QUOTES_SPOT';
  placeOfReceipt: HlLocode | HlLocation;
  placeOfReceiptDate?: string;
  placeOfDelivery: HlLocode | HlLocation;
  placeOfDeliveryDateTime?: string;
  portOfLoading?: HlLocode | HlLocation;
  portOfLoadingDateTime?: string;
  portOfDischarge?: HlLocode | HlLocation;
  portOfDischargeDateTime?: string;
  receiptTypeAtOrigin: 'CY' | 'SD';
  deliveryTypeAtDestination: 'CY' | 'SD';
  isOriginLocationExchangedWithTwinCity?: boolean;
  isDestinationLocationExchangedWithTwinCity?: boolean;
  transitTime?: number;
  cutOffDateTime?: string;
  documentationClosureDateTime?: string;
  verifiedGrossMassDateTime?: string;
  offerValidTo?: string;
  termsAndConditions?: string[];
  legs?: HlOfferLeg[];
  /** Defined in `Offer.properties.equipments` (YAML line 860) */
  equipments?: HlOfferEquipment[];
  /** Documented OpenAPI v2.1.4 inconsistency compatibility: listed in `Offer.required` (YAML line 754) */
  offeredEquipment?: HlOfferEquipment[];
  errorReason?: HlErrorReason;
  potentialQuotationValidFrom?: string;
  potentialQuotationValidTo?: string;
  potentialQuotationExpiryDate?: string;
}

export interface HlOfferResponse {
  carrierPriceRequestReference: string;
  request?: HlOfferRequest;
  offers: HlOffer[];
  overarchingErrorReason?: HlErrorReason;
}

/**
 * `#/components/schemas/Problem` (lines 1585-1606)
 * Required in YAML: `status`, `title`. Includes `globalTransactionId`.
 */
export interface HlProblemResponse {
  type?: string;
  title?: string;
  status?: number;
  detail?: string;
  globalTransactionId?: string;
  /** Compatibility fallback for standard RFC7807 `instance` */
  instance?: string;
}

/** Prices API v2.1.4 SelectedServices identifies carrier routings, not equipment. */
export interface HlQuotationSelectedService {
  offerRoutingId: string;
}

export interface HlQuotationSelectedValueAddedService {
  vasId: string;
  services?: HlQuotationSelectedService[];
}

/** Prices API v2.1.4 QuotationFromOfferRequest wire shape. */
export interface HlQuotationFromOfferRequest {
  offerId: string;
  customerIdentifier: string;
  receivingEmail?: string;
  selectedServices?: HlQuotationSelectedService[];
  selectedValueAddedServices?: HlQuotationSelectedValueAddedService[];
}

/**
 * `#/components/schemas/QuotationFromOfferResponse` (lines 655-673)
 */
export interface HlQuotationFromOfferResponse {
  quotationNumber: string;
  validFrom: string;
  validTo: string;
  expiryDate?: string;
}

const HL_ERROR_REASON_VI: Record<HlErrorReason, string> = {
  MISSING_INFORMATION: 'Thiếu thông tin bắt buộc trong yêu cầu báo giá.',
  RESTRICTIONS: 'Tuyến hoặc loại hàng bị hạn chế khai thác trên kênh tự động.',
  CAN_NOT_BE_OFFERED: 'Không thể chào giá tự động cho yêu cầu này.',
  USER_UNKNOWN: 'Tài khoản khách hàng (customerIdentifier) chưa được đăng ký trên hệ thống Hapag-Lloyd.',
  MISSING_PERMISSIONS: 'Tài khoản chưa được cấp quyền truy cập sản phẩm báo giá này.',
  TECHNICAL_ERROR: 'Lỗi kỹ thuật từ hệ thống định giá Hapag-Lloyd.',
  JONES_ACT: 'Vi phạm quy định đạo luật hàng hải Jones Act (Hoa Kỳ).',
  OPTIMIZED_ROUTING: 'Hệ thống yêu cầu điều chỉnh cảng chuyển tải tối ưu hơn.',
  OPTIMIZED_ROUTINGS: 'Hệ thống yêu cầu điều chỉnh cảng chuyển tải tối ưu hơn.',
  INLAND_UNAVAILABLE: 'Chưa hỗ trợ chặng vận chuyển nội địa (Inland) tự động cho điểm này.',
  CAPACITY: 'Hết chỗ (Capacity/Allocation) cho loại container hoặc chuyến tàu yêu cầu.',
  INLAND_RESTRICTIONS: 'Hạn chế tải trọng hoặc tuyến nội địa tại điểm nhận/giao.',
  DANGEROUS_GOODS_RESTRICTION: 'Hàng nguy hiểm (DG) trên tuyến này cần kiểm duyệt thủ công.',
  COMMODITY_PROHIBITED_FOR_REEFER_AND_SPOT: 'Nhóm hàng hóa này không áp dụng cho container lạnh hoặc Quick Quotes Spot.',
  IN_GAUGE_PROHIBITED: 'Hàng quá khổ (In-gauge/OOG) không hỗ trợ báo giá tức thời.',
  QQS_CAN_NOT_BE_OFFERED_FOR_LIGHT_USER: 'Tài khoản Light User không đủ điều kiện nhận báo giá Quick Quotes Spot.',
  SOC_PROHIBITED_FOR_SPOT: 'Container thuộc sở hữu chủ hàng (SOC) không áp dụng cho Quick Quotes Spot.',
  NO_ROUTE_FOR_EQUIPMENT: 'Không tìm thấy lịch trình phù hợp cho loại container yêu cầu.',
  NO_OFFERS_FOUND_FOR_ROUTE: 'Không tìm thấy báo giá khả dụng cho tuyến đường yêu cầu.',
  DEPARTURE_DATE_TO_EARLY: 'Hãng không chào giá chuyến này vì ngày khởi hành trước hoặc quá sát ngày khởi hành sớm nhất đã yêu cầu.',
};

const UNLOCODE_5_REGEX = /^[A-Za-z0-9]{5}$/;
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATETIME_PREFIX_REGEX = /^\d{4}-\d{2}-\d{2}T/;
const ISO_CURRENCY_3_REGEX = /^[A-Z]{3}$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UN_NUMBER_4_DIGITS_REGEX = /^\d{4}$/;

/**
 * Extracts a 5-character uppercase UN/LOCODE from either a YAML `Locode` string
 * or a compatibility `Location` object (`{ locode: string }`).
 */
export function extractOfferLocode(
  loc?: HlLocode | HlLocation | unknown
): string | undefined {
  if (typeof loc === 'string' && loc.trim().length > 0) {
    return loc.trim().toUpperCase();
  }
  if (
    loc &&
    typeof loc === 'object' &&
    'locode' in loc &&
    typeof (loc as HlLocation).locode === 'string' &&
    (loc as HlLocation).locode.trim().length > 0
  ) {
    return (loc as HlLocation).locode.trim().toUpperCase();
  }
  return undefined;
}

/**
 * Extracts a 5-character uppercase UN/LOCODE from an `Offer.legs` departure/arrival location
 * (`Locode` string or `UnLocationLocation` with `unLocationCode` / `UNLocationCode`).
 */
export function extractOfferLegLocode(
  loc?: HlOfferLegLocation | HlLocode | unknown
): string | undefined {
  if (typeof loc === 'string' && loc.trim().length > 0) {
    return loc.trim().toUpperCase();
  }
  if (loc && typeof loc === 'object') {
    const obj = loc as HlOfferLegLocation;
    const candidate = obj.unLocationCode || obj.UNLocationCode;
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim().toUpperCase();
    }
  }
  return undefined;
}

/**
 * Normalizes a YAML `date` (`YYYY-MM-DD`) or `date-time` (`YYYY-MM-DDTHH:mm:ss.sssZ`) into `YYYY-MM-DD`.
 */
function normalizeOfferDateToYmd(rawDate?: string): string | undefined {
  if (!rawDate || typeof rawDate !== 'string') return undefined;
  const trimmed = rawDate.trim();
  if (ISO_DATE_REGEX.test(trimmed)) return trimmed;
  if (ISO_DATETIME_PREFIX_REGEX.test(trimmed)) return trimmed.slice(0, 10);
  return undefined;
}

/**
 * Validates and maps a NormalizedRateSearchRequest into a strict Hapag-Lloyd `HlOfferRequest`.
 * When `options?.strictLiveMode === true`:
 * - Rejects demo placeholder emails (`contact-17@example.test` or `*.demo`) and missing `customerIdentifier`.
 * - Rejects missing `cargoGrossWeight` instead of substituting a demo default (`18000`).
 * - Validates `latestArrivalDate` window (not before `earliestDepartureDate`, max 42 days / 6 weeks per YAML line 342).
 * - Validates Dangerous Goods in the three FAQ modes (flag only / IMO class / UN number; optional 4-digit `unNumber`, enumerated `imoClass`), rejecting prohibited IMO classes `1`, `6.2`, `7` per YAML line 318.
 * - Validates `shippersOwnedContainer: true` against `QUICK_QUOTES_SPOT` (`SOC_PROHIBITED_FOR_SPOT` per YAML line 209 & 320).
 */
export function buildAndValidateHapagOfferRequest(
  req: NormalizedRateSearchRequest,
  options?: { strictLiveMode?: boolean; referenceToday?: string }
):
  | { valid: true; payload: HlOfferRequest }
  | { valid: false; error: NormalizedCarrierError } {
  const strictLiveMode = Boolean(options?.strictLiveMode);
  const pol = (req.placeOfReceipt || '').trim().toUpperCase();
  const pod = (req.placeOfDelivery || '').trim().toUpperCase();

  if (!UNLOCODE_5_REGEX.test(pol)) {
    return {
      valid: false,
      error: {
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        category: 'VALIDATION_ERROR',
        code: 'PRICES_INVALID_PLACE_OF_RECEIPT',
        property: 'placeOfReceipt.locode',
        messageVi: `Mã điểm nhận hàng (placeOfReceipt="${req.placeOfReceipt || ''}") phải gồm 5 ký tự UN/LOCODE.`,
        technicalDetail: 'placeOfReceipt.locode must match ^[a-z,A-Z,0-9]{5}$.',
      },
    };
  }

  if (!UNLOCODE_5_REGEX.test(pod)) {
    return {
      valid: false,
      error: {
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        category: 'VALIDATION_ERROR',
        code: 'PRICES_INVALID_PLACE_OF_DELIVERY',
        property: 'placeOfDelivery.locode',
        messageVi: `Mã điểm giao hàng (placeOfDelivery="${req.placeOfDelivery || ''}") phải gồm 5 ký tự UN/LOCODE.`,
        technicalDetail: 'placeOfDelivery.locode must match ^[a-z,A-Z,0-9]{5}$.',
      },
    };
  }

  if (req.portOfLoading && !UNLOCODE_5_REGEX.test(req.portOfLoading.trim())) {
    return {
      valid: false,
      error: {
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        category: 'VALIDATION_ERROR',
        code: 'PRICES_INVALID_PORT_OF_LOADING',
        property: 'portOfLoading.locode',
        messageVi: `Mã cảng xếp hàng (portOfLoading="${req.portOfLoading}") phải gồm 5 ký tự UN/LOCODE.`,
        technicalDetail: 'portOfLoading.locode must match ^[a-z,A-Z,0-9]{5}$.',
      },
    };
  }

  if (req.portOfDischarge && !UNLOCODE_5_REGEX.test(req.portOfDischarge.trim())) {
    return {
      valid: false,
      error: {
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        category: 'VALIDATION_ERROR',
        code: 'PRICES_INVALID_PORT_OF_DISCHARGE',
        property: 'portOfDischarge.locode',
        messageVi: `Mã cảng dỡ hàng (portOfDischarge="${req.portOfDischarge}") phải gồm 5 ký tự UN/LOCODE.`,
        technicalDetail: 'portOfDischarge.locode must match ^[a-z,A-Z,0-9]{5}$.',
      },
    };
  }

  // Validate equipment code strictly — never silently convert unknown/unsupported equipment to 45GP
  let resolvedIsoEquip: string | undefined;
  if (req.isoEquipmentSizeType !== undefined && req.isoEquipmentSizeType !== '') {
    const candidateIso = req.isoEquipmentSizeType.trim().toUpperCase();
    if (!HL_SUPPORTED_ISO_EQUIPMENT_CODES.has(candidateIso)) {
      return {
        valid: false,
        error: {
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          category: 'VALIDATION_ERROR',
          code: 'PRICES_UNSUPPORTED_EQUIPMENT_CODE',
          property: 'requestedEquipment.requestedEquipmentSizeType',
          messageVi: `Mã loại container ISO "${req.isoEquipmentSizeType}" không nằm trong danh mục hỗ trợ của Hapag-Lloyd Prices API v2.1.4.`,
          technicalDetail: `Unsupported requestedEquipmentSizeType="${req.isoEquipmentSizeType}". Allowed codes: ${Array.from(
            HL_SUPPORTED_ISO_EQUIPMENT_CODES
          ).join(', ')}.`,
        },
      };
    }
    resolvedIsoEquip = candidateIso;
  } else {
    const rawEqType = (req.equipmentType || '').trim().toUpperCase();
    const mappedIso =
      UI_TO_ISO_EQUIPMENT_MAP[rawEqType as ContainerEquipmentType] ||
      (HL_SUPPORTED_ISO_EQUIPMENT_CODES.has(rawEqType) ? rawEqType : undefined);
    if (!mappedIso) {
      return {
        valid: false,
        error: {
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          category: 'VALIDATION_ERROR',
          code: 'PRICES_UNSUPPORTED_EQUIPMENT_CODE',
          property: 'requestedEquipment.requestedEquipmentSizeType',
          messageVi: `Loại container "${req.equipmentType}" không được hỗ trợ hoặc không hợp lệ theo chuẩn ISO của Hapag-Lloyd Prices API.`,
          technicalDetail: `Unsupported equipmentType="${req.equipmentType}".`,
        },
      };
    }
    resolvedIsoEquip = mappedIso;
  }

  if (strictLiveMode && (req.quantity === undefined || req.quantity === null)) {
    return {
      valid: false,
      error: {
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        category: 'VALIDATION_ERROR',
        code: 'PRICES_MISSING_LIVE_CONTAINER_QUANTITY',
        property: 'requestedEquipment.requestedEquipmentUnits',
        messageVi:
          'Chế độ LIVE yêu cầu nhập số lượng container thực tế (1–20), không sử dụng giá trị giả định của DEMO.',
        technicalDetail:
          'requestedEquipmentUnits is strictly required in LIVE mode (no demo default allowed).',
      },
    };
  }

  const units = Number(req.quantity);
  if (!Number.isInteger(units) || units < 1 || units > PRICES_MAX_CONTAINER_QUANTITY) {
    return {
      valid: false,
      error: {
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        category: 'VALIDATION_ERROR',
        code: 'PRICES_INVALID_EQUIPMENT_UNITS',
        property: 'requestedEquipment.requestedEquipmentUnits',
        messageVi: `Số lượng container (${req.quantity}) vượt ngoài phạm vi cho phép của Prices API (1 đến 20 container).`,
        technicalDetail: 'requestedEquipmentUnits must be an integer between 1 and 20.',
      },
    };
  }

  const normalizedDepartureDate = normalizeOfferDateToYmd(req.earliestDepartureDate);
  if (!normalizedDepartureDate) {
    return {
      valid: false,
      error: {
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        category: 'VALIDATION_ERROR',
        code: 'PRICES_INVALID_DEPARTURE_DATE',
        property: 'earliestDepartureDate',
        messageVi: `Ngày khởi hành sớm nhất (${req.earliestDepartureDate || ''}) không đúng định dạng YYYY-MM-DD.`,
        technicalDetail: 'earliestDepartureDate must be a valid ISO date YYYY-MM-DD.',
      },
    };
  }

  if (strictLiveMode) {
    const todayYmd =
      options?.referenceToday || new Date().toISOString().slice(0, 10);
    if (
      normalizedDepartureDate < todayYmd
    ) {
      return {
        valid: false,
        error: {
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          category: 'VALIDATION_ERROR',
          code: 'PRICES_HISTORICAL_OR_DEMO_DATE_IN_LIVE',
          property: 'earliestDepartureDate',
          messageVi: `Chế độ LIVE không cho phép sử dụng ngày mặc định của bộ dữ liệu DEMO hoặc ngày trong quá khứ (earliestDepartureDate="${normalizedDepartureDate}"). Vui lòng chọn ngày khởi hành hiện tại hoặc tương lai (>= ${todayYmd}).`,
          technicalDetail: `Historical or demo default earliestDepartureDate (${normalizedDepartureDate}) rejected in strictLiveMode (today=${todayYmd}).`,
        },
      };
    }
    // Spec: earliestDepartureDate must be >= today + 4 days, otherwise Hapag-Lloyd
    // silently substitutes "request time + 4 days" and quotes a date the user never chose.
    const minDeparture = new Date(
      Date.parse(`${todayYmd}T00:00:00Z`) +
        PRICES_MIN_DEPARTURE_LEAD_DAYS * 86_400_000
    )
      .toISOString()
      .slice(0, 10);
    if (normalizedDepartureDate < minDeparture) {
      return {
        valid: false,
        error: {
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          category: 'VALIDATION_ERROR',
          code: 'PRICES_DEPARTURE_TOO_SOON',
          property: 'earliestDepartureDate',
          messageVi: `Prices API yêu cầu ngày khởi hành sớm nhất cách hôm nay ít nhất ${PRICES_MIN_DEPARTURE_LEAD_DAYS} ngày (từ ${minDeparture}). Nếu gửi sớm hơn, Hapag-Lloyd sẽ tự đổi ngày nên báo giá không còn đúng yêu cầu.`,
          technicalDetail: `earliestDepartureDate ${normalizedDepartureDate} < today+${PRICES_MIN_DEPARTURE_LEAD_DAYS} (${minDeparture}).`,
        },
      };
    }
  }

  let normalizedLatestArrivalDate: string | undefined;
  if (req.latestArrivalDate !== undefined && req.latestArrivalDate !== '') {
    normalizedLatestArrivalDate = normalizeOfferDateToYmd(req.latestArrivalDate);
    if (!normalizedLatestArrivalDate) {
      return {
        valid: false,
        error: {
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          category: 'VALIDATION_ERROR',
          code: 'PRICES_INVALID_LATEST_ARRIVAL_DATE',
          property: 'latestArrivalDate',
          messageVi: `Ngày đến muộn nhất (${req.latestArrivalDate}) không đúng định dạng YYYY-MM-DD.`,
          technicalDetail: 'latestArrivalDate must be a valid ISO date YYYY-MM-DD.',
        },
      };
    }

    const depMs = Date.parse(`${normalizedDepartureDate}T00:00:00Z`);
    const arrMs = Date.parse(`${normalizedLatestArrivalDate}T00:00:00Z`);
    if (arrMs < depMs) {
      return {
        valid: false,
        error: {
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          category: 'VALIDATION_ERROR',
          code: 'PRICES_ARRIVAL_BEFORE_DEPARTURE',
          property: 'latestArrivalDate',
          messageVi: 'Ngày đến muộn nhất (latestArrivalDate) không được trước ngày khởi hành sớm nhất (earliestDepartureDate).',
          technicalDetail: 'latestArrivalDate must be >= earliestDepartureDate.',
        },
      };
    }

    const diffDays = (arrMs - depMs) / (1000 * 60 * 60 * 24);
    if (diffDays > 42) {
      return {
        valid: false,
        error: {
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          category: 'VALIDATION_ERROR',
          code: 'PRICES_DATE_WINDOW_EXCEEDED',
          property: 'latestArrivalDate',
          messageVi: 'Khoảng cách giữa ngày khởi hành sớm nhất và ngày đến muộn nhất không được vượt quá 6 tuần (42 ngày) theo quy định Prices API.',
          technicalDetail: 'latestArrivalDate can be up to 6 weeks (42 days) after earliestDepartureDate per Prices API v2.1.4.',
        },
      };
    }
  }

  // In strictLiveMode, never use default cargoGrossWeight = 18000 when missing
  if (
    strictLiveMode &&
    (req.cargoGrossWeight === undefined || req.cargoGrossWeight === null)
  ) {
    return {
      valid: false,
      error: {
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        category: 'VALIDATION_ERROR',
        code: 'PRICES_MISSING_LIVE_CARGO_WEIGHT',
        property: 'commodity.cargoGrossWeight',
        messageVi: 'Chế độ LIVE yêu cầu nhập trọng lượng hàng hóa thực tế (cargoGrossWeight > 0), không sử dụng giá trị giả định.',
        technicalDetail: 'commodity.cargoGrossWeight is strictly required in LIVE mode (no demo default allowed).',
      },
    };
  }

  const weight = strictLiveMode ? req.cargoGrossWeight : (req.cargoGrossWeight ?? 18000);
  if (typeof weight !== 'number' || !Number.isFinite(weight) || weight <= 0) {
    return {
      valid: false,
      error: {
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        category: 'VALIDATION_ERROR',
        code: 'PRICES_INVALID_CARGO_WEIGHT',
        property: 'commodity.cargoGrossWeight',
        messageVi: 'Trọng lượng hàng hóa (cargoGrossWeight) phải lớn hơn 0.',
        technicalDetail: 'commodity.cargoGrossWeight must be an integer > 0.',
      },
    };
  }

  if (
    req.commodityTypeGroupNumber !== undefined &&
    (!Number.isInteger(req.commodityTypeGroupNumber) ||
      req.commodityTypeGroupNumber < 0)
  ) {
    return {
      valid: false,
      error: {
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        category: 'VALIDATION_ERROR',
        code: 'PRICES_INVALID_COMMODITY_GROUP_NUMBER',
        property: 'commodity.commodityTypeGroupNumber',
        messageVi: 'Mã số nhóm hàng hóa (commodityTypeGroupNumber) phải là số nguyên.',
        technicalDetail: 'commodity.commodityTypeGroupNumber must be an integer.',
      },
    };
  }

  const commodity = resolveCommodityFields(req.commodityTypeGroup, req.commodityTypeGroupNumber);
  if (!commodity.ok) {
    return {
      valid: false,
      error: {
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        category: 'VALIDATION_ERROR',
        code: commodity.code,
        property: commodity.property,
        messageVi:
          commodity.code === 'PRICES_COMMODITY_GROUP_NUMBER_REQUIRED'
            ? `Nhóm hàng "${req.commodityTypeGroup}" cần mã số nhóm do Hapag-Lloyd cấp (commodityTypeGroupNumber). Chọn FAK hoặc bổ sung mã số trước khi tra giá.`
            : 'Có mã số nhóm hàng nhưng thiếu tên nhóm (commodityTypeGroup). Hai trường phải đi cùng nhau.',
        technicalDetail:
          'commodityTypeGroup and commodityTypeGroupNumber must be sent together or both omitted; no default is invented.',
      },
    };
  }

  // Dangerous Goods per Prices API v2.1.4 FAQ (line 313-318) and RequestCommodity
  // (imoClass/unNumber optional): flag only → default DGP, IMO class → most
  // restrictive DGP, UN number → DGP for that UN. Final DGP is set at booking.
  if (req.isHazardous) {
    const imo = (req.imoClass || '').trim();
    const un = (req.unNumber || '').trim();
    if (un && !UN_NUMBER_4_DIGITS_REGEX.test(un)) {
      return {
        valid: false,
        error: {
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          category: 'VALIDATION_ERROR',
          code: 'PRICES_INVALID_UN_NUMBER',
          property: 'commodity.unNumber',
          messageVi: `Mã UN Number ("${un}") phải gồm đúng 4 chữ số theo chuẩn Liên Hợp Quốc (ví dụ: 1263, 1993).`,
          technicalDetail: 'unNumber must be a 4-digit UN number.',
        },
      };
    }
    if (imo && isProhibitedPricesImoClass(imo)) {
      return {
        valid: false,
        error: {
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          category: 'BUSINESS_RESTRICTION',
          code: 'DANGEROUS_GOODS_RESTRICTION',
          property: 'commodity.imoClass',
          messageVi: `Nhóm hàng nguy hiểm IMO Class "${imo}" (nhóm 1, 6.2, 7) bị cấm chào giá tự động qua Hapag-Lloyd Prices API.`,
          technicalDetail: `DG IMO class "${imo}" is prohibited per Prices API v2.1.4 (classes 1, 6.2 and 7 are prohibited).`,
        },
      };
    }
    if (imo && !(PRICES_ALLOWED_DG_IMO_CLASSES as readonly string[]).includes(imo)) {
      return {
        valid: false,
        error: {
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          category: 'VALIDATION_ERROR',
          code: 'PRICES_INVALID_IMO_CLASS',
          property: 'commodity.imoClass',
          messageVi: `IMO Class "${imo}" không nằm trong danh sách nhóm được chào giá (${PRICES_ALLOWED_DG_IMO_CLASSES.join(', ')}).`,
          technicalDetail: 'imoClass must be one of the enumerated quotable IMDG classes.',
        },
      };
    }
  } else if ((req.imoClass || '').trim() || (req.unNumber || '').trim()) {
    return {
      valid: false,
      error: {
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        category: 'VALIDATION_ERROR',
        code: 'PRICES_DG_DETAILS_WITHOUT_FLAG',
        property: 'commodity.isHazardous',
        messageVi: 'Đã nhập IMO/UN nhưng chưa đánh dấu hàng nguy hiểm (DG).',
        technicalDetail: 'imoClass/unNumber require isHazardous=true.',
      },
    };
  }

  const productIds: ('QUICK_QUOTES' | 'QUICK_QUOTES_SPOT')[] =
    Array.isArray(req.productIdentifiers) && req.productIdentifiers.length > 0
      ? req.productIdentifiers
      : ['QUICK_QUOTES', 'QUICK_QUOTES_SPOT'];

  // Per YAML lines 209 & 320: Shipper Owned Container (SOC) is prohibited for QUICK_QUOTES_SPOT
  if (
    req.shippersOwnedContainer &&
    productIds.length === 1 &&
    productIds[0] === 'QUICK_QUOTES_SPOT'
  ) {
    return {
      valid: false,
      error: {
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        category: 'BUSINESS_RESTRICTION',
        code: 'SOC_PROHIBITED_FOR_SPOT',
        property: 'requestedEquipment.shippersOwnedContainer',
        messageVi: HL_ERROR_REASON_VI.SOC_PROHIBITED_FOR_SPOT,
        technicalDetail: 'shippersOwnedContainer=true is prohibited for QUICK_QUOTES_SPOT per Prices API v2.1.4.',
      },
    };
  }

  const rawCustomerIdentifier = (req.customerIdentifier || '').trim();
  if (strictLiveMode) {
    if (
      !rawCustomerIdentifier ||
      rawCustomerIdentifier.toLowerCase() === 'contact-17@example.test' ||
      rawCustomerIdentifier.toLowerCase().endsWith('.demo') ||
      !EMAIL_REGEX.test(rawCustomerIdentifier)
    ) {
      return {
        valid: false,
        error: {
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          category: 'VALIDATION_ERROR',
          code: 'PRICES_MISSING_LIVE_CUSTOMER_IDENTIFIER',
          property: 'customerIdentifier',
          messageVi:
            'Chưa cấu hình tài khoản báo giá Hapag-Lloyd trên máy chủ. Vui lòng liên hệ quản trị viên.',
          technicalDetail:
            'Valid non-demo customerIdentifier email is strictly required in LIVE mode.',
        },
      };
    }
  } else if (rawCustomerIdentifier && !EMAIL_REGEX.test(rawCustomerIdentifier)) {
    return {
      valid: false,
      error: {
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        category: 'VALIDATION_ERROR',
        code: 'PRICES_INVALID_CUSTOMER_IDENTIFIER',
        property: 'customerIdentifier',
        messageVi: `Định dạng email tài khoản khách hàng (customerIdentifier="${rawCustomerIdentifier}") không hợp lệ.`,
        technicalDetail: 'customerIdentifier must be a valid email address.',
      },
    };
  }

  const resolvedCustomerIdentifier = rawCustomerIdentifier;

  const payload: HlOfferRequest = {
    placeOfReceipt: { locode: pol },
    placeOfDelivery: { locode: pod },
    ...(req.portOfLoading
      ? { portOfLoading: { locode: req.portOfLoading.trim().toUpperCase() } }
      : {}),
    ...(req.portOfDischarge
      ? { portOfDischarge: { locode: req.portOfDischarge.trim().toUpperCase() } }
      : {}),
    requestedEquipment: {
      requestedEquipmentSizeType: resolvedIsoEquip,
      requestedEquipmentUnits: units,
      isNonOperatingReefer: Boolean(req.isNonOperatingReefer),
      shippersOwnedContainer: Boolean(req.shippersOwnedContainer),
    },
    commodity: {
      ...commodity.fields,
      cargoGrossWeight: Math.round(weight),
      cargoGrossWeightUnit: req.cargoGrossWeightUnit || 'KG',
      ...(req.isHazardous !== undefined ? { isHazardous: req.isHazardous } : {}),
      ...(req.isHazardous && req.imoClass?.trim() ? { imoClass: req.imoClass.trim() } : {}),
      ...(req.isHazardous && req.unNumber?.trim() ? { unNumber: req.unNumber.trim() } : {}),
    },
    receiptTypeAtOrigin: req.receiptTypeAtOrigin || 'CY',
    deliveryTypeAtDestination: req.deliveryTypeAtDestination || 'CY',
    earliestDepartureDate: normalizedDepartureDate,
    ...(normalizedLatestArrivalDate
      ? { latestArrivalDate: normalizedLatestArrivalDate }
      : {}),
    productIdentifiers: productIds,
    customerIdentifier: resolvedCustomerIdentifier,
  };

  return { valid: true, payload };
}

/**
 * Normalizes a single `HlRate` into `FreightChargeLine` with strict price calculation safety:
 * 1. Never double-counts charges already included in a lump sum (`rate.included === true`).
 * 2. Never treats `DOCUMENT` (`BL`) or `CARGO_ITEM` charges as per-container charges.
 * 3. Never silently converts missing/unknown currencies to `'USD'`.
 */
export function normalizeHapagRateLine(rate: HlRate): FreightChargeLine {
  const isSeaFreight =
    Boolean(rate.seaFreightIndicator) ||
    rate.chargeTypeCode === 'SEA' ||
    rate.chargeTypeCode === 'OCF';

  const hasNumericAmount =
    typeof rate.amount === 'number' && Number.isFinite(rate.amount);

  const rawUom = rate.unitOfMeasure ? String(rate.unitOfMeasure).trim().toUpperCase() : undefined;

  // Determine charge calculation basis strictly from YAML RateBaseType ('CONTAINER' | 'CARGO_ITEM' | 'DOCUMENT').
  // Only fall back to unitOfMeasure when rateBaseType is omitted in a malformed payload.
  const basis: FreightChargeLine['basis'] =
    rate.rateBaseType === 'DOCUMENT'
      ? 'PER_BL'
      : rate.rateBaseType === 'CARGO_ITEM'
      ? 'PER_CARGO_ITEM'
      : rate.rateBaseType === 'CONTAINER'
      ? 'PER_CONTAINER'
      : rawUom === 'BL'
      ? 'PER_BL'
      : rawUom === 'CONTAINER'
      ? 'PER_CONTAINER'
      : 'PER_CARGO_ITEM';

  // Per YAML UnitOfMeasure enum, only 'CONTAINER' is an unambiguous 1-to-1 per-container charge unit.
  // Ambiguous units (e.g. 'UNIT', 'DAY', 'HOUR', 'PERCENT', 'BL', weight/volume) must NEVER be automatically
  // summed into the comparable per-container total.
  const hasUnambiguousContainerUom = rawUom === 'CONTAINER';

  // Per YAML `QuotationRateIncluded`: `included: true` means the surcharge is ALREADY included
  // into the lump sum (e.g. sea freight). Must NEVER be added again on top of the lump sum!
  const alreadyIncludedInLumpSum = !isSeaFreight && Boolean(rate.included);

  // A rate line is added into the comparable per-container unit rate ONLY if:
  // - It has a finite numeric amount
  // - It is a per-container charge (`basis === 'PER_CONTAINER'`)
  // - Its unitOfMeasure is unambiguously `'CONTAINER'` (`hasUnambiguousContainerUom`)
  // - It is NOT already included in the lump sum (`!alreadyIncludedInLumpSum`)
  // - It is either the base sea freight OR explicitly marked `chargeable: true`
  const isIncludedInComparableTotal =
    hasNumericAmount &&
    basis === 'PER_CONTAINER' &&
    hasUnambiguousContainerUom &&
    !alreadyIncludedInLumpSum &&
    (isSeaFreight || Boolean(rate.chargeable));

  const category: FreightChargeLine['category'] = isSeaFreight
    ? 'OCEAN_FREIGHT'
    : isIncludedInComparableTotal || alreadyIncludedInLumpSum
    ? 'SURCHARGE_INCLUDED'
    : 'SURCHARGE_EXCLUDED';

  const rawCurrency =
    typeof rate.currency === 'string' && rate.currency.trim().length > 0
      ? rate.currency.trim().toUpperCase()
      : rawUom === 'PERCENT'
      ? 'PERCENT'
      : 'UNKNOWN';

  let note: string | undefined;
  if (alreadyIncludedInLumpSum) {
    note = 'Đã gộp trong cước biển trọn gói (Lump sum) — không cộng trùng vào tổng đơn giá.';
  } else if (basis === 'PER_BL') {
    note = 'Phí tính theo chứng từ / lô hàng (Per B/L) — không tính theo đầu container.';
  } else if (basis === 'PER_CARGO_ITEM') {
    note = `Phí tính theo kiện hàng / định mức (${rawUom || 'CARGO_ITEM'}) — không tính theo đầu container.`;
  } else if (basis === 'PER_CONTAINER' && !hasUnambiguousContainerUom) {
    note = `Đơn vị tính "${rawUom || 'UNKNOWN'}" trên nhóm phí CONTAINER chưa xác định hệ số quy đổi theo đầu container — không tự động cộng vào tổng giá so sánh.`;
  } else if (!hasNumericAmount) {
    note = 'Chưa định lượng số tiền trong báo giá tự động — thu theo biểu phí tại cảng.';
  } else if (rate.locationProposal && rate.locationProposal !== 'MAIN_CARRIAGE') {
    note = `Phạm vi: ${rate.locationProposal}`;
  }

  return {
    code: rate.chargeTypeCode || 'UNK',
    name:
      rate.chargeTypeShortDescription ||
      (isSeaFreight
        ? 'Ocean Freight (Cước biển cơ bản)'
        : `Phụ phí ${rate.chargeTypeCode}`),
    category,
    amount: hasNumericAmount ? rate.amount : undefined,
    currency: rawCurrency,
    basis,
    includedInComparableTotal: isIncludedInComparableTotal,
    alreadyIncludedInLumpSum,
    seaFreightIndicator: Boolean(rate.seaFreightIndicator),
    included: Boolean(rate.included),
    chargeable: Boolean(rate.chargeable),
    subjectToGri: rate.subjectToGri,
    unitOfMeasure: rawUom,
    rateBaseType: rate.rateBaseType,
    locationProposal: rate.locationProposal,
    motDirectionIndicator: rate.motDirectionIndicator,
    pcIndicator: rate.pcIndicator,
    note,
  };
}

/**
 * Normalizes `HlValueAddedService` items according to `Prices API-v2.1.4.yaml`
 * (`name`, `description`, `included`, `freetimeDays`, `vasRates`).
 */
export function normalizeHapagVasList(
  vasList?: HlValueAddedService[]
): NormalizedValueAddedService[] {
  if (!Array.isArray(vasList)) return [];
  return vasList
    .filter((v): v is HlValueAddedService =>
      Boolean(v && typeof v === 'object' && (v.vasId || v.vasCode || v.name))
    )
    .map((v, idx) => {
      const rawRates = (Array.isArray(v.vasRates) ? v.vasRates : [])
        .filter((r): r is HlRate => Boolean(r && typeof r === 'object'));
      const normalizedVasRates = rawRates
        .map((r) =>
          normalizeHapagRateLine({
            chargeTypeCode: r.chargeTypeCode || v.vasCode || 'VAS',
            chargeTypeShortDescription:
              r.chargeTypeShortDescription || v.name || v.description,
            currency: r.currency,
            unitOfMeasure: r.unitOfMeasure || 'CONTAINER',
            amount: r.amount,
            subjectToGri: Boolean(r.subjectToGri),
            included: Boolean(r.included),
            chargeable: r.chargeable ?? true,
            locationProposal: r.locationProposal || 'MAIN_CARRIAGE',
            modeOfTransport: r.modeOfTransport || 'VESSEL',
            motDirectionIndicator: r.motDirectionIndicator || 'LOCAL',
            exclusiveRate: Boolean(r.exclusiveRate),
            seaFreightIndicator: Boolean(r.seaFreightIndicator),
            rateBaseType: r.rateBaseType || 'CONTAINER',
          })
        );

      normalizedVasRates.forEach((rate, index) => {
        const raw = rawRates[index];
        if (!raw?.unitOfMeasure) rate.unitOfMeasure = undefined;
        if (!raw?.rateBaseType) rate.rateBaseType = undefined;
      });
      const firstRate = normalizedVasRates[0];
      const code = v.vasCode || `VAS${idx + 1}`;
      const name = v.name || v.vasDescription || code;
      const description = v.description || v.vasDescription || name;

      return {
        vasId: v.vasId || `VAS-${code}-${idx + 1}`,
        selectionAvailable: Boolean(v.vasId?.trim()),
        productConfiguratorVasId: v.productConfiguratorVasId,
        vasCode: code,
        name,
        description,
        vasDescription:
          v.description && v.name && v.description !== v.name
            ? `${v.name} — ${v.description}`
            : description,
        vasGroup: v.vasGroup,
        included: v.included !== undefined ? Boolean(v.included) : undefined,
        freetimeDays:
          typeof v.freetimeDays === 'number' && Number.isInteger(v.freetimeDays)
            ? v.freetimeDays
            : undefined,
        isCombinable: v.isCombinable,
        isMultipackage: v.isMultipackage,
        amount: firstRate?.amount,
        currency:
          firstRate?.currency && firstRate.currency !== 'UNKNOWN'
            ? firstRate.currency
            : undefined,
        unitOfMeasure: firstRate?.unitOfMeasure,
        rateBaseType: firstRate?.rateBaseType,
        chargeable: firstRate?.chargeable,
        vasRates: normalizedVasRates,
      };
    });
}

/** Short per-departure reason labels (e.g. "Spot: không áp dụng (hàng DG)"). */
const HL_ERROR_REASON_SHORT_VI: Partial<Record<string, string>> = {
  DANGEROUS_GOODS_RESTRICTION: 'hàng DG',
  DEPARTURE_DATE_TO_EARLY: 'chuyến trước / sát ngày yêu cầu',
  CAPACITY: 'hết chỗ',
  CAN_NOT_BE_OFFERED: 'hãng không chào giá',
  SOC_PROHIBITED_FOR_SPOT: 'container SOC',
  QQS_CAN_NOT_BE_OFFERED_FOR_LIGHT_USER: 'tài khoản Light User',
  COMMODITY_PROHIBITED_FOR_REEFER_AND_SPOT: 'nhóm hàng không áp dụng',
  NO_ROUTE_FOR_EQUIPMENT: 'không có tuyến cho loại cont',
  IN_GAUGE_PROHIBITED: 'hàng quá khổ',
  RESTRICTIONS: 'tuyến bị hạn chế',
};

/** Product-neutral Vietnamese reason for one departure the carrier did not price. */
export function describeHapagUnavailableReasonVi(
  reason: string | undefined,
  ctx: { departureDateTime?: string; earliestDepartureDate?: string; equipmentIso?: string } = {}
): { shortVi: string; fullVi: string } {
  const code = reason || 'CAN_NOT_BE_OFFERED';
  const day = (raw?: string) => {
    const t = Date.parse(raw || '');
    if (!Number.isFinite(t)) return undefined;
    const d = new Date(t);
    return `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`;
  };
  const dep = day(ctx.departureDateTime);
  const earliest = day(ctx.earliestDepartureDate);
  const shortVi = HL_ERROR_REASON_SHORT_VI[code] || 'hãng không chào giá';
  const fullVi =
    code === 'DEPARTURE_DATE_TO_EARLY'
      ? `Hãng không chào giá chuyến khởi hành ${dep || '(không rõ ngày)'} vì chuyến này trước hoặc quá sát ngày khởi hành sớm nhất đã yêu cầu${earliest ? ` (${earliest})` : ''}.`
      : `${dep ? `Chuyến ${dep}` : 'Chuyến này'}${ctx.equipmentIso ? ` · ${ctx.equipmentIso}` : ''}: ${
          HL_ERROR_REASON_VI[code as HlErrorReason] || `Hãng không chào giá (${code}).`
        }`;
  return { shortVi, fullVi };
}

/**
 * One entry per raw Offer (departure × product), priced or not. The requested
 * equipment decides `offered`; its own `errorReason` (else the Offer's) is the
 * reason. Departures without a usable requested-size price are never dropped
 * silently — Booking Watch (B3) reads this per departure.
 */
export function buildHapagOfferAvailability(
  response: HlOfferResponse,
  /** Normalized offer per raw `offers[]` index (absent = not usable). */
  keptByIndex: Map<number, DemoFreightRateOffer>,
  sourceMode: 'MOCK' | 'LIVE',
  requestedEquipmentIso?: string,
): OfferDepartureAvailability[] {
  if (!Array.isArray(response?.offers)) return [];
  const requestedIso = String(
    requestedEquipmentIso ?? response.request?.requestedEquipment?.requestedEquipmentSizeType ?? ''
  )
    .trim()
    .toUpperCase();
  const out: OfferDepartureAvailability[] = [];
  response.offers.forEach((raw, rawIndex) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const list = Array.isArray(raw.equipments)
      ? raw.equipments
      : Array.isArray(raw.offeredEquipment)
      ? raw.offeredEquipment
      : [];
    const equipment = list
      .filter((e) => e && typeof e === 'object')
      .map((e) => {
        const isoCode = String(e.requestedEquipment?.requestedEquipmentSizeType || '')
          .trim()
          .toUpperCase();
        return {
          isoCode,
          equipmentType: ISO_TO_UI_EQUIPMENT_MAP[isoCode],
          requested: requestedIso ? isoCode === requestedIso : true,
          offered: !e.errorReason && Array.isArray(e.rates) && e.rates.length > 0,
          ...(e.errorReason ? { reasonCode: e.errorReason } : {}),
        };
      });
    const offer = keptByIndex.get(rawIndex);
    const requested = equipment.find((e) => e.requested);
    const offered = Boolean(offer);
    const reasonCode = offered
      ? undefined
      : requested?.reasonCode || raw.errorReason || (requested ? undefined : 'NO_ROUTE_FOR_EQUIPMENT') || 'CAN_NOT_BE_OFFERED';
    const vesselLegs = (raw.legs || []).filter(
      (l) => l && typeof l === 'object' && (!l.modeOfTransport || l.modeOfTransport === 'VESSEL')
    );
    const firstVessel = vesselLegs[0];
    const legs = vesselLegs.map((l) => ({
      serviceName: l.carrierServiceName || undefined,
      voyageNumber: l.scheduleVoyageNumber || undefined,
      departureLocode: extractOfferLegLocode(l.departureLocation),
      arrivalLocode: extractOfferLegLocode(l.arrivalLocation),
      departureDateTime: l.departureDateTime,
      arrivalDateTime: l.arrivalDateTime,
    }));
    const departureDateTime =
      raw.placeOfReceiptDate || raw.portOfLoadingDateTime || firstVessel?.departureDateTime;
    const reason = reasonCode
      ? describeHapagUnavailableReasonVi(reasonCode, {
          departureDateTime,
          earliestDepartureDate: response.request?.earliestDepartureDate,
          equipmentIso: requested?.isoCode || requestedIso || undefined,
        })
      : undefined;
    // Real QQS legs carry no vessel (name/IMO null): service + voyage per leg is the identity.
    const routingKey = routingKeyOf(departureDateTime, legs);
    const status: OfferDepartureAvailability['status'] = offered
      ? 'OFFERED'
      : reasonCode === 'CAPACITY'
      ? 'CAPACITY'
      : reasonCode === 'RESTRICTIONS'
      ? 'RESTRICTIONS'
      : 'NOT_OFFERED';
    const units = response.request?.requestedEquipment?.requestedEquipmentUnits;
    out.push({
      carrierCode: 'HLCU',
      sourceMode,
      productType: raw.productIdentifier === 'QUICK_QUOTES' ? 'QUICK_QUOTES' : 'QUICK_QUOTES_SPOT',
      routingKey,
      legs,
      status,
      ...(typeof units === 'number' ? { requestedUnits: units } : {}),
      carrierOfferRequestReference: raw.carrierOfferRequestReference,
      ...(offer ? { offerId: offer.id } : {}),
      departureDateTime,
      firstVesselName: firstVessel?.vesselName,
      firstVoyageNumber: firstVessel?.scheduleVoyageNumber,
      offered,
      ...(reasonCode
        ? { reasonCode, reasonShortVi: reason!.shortVi, reasonVi: reason!.fullVi }
        : {}),
      equipment,
    });
  });
  return out;
}

/**
 * Normalizes a Hapag-Lloyd `HlOfferResponse` into normalized `DemoFreightRateOffer[]`
 * Strictly preserves carrier fields, enforces price calculation safety, and never silently
 * converts unknown currencies or equipment codes.
 */
export function normalizeHapagOfferResponse(
  response: HlOfferResponse | unknown,
  sourceMode: 'MOCK' | 'LIVE' = 'MOCK',
  requestedEquipmentIso?: string,
): {
  offers: DemoFreightRateOffer[];
  errors: NormalizedCarrierError[];
  warnings: string[];
  /** Per departure × product, priced or not (see buildHapagOfferAvailability). */
  availability: OfferDepartureAvailability[];
} {
  const offers: DemoFreightRateOffer[] = [];
  const errors: NormalizedCarrierError[] = [];
  const warnings: string[] = [];
  const availability: OfferDepartureAvailability[] = [];
  const keptByIndex = new Map<number, DemoFreightRateOffer>();

  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    errors.push({
      carrierCode: 'HLCU',
      carrierName: 'Hapag-Lloyd',
      category: 'API_ERROR',
      code: 'PRICES_INVALID_RESPONSE',
      messageVi: 'Phản hồi từ Hapag-Lloyd Prices API không đúng cấu trúc JSON.',
      technicalDetail: 'OfferResponse payload is null, an array, or not an object.',
    });
    return { offers, errors, warnings, availability };
  }

  const typedRes = response as HlOfferResponse;
  // The requested size is the answer; other sizes the carrier prices unasked are reference only.
  const requestedIso = String(
    requestedEquipmentIso ?? typedRes.request?.requestedEquipment?.requestedEquipmentSizeType ?? ''
  )
    .trim()
    .toUpperCase();
  const requestedUi = requestedIso ? ISO_TO_UI_EQUIPMENT_MAP[requestedIso] : undefined;

  if (typedRes.overarchingErrorReason) {
    const reason = typedRes.overarchingErrorReason;
    errors.push({
      carrierCode: 'HLCU',
      carrierName: 'Hapag-Lloyd',
      category:
        reason === 'TECHNICAL_ERROR' ? 'API_ERROR' : 'BUSINESS_RESTRICTION',
      code: reason,
      providerCorrelationReference: typedRes.carrierPriceRequestReference,
      messageVi:
        HL_ERROR_REASON_VI[reason] ||
        `Hapag-Lloyd từ chối chào giá tự động (${reason}).`,
      technicalDetail: `overarchingErrorReason: ${reason}`,
    });
  }

  // Validate `offers` field against Prices API v2.1.4 OfferResponse schema:
  // - A malformed `offers` field (e.g. string, number, object) must NEVER be treated as a valid empty result.
  // - If `offers` is completely omitted AND `overarchingErrorReason` is also omitted, the response object does not conform to OfferResponse.
  if (typedRes.offers !== undefined && !Array.isArray(typedRes.offers)) {
    errors.push({
      carrierCode: 'HLCU',
      carrierName: 'Hapag-Lloyd',
      category: 'API_ERROR',
      code: 'PRICES_MALFORMED_OFFERS_FIELD',
      property: 'offers',
      providerCorrelationReference: typedRes.carrierPriceRequestReference,
      messageVi:
        'Phản hồi từ Hapag-Lloyd Prices API có trường `offers` sai cấu trúc (bắt buộc phải là mảng Offer[]).',
      technicalDetail: `Expected OfferResponse.offers to be an array, received ${typeof typedRes.offers}.`,
    });
    return { offers, errors, warnings, availability };
  }

  if (typedRes.offers === undefined && !typedRes.overarchingErrorReason) {
    errors.push({
      carrierCode: 'HLCU',
      carrierName: 'Hapag-Lloyd',
      category: 'API_ERROR',
      code: 'PRICES_MISSING_OFFERS_ARRAY',
      property: 'offers',
      providerCorrelationReference: typedRes.carrierPriceRequestReference,
      messageVi:
        'Phản hồi từ Hapag-Lloyd Prices API không chứa danh sách `offers` hoặc `overarchingErrorReason` hợp lệ theo đặc tả OfferResponse.',
      technicalDetail:
        'OfferResponse is missing both `offers` array and `overarchingErrorReason`.',
    });
    return { offers, errors, warnings, availability };
  }

  if (!Array.isArray(typedRes.offers) || typedRes.offers.length === 0) {
    return { offers, errors, warnings, availability };
  }

  typedRes.offers.forEach((rawOffer, offerIdx) => {
    if (!rawOffer || typeof rawOffer !== 'object' || Array.isArray(rawOffer)) {
      errors.push({
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        category: 'API_ERROR',
        code: 'PRICES_MALFORMED_OFFER_ITEM',
        property: `offers[${offerIdx}]`,
        providerCorrelationReference: typedRes.carrierPriceRequestReference,
        messageVi: `Phần tử Offer #${offerIdx + 1} trong phản hồi Prices API không phải đối tượng hợp lệ.`,
        technicalDetail: `Offer item at index ${offerIdx} is null or not an object.`,
      });
      return;
    }

    if (rawOffer.errorReason) {
      const reason = rawOffer.errorReason;
      errors.push({
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        category:
          reason === 'TECHNICAL_ERROR' ? 'API_ERROR' : 'BUSINESS_RESTRICTION',
        code: reason,
        providerCorrelationReference:
          rawOffer.carrierOfferRequestReference ||
          typedRes.carrierPriceRequestReference,
        messageVi:
          HL_ERROR_REASON_VI[reason] ||
          `Không thể báo giá cho phương án #${offerIdx + 1} (${reason}).`,
        technicalDetail: `Offer.errorReason: ${reason}`,
      });
    }

    if (
      (rawOffer.equipments !== undefined && !Array.isArray(rawOffer.equipments)) ||
      (rawOffer.offeredEquipment !== undefined &&
        !Array.isArray(rawOffer.offeredEquipment))
    ) {
      errors.push({
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        category: 'API_ERROR',
        code: 'PRICES_MALFORMED_OFFER_ITEM',
        property: `offers[${offerIdx}].equipments`,
        providerCorrelationReference:
          rawOffer.carrierOfferRequestReference ||
          typedRes.carrierPriceRequestReference,
        messageVi: `Offer #${offerIdx + 1} có trường equipments/offeredEquipment sai định dạng mảng.`,
        technicalDetail: `Offer[${offerIdx}].equipments or offeredEquipment is not an array.`,
      });
      return;
    }

    // Support both `equipments` (Offer.properties) and `offeredEquipment` (Offer.required compatibility case)
    const equipList = Array.isArray(rawOffer.equipments)
      ? rawOffer.equipments
      : Array.isArray(rawOffer.offeredEquipment)
      ? rawOffer.offeredEquipment
      : [];

    if (equipList.length === 0) {
      if (!rawOffer.errorReason) {
        errors.push({
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          category: 'API_ERROR',
          code: 'PRICES_MALFORMED_OFFER_ITEM',
          property: `offers[${offerIdx}].equipments`,
          providerCorrelationReference:
            rawOffer.carrierOfferRequestReference ||
            typedRes.carrierPriceRequestReference,
          messageVi: `Offer #${offerIdx + 1} không chứa danh sách equipments/offeredEquipment và không có errorReason.`,
          technicalDetail: `Offer[${offerIdx}] has empty equipments/offeredEquipment without an errorReason.`,
        });
        warnings.push(
          `Offer #${offerIdx + 1} không chứa danh sách equipments/offeredEquipment.`
        );
      }
      return;
    }

    const receiptLocode =
      extractOfferLocode(rawOffer.placeOfReceipt) ||
      extractOfferLocode(typedRes.request?.placeOfReceipt);
    const loadingLocode =
      extractOfferLocode(rawOffer.portOfLoading) ||
      extractOfferLocode(typedRes.request?.portOfLoading);
    const deliveryLocode =
      extractOfferLocode(rawOffer.placeOfDelivery) ||
      extractOfferLocode(typedRes.request?.placeOfDelivery);
    const dischargeLocode =
      extractOfferLocode(rawOffer.portOfDischarge) ||
      extractOfferLocode(typedRes.request?.portOfDischarge);

    const polCode = receiptLocode || loadingLocode || 'UNKNW';
    const podCode = deliveryLocode || dischargeLocode || 'UNKNW';

    if (polCode === 'UNKNW' || podCode === 'UNKNW') {
      errors.push({
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        category: 'API_ERROR',
        code: 'PRICES_MALFORMED_OFFER_ITEM',
        property: `offers[${offerIdx}].placeOfReceipt`,
        providerCorrelationReference:
          rawOffer.carrierOfferRequestReference ||
          typedRes.carrierPriceRequestReference,
        messageVi: `Offer #${offerIdx + 1} thiếu mã cảng UN/LOCODE hợp lệ (placeOfReceipt / placeOfDelivery).`,
        technicalDetail: `Offer[${offerIdx}] is missing valid 5-character origin/destination Locode.`,
      });
      return;
    }

    const equipmentRates: Partial<
      Record<ContainerEquipmentType, EquipmentRateBreakdown>
    > = {};
    const offerEquipmentCurrencies = new Set<string>();
    const offerAllChargeableCurrencies = new Set<string>();
    let hasUnknownCurrency = false;
    let hasMixedCurrencies = false;
    let hasCrossEquipmentMixedCurrencies = false;
    let hasMissingMainCharges = false;
    let hasIncompleteChargeableRates = false;
    let hasNonContainerChargeableRates = false;
    let hasAmbiguousChargeUnits = false;
    let commodityGroup =
      typedRes.request?.commodity?.commodityTypeGroup || 'FAK';
    let commodityTypeGroupNumber: number | undefined =
      typeof typedRes.request?.commodity?.commodityTypeGroupNumber === 'number'
        ? typedRes.request.commodity.commodityTypeGroupNumber
        : undefined;
    let cargoGrossWeightKg =
      typedRes.request?.commodity?.cargoGrossWeight || 18000;

    for (const eqItem of equipList) {
      // Per-equipment carrier reasons are reported per departure (availability), not as warnings.
      if (eqItem.errorReason) continue;

      if (!Array.isArray(eqItem.rates) || eqItem.rates.length === 0) {
        continue;
      }

      const rawIsoType = (
        eqItem.requestedEquipment?.requestedEquipmentSizeType ||
        typedRes.request?.requestedEquipment?.requestedEquipmentSizeType ||
        ''
      )
        .trim()
        .toUpperCase();

      // Never silently convert unknown or unsupported equipment codes into '40HC'
      if (!rawIsoType || !HL_SUPPORTED_ISO_EQUIPMENT_CODES.has(rawIsoType)) {
        const badCode = rawIsoType || 'MISSING';
        errors.push({
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          category: 'VALIDATION_ERROR',
          code: 'PRICES_UNSUPPORTED_EQUIPMENT_CODE',
          property: 'requestedEquipment.requestedEquipmentSizeType',
          providerCorrelationReference:
            rawOffer.carrierOfferRequestReference ||
            typedRes.carrierPriceRequestReference,
          messageVi: `Phản hồi báo giá chứa mã thiết bị không hợp lệ hoặc không hỗ trợ ("${badCode}"). Hệ thống không tự ý quy đổi loại container.`,
          technicalDetail: `Unsupported ISO equipment code "${badCode}" in OfferEquipment.`,
        });
        warnings.push(
          `Bỏ qua thiết bị "${badCode}" do không thuộc danh mục ISO container hỗ trợ của Hapag-Lloyd Prices API v2.1.4.`
        );
        continue;
      }

      const uiEqType = ISO_TO_UI_EQUIPMENT_MAP[rawIsoType];
      if (!uiEqType) {
        errors.push({
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          category: 'VALIDATION_ERROR',
          code: 'PRICES_NON_STANDARD_EQUIPMENT_CODE',
          property: 'requestedEquipment.requestedEquipmentSizeType',
          providerCorrelationReference:
            rawOffer.carrierOfferRequestReference ||
            typedRes.carrierPriceRequestReference,
          messageVi: `Thiết bị chuyên dụng ISO "${rawIsoType}" không thể quy đổi tự động sang container khô tiêu chuẩn (20GP/40GP/40HC).`,
          technicalDetail: `Specialized ISO equipment code "${rawIsoType}" is not mapped to standard dry UI equipment types without explicit specialized support.`,
        });
        warnings.push(
          `Không tự động gán mã thiết bị chuyên dụng "${rawIsoType}" sang 20GP/40GP/40HC.`
        );
        continue;
      }

      // Only the requested size drives the offer-level currency / completeness flags.
      const countsForOffer = !requestedUi || uiEqType === requestedUi;

      if (eqItem.commodity?.commodityTypeGroup) {
        commodityGroup = eqItem.commodity.commodityTypeGroup;
      }
      if (typeof eqItem.commodity?.commodityTypeGroupNumber === 'number') {
        commodityTypeGroupNumber = eqItem.commodity.commodityTypeGroupNumber;
      }
      if (typeof eqItem.commodity?.cargoGrossWeight === 'number') {
        cargoGrossWeightKg = eqItem.commodity.cargoGrossWeight;
      }

      const normalizedCharges = eqItem.rates.map((r) =>
        normalizeHapagRateLine(r)
      );

      let eqHasUnknownCurrency = false;
      let eqHasMixedCurrencies = false;
      let eqHasMissingMainCharges = false;
      let eqHasIncompleteChargeableRates = false;
      let eqHasNonContainerChargeableRates = false;
      let eqHasAmbiguousChargeUnits = false;

      const seaFreightLine = normalizedCharges.find(
        (c) =>
          c.category === 'OCEAN_FREIGHT' &&
          c.basis === 'PER_CONTAINER' &&
          c.unitOfMeasure === 'CONTAINER' &&
          typeof c.amount === 'number'
      );

      if (!seaFreightLine) {
        eqHasMissingMainCharges = true;
      }

      // Check for unquantified, percentage-based, non-container, or ambiguous-UoM chargeable surcharges
      for (const c of normalizedCharges) {
        if (
          (c.category === 'OCEAN_FREIGHT' || c.chargeable) &&
          !c.alreadyIncludedInLumpSum
        ) {
          if (typeof c.amount !== 'number' || c.unitOfMeasure === 'PERCENT') {
            eqHasIncompleteChargeableRates = true;
          }
          if (c.basis !== 'PER_CONTAINER') {
            eqHasNonContainerChargeableRates = true;
          } else if (c.unitOfMeasure !== 'CONTAINER') {
            eqHasAmbiguousChargeUnits = true;
          }
        }
      }

      const containerChargeableLines = normalizedCharges.filter(
        (c) =>
          c.includedInComparableTotal &&
          c.basis === 'PER_CONTAINER' &&
          c.unitOfMeasure === 'CONTAINER' &&
          !c.alreadyIncludedInLumpSum &&
          typeof c.amount === 'number'
      );

      // Determine this equipment's primary currency without overwriting other equipment types
      const eqCandidateCurrency =
        seaFreightLine?.currency ||
        containerChargeableLines[0]?.currency ||
        normalizedCharges[0]?.currency ||
        'UNKNOWN';

      if (
        !ISO_CURRENCY_3_REGEX.test(eqCandidateCurrency) ||
        eqCandidateCurrency === 'UNK'
      ) {
        eqHasUnknownCurrency = true;
      } else if (countsForOffer) {
        offerEquipmentCurrencies.add(eqCandidateCurrency);
      }

      // Check all chargeable lines on this equipment for mixed or unknown currencies
      const eqActiveChargeableCurrencies = new Set<string>();
      for (const c of normalizedCharges) {
        if (
          c.category === 'OCEAN_FREIGHT' ||
          (c.chargeable && !c.alreadyIncludedInLumpSum)
        ) {
          if (!ISO_CURRENCY_3_REGEX.test(c.currency)) {
            eqHasUnknownCurrency = true;
          } else {
            eqActiveChargeableCurrencies.add(c.currency);
            if (countsForOffer) offerAllChargeableCurrencies.add(c.currency);
          }
        }
      }
      if (eqActiveChargeableCurrencies.size > 1) {
        eqHasMixedCurrencies = true;
      }

      const oceanFreight = seaFreightLine?.amount ?? 0;

      // Only sum container-level charges that share the exact same currency as eqCandidateCurrency and are not already in lump sum
      const sameCurrencyContainerLines = containerChargeableLines.filter(
        (c) => c.currency === eqCandidateCurrency
      );
      if (
        sameCurrencyContainerLines.length !== containerChargeableLines.length
      ) {
        eqHasMixedCurrencies = true;
      }

      const comparableUnitRate = sameCurrencyContainerLines.reduce(
        (sum, c) => sum + (c.amount || 0),
        0
      );

      if (countsForOffer) {
        hasUnknownCurrency ||= eqHasUnknownCurrency;
        hasMixedCurrencies ||= eqHasMixedCurrencies;
        hasMissingMainCharges ||= eqHasMissingMainCharges;
        hasIncompleteChargeableRates ||= eqHasIncompleteChargeableRates;
        hasNonContainerChargeableRates ||= eqHasNonContainerChargeableRates;
        hasAmbiguousChargeUnits ||= eqHasAmbiguousChargeUnits;
      }

      const eqIsComparableInCurrency =
        !eqHasUnknownCurrency &&
        !eqHasMixedCurrencies &&
        !eqHasMissingMainCharges &&
        !eqHasIncompleteChargeableRates &&
        !eqHasNonContainerChargeableRates &&
        !eqHasAmbiguousChargeUnits;
      const eqIsCompleteComparable =
        eqIsComparableInCurrency && eqCandidateCurrency === "USD";

      equipmentRates[uiEqType] = {
        equipmentType: uiEqType,
        isoEquipmentSizeType: rawIsoType,
        currency: eqCandidateCurrency,
        isCompleteComparable: eqIsCompleteComparable,
        isComparableInCurrency: eqIsComparableInCurrency,
        oceanFreight,
        comparableUnitRate,
        charges: normalizedCharges,
        valueAddedServices: normalizeHapagVasList(eqItem.valueAddedServices),
        // The carrier sends these optional OfferEquipment fields as explicit null when
        // not applicable; null means "absent" downstream (never a value to format).
        cancellationFeeAmount: eqItem.cancellationFeeAmount ?? undefined,
        cancellationFeeCurrency: eqItem.cancellationFeeCurrency ?? undefined,
        cancellationFeeUoM: eqItem.cancellationFeeUoM ?? undefined,
        noShowFeeAmount: eqItem.noShowFeeAmount ?? undefined,
        noShowFeeCurrency: eqItem.noShowFeeCurrency ?? undefined,
        noShowFeeUoM: eqItem.noShowFeeUoM ?? undefined,
        compensationFeeAmount: eqItem.compensationFeeAmount ?? undefined,
        compensationFeeCurrency: eqItem.compensationFeeCurrency ?? undefined,
        compensationFeeUoM: eqItem.compensationFeeUoM ?? undefined,
      };
    }

    // Split the requested size (the answer) from unasked sizes (reference only).
    const referenceEquipmentRates: typeof equipmentRates = {};
    if (requestedUi) {
      for (const key of Object.keys(equipmentRates) as ContainerEquipmentType[]) {
        if (key !== requestedUi) {
          referenceEquipmentRates[key] = equipmentRates[key];
          delete equipmentRates[key];
        }
      }
    }

    // No usable price for the requested size → not an offer (availability says why).
    if (Object.keys(equipmentRates).length === 0) {
      return;
    }

    // Detect mixed currencies across different equipment items in the same Offer (e.g., 20GP in EUR and 40GP/40HC in USD)
    if (offerEquipmentCurrencies.size > 1) {
      hasCrossEquipmentMixedCurrencies = true;
      hasMixedCurrencies = true;
    }
    if (offerAllChargeableCurrencies.size > 1) {
      hasMixedCurrencies = true;
    }

    // Never overwrite offer.currency with the last equipment when equipment currencies differ
    const offerCurrency = hasUnknownCurrency
      ? Array.from(offerEquipmentCurrencies)[0] ||
        Object.values(equipmentRates)[0]?.currency ||
        'UNKNOWN'
      : offerEquipmentCurrencies.size === 1
      ? Array.from(offerEquipmentCurrencies)[0]
      : offerEquipmentCurrencies.size > 1
      ? 'MIXED'
      : Object.values(equipmentRates)[0]?.currency || 'UNKNOWN';

    const productType: QuoteProductType =
      rawOffer.productIdentifier === 'QUICK_QUOTES'
        ? 'QUICK_QUOTES'
        : 'QUICK_QUOTES_SPOT';
    const productLabel =
      productType === 'QUICK_QUOTES' ? 'Quick Quotes' : 'Quick Quotes Spot';

    const validFrom =
      normalizeOfferDateToYmd(rawOffer.potentialQuotationValidFrom) ||
      normalizeOfferDateToYmd(rawOffer.placeOfReceiptDate) ||
      normalizeOfferDateToYmd(typedRes.request?.earliestDepartureDate) ||
      '';
    // Departure window this price applies to. Without a potential-quotation window
    // (real Spot offers: null) the offer covers exactly its own departure — never
    // "until offerValidTo", which is the ~6 h usability deadline, not a sailing range.
    const validTo =
      normalizeOfferDateToYmd(rawOffer.potentialQuotationValidTo) ||
      normalizeOfferDateToYmd(rawOffer.placeOfReceiptDate) ||
      '';

    // CRITICAL SAFETY RULE: Never allow fixture metadata (`_isCompleteComparable: true`) to override
    // actual pricing safety checks in LIVE or MOCK mode.
    const isComparableInCurrency =
      !hasUnknownCurrency &&
      !hasMixedCurrencies &&
      !hasMissingMainCharges &&
      !hasIncompleteChargeableRates &&
      !hasNonContainerChargeableRates &&
      !hasAmbiguousChargeUnits;
    const isCompleteComparable =
      isComparableInCurrency && offerCurrency === "USD";

    const safetyIncomparabilityReason = hasUnknownCurrency
      ? `Báo giá chứa mã tiền tệ không xác định (${offerCurrency}) — Không đủ điều kiện so sánh trực tiếp.`
      : hasCrossEquipmentMixedCurrencies
      ? `Báo giá có nhiều loại tiền tệ khác nhau giữa các loại container (${Array.from(
          offerEquipmentCurrencies
        ).join(', ')}) — Hệ thống không tự ý quy đổi tỷ giá.`
      : hasMixedCurrencies
      ? 'Báo giá có nhiều loại tiền tệ khác nhau giữa cước biển và phụ phí — Hệ thống không tự ý quy đổi tỷ giá.'
      : offerCurrency !== 'USD'
      ? `Báo giá bằng đồng ${offerCurrency} — Hệ thống không tự quy đổi tỷ giá sang USD.`
      : hasMissingMainCharges
      ? 'Thiếu cước biển cơ bản (Ocean Freight) định lượng theo container.'
      : hasAmbiguousChargeUnits
      ? 'Báo giá có khoản phí container sử dụng đơn vị tính chưa xác định hệ số quy đổi trực tiếp (như UNIT/DAY) — Không tự động cộng vào tổng giá so sánh.'
      : hasIncompleteChargeableRates
      ? 'Có phụ phí bắt buộc chưa định lượng số tiền tuyệt đối hoặc tính theo phần trăm.'
      : hasNonContainerChargeableRates
      ? 'Báo giá bao gồm phụ phí bắt buộc tính theo chứng từ (B/L) hoặc kiện hàng (Cargo Item), không thể quy đồng trực tiếp vào đơn giá mỗi container.'
      : undefined;

    const incomparabilityReason = !isCompleteComparable
      ? rawOffer._incomparabilityReason &&
        !hasCrossEquipmentMixedCurrencies &&
        !hasAmbiguousChargeUnits &&
        !hasUnknownCurrency
        ? rawOffer._incomparabilityReason
        : safetyIncomparabilityReason
      : undefined;

    // Ensure no equipment breakdown in an incomparable/mixed-currency offer is marked comparable on its own
    if (!isCompleteComparable) {
      for (const eqKey of Object.keys(equipmentRates) as ContainerEquipmentType[]) {
        const bd = equipmentRates[eqKey];
        if (bd) {
          bd.isCompleteComparable = false;
          if (!isComparableInCurrency) bd.isComparableInCurrency = false;
          bd.incomparabilityReason = bd.incomparabilityReason || incomparabilityReason;
        }
      }
    }

    // Normalize Offer.legs for verifiable schedule-to-offer matching and UI display
    const normalizedLegs: NormalizedOfferLeg[] | undefined = Array.isArray(rawOffer.legs)
      ? rawOffer.legs
          .filter((l): l is HlOfferLeg => Boolean(l && typeof l === 'object'))
          .map((leg, legIdx) => {
            const depLocObj =
              leg.departureLocation && typeof leg.departureLocation === 'object'
                ? (leg.departureLocation as HlOfferLegLocation)
                : undefined;
            const arrLocObj =
              leg.arrivalLocation && typeof leg.arrivalLocation === 'object'
                ? (leg.arrivalLocation as HlOfferLegLocation)
                : undefined;
            return {
              sequenceNumber: legIdx + 1,
              modeOfTransport: leg.modeOfTransport,
              departureLocode: extractOfferLegLocode(leg.departureLocation),
              departureLocationName: depLocObj?.locationName,
              departureDateTime: leg.departureDateTime,
              arrivalLocode: extractOfferLegLocode(leg.arrivalLocation),
              arrivalLocationName: arrLocObj?.locationName,
              arrivalDateTime: leg.arrivalDateTime,
              vesselName: leg.vesselName,
              vesselImoNumber: leg.vesselImoNumber,
              vesselCallSign: leg.vesselCallSign,
              vesselFlag: leg.vesselFlag,
              vesselYearBuilt: leg.vesselYearBuilt,
              carrierServiceName: leg.carrierServiceName,
              scheduleVoyageNumber: leg.scheduleVoyageNumber,
            };
          })
      : undefined;

    // DG declaration the offer was priced with: `Equipment.dangerousGoods` echo,
    // else the request commodity. The DGP estimation mode follows the Prices FAQ.
    const echoedDg = (rawOffer.equipments || [])
      .map((eq) => (Array.isArray(eq?.dangerousGoods) ? eq.dangerousGoods[0] : eq?.dangerousGoods))
      .find((dg) => dg && typeof dg === 'object');
    const reqCommodity = typedRes.request?.commodity;
    const dgSource = echoedDg?.isHazardous !== undefined ? echoedDg : reqCommodity;
    const dangerousGoods = dgSource?.isHazardous
      ? {
          imoClass: dgSource.imoClass?.trim() || undefined,
          unNumber: dgSource.unNumber?.trim() || undefined,
          requestMode: resolvePricesDgRequestMode(dgSource) as 'FLAG_ONLY' | 'IMO_CLASS' | 'UN_NUMBER',
        }
      : undefined;

    // CRITICAL SAFETY RULE: Never attach a rate to a schedule without a proven applicable reference.
    // If `_scheduleId` is not explicitly provided, leave `scheduleId` empty (`''`) so `matchApplicableRateForSchedule` will only match if verifiable leg evidence exists.
    const scheduleId = rawOffer._scheduleId ? rawOffer._scheduleId : '';
    const offerId =
      rawOffer._offerId ||
      rawOffer.carrierOfferRequestReference ||
      `HL-RATE-${polCode}-${podCode}-${offerIdx + 1}`;

    offers.push({
      id: offerId,
      scheduleId,
      carrierCode: 'HLCU',
      carrierName: 'Hapag-Lloyd',
      sourceProvider:
        sourceMode === 'LIVE' ? 'HAPAG_LLOYD_PRICES_LIVE' : 'HAPAG_LLOYD_DEMO',
      sourceMode,
      sourceLabelVi:
        sourceMode === 'LIVE'
          ? 'API Giá Trực tiếp (Hapag-Lloyd)'
          : 'Báo giá mô phỏng (DEMO)',
      carrierPriceRequestReference: typedRes.carrierPriceRequestReference,
      carrierOfferRequestReference: rawOffer.carrierOfferRequestReference,
      polCode,
      podCode,
      portOfLoading: loadingLocode,
      portOfDischarge: dischargeLocode,
      placeOfReceiptDate: rawOffer.placeOfReceiptDate,
      placeOfDeliveryDateTime: rawOffer.placeOfDeliveryDateTime,
      portOfLoadingDateTime: rawOffer.portOfLoadingDateTime,
      portOfDischargeDateTime: rawOffer.portOfDischargeDateTime,
      receiptTypeAtOrigin: rawOffer.receiptTypeAtOrigin || 'CY',
      deliveryTypeAtDestination: rawOffer.deliveryTypeAtDestination || 'CY',
      transitTimeDays:
        typeof rawOffer.transitTime === 'number' ? rawOffer.transitTime : undefined,
      isOriginLocationExchangedWithTwinCity:
        rawOffer.isOriginLocationExchangedWithTwinCity === true || undefined,
      isDestinationLocationExchangedWithTwinCity:
        rawOffer.isDestinationLocationExchangedWithTwinCity === true || undefined,
      cutOffDateTime: rawOffer.cutOffDateTime,
      documentationClosureDateTime: rawOffer.documentationClosureDateTime,
      verifiedGrossMassDateTime: rawOffer.verifiedGrossMassDateTime,
      productType,
      productLabel,
      currency: offerCurrency,
      rateBasisLabel: '/ cont',
      validFrom,
      validTo,
      offerValidTo: rawOffer.offerValidTo,
      potentialQuotationValidFrom: rawOffer.potentialQuotationValidFrom,
      potentialQuotationValidTo: rawOffer.potentialQuotationValidTo,
      potentialQuotationExpiryDate: rawOffer.potentialQuotationExpiryDate,
      commodityGroup,
      commodityTypeGroupNumber,
      cargoGrossWeightKg,
      cargoGrossWeightUnit: typedRes.request?.commodity?.cargoGrossWeightUnit || 'KG',
      minQuantity: 1,
      maxQuantity: 20,
      isCompleteComparable,
      incomparabilityReason,
      legs: normalizedLegs,
      ...(dangerousGoods ? { dangerousGoods } : {}),
      ...(requestedUi ? { requestedEquipmentType: requestedUi } : {}),
      ...(Object.keys(referenceEquipmentRates).length
        ? { referenceEquipmentRates }
        : {}),
      conditionsAndExclusions:
        Array.isArray(rawOffer.termsAndConditions) &&
        rawOffer.termsAndConditions.length > 0
          ? rawOffer.termsAndConditions
          : [],
      equipmentRates,
    });
    keptByIndex.set(offerIdx, offers[offers.length - 1]);
  });

  availability.push(...buildHapagOfferAvailability(typedRes, keptByIndex, sourceMode, requestedIso));
  return { offers, errors, warnings, availability };
}

/**
 * Normalizes an HTTP `Problem` (`#/components/schemas/Problem`) or error payload from Hapag-Lloyd Prices API.
 * Preserves `Problem.globalTransactionId` per YAML specification and classifies 401/403/429 accurately.
 */
export function normalizeHapagPricesProblem(
  problem: HlProblemResponse | unknown,
  fallbackStatus = 500,
  sensitive: (string | undefined)[] = [],
): NormalizedCarrierError {
  const redact = (text: string) => sensitive.reduce<string>((value, item) => {
    if (!item) return value;
    const literal = item.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return value.replace(new RegExp(literal, 'gi'), '[REDACTED]');
  }, redactSensitiveCarrierText(text));
  if (
    problem &&
    typeof problem === 'object' &&
    ('title' in problem ||
      'detail' in problem ||
      'globalTransactionId' in problem ||
      'httpMessage' in problem)
  ) {
    const p = problem as HlProblemResponse & {
      httpCode?: string | number;
      httpMessage?: string;
      moreInformation?: string;
    };
    const parsedHttpCode =
      typeof p.status === 'number'
        ? p.status
        : p.httpCode
        ? Number(p.httpCode)
        : fallbackStatus;
    const status = Number.isFinite(parsedHttpCode) ? parsedHttpCode : fallbackStatus;
    const rawDetail =
      p.detail ||
      p.moreInformation ||
      p.title ||
      p.httpMessage ||
      'Lỗi từ Hapag-Lloyd Prices API';
    const detail = redact(String(rawDetail));
    const transactionId = typeof p.globalTransactionId === 'string' ? redact(p.globalTransactionId) : undefined;
    const txId = transactionId || (typeof p.instance === 'string' ? redact(p.instance) : undefined);
    // Spec: 409 = "Business Error" (a carrier refusal, not a malformed request).
    const category =
      status === 401 || status === 403
        ? 'AUTH_ERROR'
        : status === 429
        ? 'RATE_LIMIT'
        : status === 409
        ? 'BUSINESS_RESTRICTION'
        : status >= 400 && status < 500
        ? 'VALIDATION_ERROR'
        : 'API_ERROR';

    return {
      carrierCode: 'HLCU',
      carrierName: 'Hapag-Lloyd',
      category,
      code:
        status === 401 || status === 403
          ? `AUTH_HTTP_${status}`
          : status === 429
          ? 'RATE_LIMIT_HTTP_429'
          : status === 409
          ? 'BUSINESS_HTTP_409'
          : `HTTP_${status}`,
      httpStatus: status,
      providerCorrelationReference: txId,
      globalTransactionId: transactionId,
      messageVi:
        status === 401 || status === 403
          ? `Xác thực Hapag-Lloyd Prices API thất bại (${status}): ${detail}${
              transactionId
                ? ` [globalTransactionId: ${transactionId}]`
                : ''
            }`
          : status === 429
          ? `Vượt giới hạn tần suất gọi Hapag-Lloyd Prices API (429): ${detail}`
          : `Hapag-Lloyd Prices API trả về lỗi (${status}): ${detail}${
              transactionId
                ? ` [globalTransactionId: ${transactionId}]`
                : ''
            }`,
      technicalDetail: detail,
    };
  }

  const rawMsg =
    problem instanceof Error ? problem.message : String(problem || 'Unknown error');
  const msg = redact(rawMsg);
  const isTimeout =
    msg.toLowerCase().includes('timeout') || msg.toLowerCase().includes('abort');
  // Classified by the real HTTP status even without a JSON Problem body
  // (e.g. a gateway HTML 409 page): 409 is the carrier's business refusal.
  const category =
    fallbackStatus === 401 || fallbackStatus === 403
      ? 'AUTH_ERROR'
      : fallbackStatus === 429
      ? 'RATE_LIMIT'
      : fallbackStatus === 409
      ? 'BUSINESS_RESTRICTION'
      : isTimeout
      ? 'TIMEOUT'
      : 'API_ERROR';

  return {
    carrierCode: 'HLCU',
    carrierName: 'Hapag-Lloyd',
    category,
    code: isTimeout
      ? 'PRICES_TIMEOUT'
      : fallbackStatus === 401 || fallbackStatus === 403
      ? `AUTH_HTTP_${fallbackStatus}`
      : fallbackStatus === 429
      ? 'RATE_LIMIT_HTTP_429'
      : fallbackStatus === 409
      ? 'BUSINESS_HTTP_409'
      : `HTTP_${fallbackStatus}`,
    httpStatus: fallbackStatus,
    messageVi: `Không thể truy vấn báo giá Hapag-Lloyd: ${msg}`,
    technicalDetail: msg,
  };
}

/**
 * Validates and builds a `QuotationFromOfferRequest` (`POST /quotations`) per `Prices API-v2.1.4.yaml` (lines 674-701).
 * Note: Per YAML line 359, `QUICK_QUOTES_SPOT` offers cannot be converted into a quotation via `POST /quotations`!
 */
export function buildAndValidateHapagQuotationRequest(
  req: NormalizedQuotationCreateRequest,
  options?: { strictLiveMode?: boolean; previewOnly?: boolean }
):
  | { valid: true; payload: HlQuotationFromOfferRequest }
  | { valid: false; error: NormalizedCarrierError } {
  const strictLiveMode = Boolean(options?.strictLiveMode);
  // A preview builds the payload for review and never reaches the carrier; sending requires userConfirmed.
  if (!options?.previewOnly && !req.userConfirmed) {
    return {
      valid: false,
      error: {
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        category: 'VALIDATION_ERROR',
        code: 'QUOTATION_USER_CONFIRMATION_REQUIRED',
        property: 'userConfirmed',
        messageVi:
          'Bắt buộc phải có xác nhận chủ động từ người dùng (userConfirmed=true) trước khi tạo Quotation.',
        technicalDetail:
          'Explicit user confirmation (userConfirmed=true) is required before calling POST /quotations.',
      },
    };
  }

  const offerId = (req.offerId || '').trim();
  if (!offerId) {
    return {
      valid: false,
      error: {
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        category: 'VALIDATION_ERROR',
        code: 'QUOTATION_MISSING_OFFER_ID',
        property: 'offerId',
        messageVi: 'Thiếu mã tham chiếu báo giá (offerId / carrierOfferRequestReference) để khởi tạo Quotation.',
        technicalDetail: 'offerId is required in QuotationFromOfferRequest.',
      },
    };
  }

  // Per YAML line 359: Can I generate a quotation for a Quick Quotes Spot offer? No.
  if (req.productType === 'QUICK_QUOTES_SPOT') {
    return {
      valid: false,
      error: {
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        category: 'BUSINESS_RESTRICTION',
        code: 'QUOTATION_NOT_SUPPORTED_FOR_SPOT',
        property: 'offerId',
        messageVi:
          'Theo quy định của Hapag-Lloyd Prices API v2.1.4, sản phẩm Quick Quotes Spot (QQS) không hỗ trợ tạo Quotation qua endpoint POST /quotations (chỉ áp dụng cho Quick Quotes).',
        technicalDetail:
          'Quick Quotes Spot offers cannot be converted into a Quotation via POST /quotations per Prices API v2.1.4 FAQ.',
      },
    };
  }

  const rawCustomerIdentifier = (req.customerIdentifier || '').trim();
  if (strictLiveMode) {
    if (
      !rawCustomerIdentifier ||
      rawCustomerIdentifier.toLowerCase() === 'contact-17@example.test' ||
      rawCustomerIdentifier.toLowerCase().endsWith('.demo') ||
      !EMAIL_REGEX.test(rawCustomerIdentifier)
    ) {
      return {
        valid: false,
        error: {
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          category: 'VALIDATION_ERROR',
          code: 'QUOTATION_MISSING_LIVE_CUSTOMER_IDENTIFIER',
          property: 'customerIdentifier',
          messageVi:
            'Chế độ LIVE yêu cầu email tài khoản khách hàng thực tế (customerIdentifier) để tạo Quotation chính thức.',
          technicalDetail: 'Valid non-demo customerIdentifier email is required in LIVE mode.',
        },
      };
    }
  } else if (rawCustomerIdentifier && !EMAIL_REGEX.test(rawCustomerIdentifier)) {
    return {
      valid: false,
      error: {
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        category: 'VALIDATION_ERROR',
        code: 'QUOTATION_INVALID_CUSTOMER_IDENTIFIER',
        property: 'customerIdentifier',
        messageVi: `Email tài khoản khách hàng (customerIdentifier="${rawCustomerIdentifier}") không hợp lệ.`,
        technicalDetail: 'customerIdentifier must be a valid email address.',
      },
    };
  }

  const rawReceivingEmail = req.receivingEmail ? req.receivingEmail.trim() : undefined;
  if (rawReceivingEmail && !EMAIL_REGEX.test(rawReceivingEmail)) {
    return {
      valid: false,
      error: {
        carrierCode: 'HLCU',
        carrierName: 'Hapag-Lloyd',
        category: 'VALIDATION_ERROR',
        code: 'QUOTATION_INVALID_RECEIVING_EMAIL',
        property: 'receivingEmail',
        messageVi: `Email nhận báo giá (receivingEmail="${rawReceivingEmail}") không đúng định dạng.`,
        technicalDetail: 'receivingEmail must be a valid email address.',
      },
    };
  }

  const selections = req.selectedValueAddedServices || [];
  // The carrier contract identifies VAS by UUID. Never send an internal/synthetic id in LIVE.
  if (strictLiveMode && selections.some(({ vasId }) =>
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(vasId))) {
    return unsupportedLiveVas('The selected service does not have a carrier UUID.');
  }

  const payload: HlQuotationFromOfferRequest = {
    offerId,
    customerIdentifier: rawCustomerIdentifier,
    ...(rawReceivingEmail ? { receivingEmail: rawReceivingEmail } : {}),
    // The equipment key stays in GFL validation and review. We send only vasId;
    // the LIVE routing behavior of omitted VAS services has not been verified.
    ...(selections.length > 0
      ? { selectedValueAddedServices: selections.map(({ vasId }) => ({ vasId })) }
      : {}),
  };

  return { valid: true, payload };
}

function unsupportedLiveVas(detail: string): { valid: false; error: NormalizedCarrierError } {
  return {
    valid: false,
    error: {
      carrierCode: 'HLCU',
      carrierName: 'Hapag-Lloyd',
      category: 'VALIDATION_ERROR',
      code: 'QUOTATION_UNSUPPORTED_LIVE_VAS',
      property: 'selectedValueAddedServices',
      messageVi: 'Không thể xác định chính xác phạm vi VAS để gửi cho hãng. Kiểm tra lại dịch vụ và tra cứu giá trước khi tạo Quotation.',
      technicalDetail: detail,
    },
  };
}

/**
 * Checks optional VAS selections against what the server-verified offer actually priced:
 * every vasId must belong to the offer and be requested for that rate's ISO size type.
 */
export function validateSelectedValueAddedServices(
  offer: DemoFreightRateOffer,
  selected: NormalizedQuotationCreateRequest['selectedValueAddedServices'],
  live = false,
):
  | { valid: true; selected: NonNullable<NormalizedQuotationCreateRequest['selectedValueAddedServices']> }
  | { valid: false; error: NormalizedCarrierError } {
  const invalid = (detail: string): { valid: false; error: NormalizedCarrierError } => ({
    valid: false,
    error: {
      carrierCode: 'HLCU',
      carrierName: 'Hapag-Lloyd',
      category: 'VALIDATION_ERROR',
      code: 'QUOTATION_INVALID_VAS_SELECTION',
      property: 'selectedValueAddedServices',
      messageVi:
        'Dịch vụ giá trị gia tăng (VAS) đã chọn không thuộc Offer này. Tra cứu lại giá và chọn lại VAS.',
      technicalDetail: detail,
    },
  });
  if (selected === undefined || selected === null) selected = [];
  if (!Array.isArray(selected)) return invalid('selectedValueAddedServices must be an array.');
  const offered = new Map<string, Set<string>>();
  const required: Array<{ vasId: string; requestedEquipmentSizeType: string }> = [];
  for (const rate of Object.values(offer.equipmentRates || {})) {
    if (!rate) continue;
    const size = rate.isoEquipmentSizeType || UI_TO_ISO_EQUIPMENT_MAP[rate.equipmentType];
    for (const vas of rate.valueAddedServices || []) {
      if (vas.selectionAvailable === false || !size) {
        if (vas.included) return invalid('A mandatory service lacks a carrier selection reference or equipment identity.');
        continue;
      }
      const sizes = offered.get(vas.vasId) ?? new Set<string>();
      sizes.add(size);
      offered.set(vas.vasId, sizes);
      // Prices API ValueAddedService.included explicitly means it must be in the quotation.
      if (vas.included) required.push({ vasId: vas.vasId, requestedEquipmentSizeType: size });
    }
  }
  const seen = new Set<string>();
  const result: Array<{ requestedEquipmentSizeType: string; vasId: string }> = [];
  for (const item of [...required, ...selected]) {
    const vasId = typeof item?.vasId === 'string' ? item.vasId.trim() : '';
    const size = typeof item?.requestedEquipmentSizeType === 'string' ? item.requestedEquipmentSizeType.trim() : '';
    if (!vasId || !size) return invalid('Each selection needs vasId and requestedEquipmentSizeType.');
    const sizes = offered.get(vasId);
    if (!sizes) return invalid(`vasId ${vasId} is not offered by the verified offer.`);
    if (sizes.size > 0 && !sizes.has(size))
      return invalid(`vasId ${vasId} is not offered for equipment size ${size}.`);
    const key = `${vasId}|${size}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ requestedEquipmentSizeType: size, vasId });
  }
  if (live && result.length) {
    const sizesById = new Map<string, Set<string | undefined>>();
    for (const rate of [...Object.values(offer.equipmentRates), ...Object.values(offer.referenceEquipmentRates || {})]) {
      if (!rate) continue;
      const size = rate.isoEquipmentSizeType || UI_TO_ISO_EQUIPMENT_MAP[rate.equipmentType];
      for (const service of rate.valueAddedServices || []) {
        const id = service.vasId.trim().toLowerCase();
        const sizes = sizesById.get(id) || new Set();
        sizes.add(size);
        sizesById.set(id, sizes);
      }
    }
    // Sending only vasId cannot express an equipment choice when that id spans sizes.
    if (result.some(({ vasId }) => sizesById.get(vasId.toLowerCase())?.size !== 1))
      return unsupportedLiveVas('A selected carrier VAS id is not unique to one equipment size in this offer.');
  }
  return { valid: true, selected: result };
}

/**
 * Normalizes `QuotationFromOfferResponse` (`POST /quotations`, any 2xx) into `NormalizedQuotationResult`.
 */
export function normalizeHapagQuotationResponse(
  response: HlQuotationFromOfferResponse | unknown,
  req: HlQuotationFromOfferRequest,
  sourceMode: 'MOCK' | 'LIVE' = 'MOCK'
): {
  quotation?: NormalizedQuotationResult;
  errors: NormalizedCarrierError[];
} {
  const errors: NormalizedCarrierError[] = [];
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    errors.push({
      carrierCode: 'HLCU',
      carrierName: 'Hapag-Lloyd',
      category: 'API_ERROR',
      code: 'QUOTATION_INVALID_RESPONSE',
      messageVi: 'Phản hồi tạo Quotation từ Hapag-Lloyd không đúng định dạng JSON.',
      technicalDetail: 'QuotationFromOfferResponse is null, an array, or not an object.',
    });
    return { errors };
  }

  const resObj = response as HlQuotationFromOfferResponse;
  if (
    typeof resObj.quotationNumber !== 'string' ||
    !resObj.quotationNumber.trim() ||
    typeof resObj.validFrom !== 'string' ||
    !resObj.validFrom.trim() ||
    Number.isNaN(Date.parse(resObj.validFrom)) ||
    typeof resObj.validTo !== 'string' ||
    !resObj.validTo.trim() ||
    Number.isNaN(Date.parse(resObj.validTo))
  ) {
    errors.push({
      carrierCode: 'HLCU',
      carrierName: 'Hapag-Lloyd',
      category: 'API_ERROR',
      code: 'QUOTATION_MISSING_REQUIRED_FIELDS',
      messageVi: 'Phản hồi Quotation từ Hapag-Lloyd thiếu quotationNumber hoặc thời hạn hiệu lực hợp lệ (validFrom/validTo).',
      technicalDetail: 'QuotationFromOfferResponse requires valid quotationNumber, validFrom, validTo.',
    });
    return { errors };
  }

  return {
    quotation: {
      carrierCode: 'HLCU',
      carrierName: 'Hapag-Lloyd',
      sourceMode,
      sourceLabelVi:
        sourceMode === 'LIVE'
          ? 'Quotation chính thức (Hapag-Lloyd LIVE API)'
          : 'Quotation mô phỏng (DEMO)',
      offerId: req.offerId,
      quotationNumber: resObj.quotationNumber.trim(),
      validFrom: resObj.validFrom,
      validTo: resObj.validTo,
      expiryDate: resObj.expiryDate,
      customerIdentifier: req.customerIdentifier,
      receivingEmail: req.receivingEmail,
      createdAt: new Date().toISOString(),
    },
    errors,
  };
}

/**
 * ============================================================================
 * HAPAG-LLOYD PRICES API v2.1.4 LIVE HTTP CLIENT
 * Technical Source of Truth: `Prices API-v2.1.4.yaml`
 * - Server: `https://api.hlag.com/hlag/external/v2/quotation-booking-engine/external`
 * - Paths: `POST /prices` & `POST /quotations` — spec says 201; the real API
 *   answers 200 (pilot 2026-11-11). Any 2xx with a valid body is success.
 * - Security headers: `X-IBM-Client-Id`, `X-IBM-Client-Secret`
 * ============================================================================
 */

export interface HapagLloydPricesHttpClientConfig {
  baseUrl?: string;
  clientId?: string;
  clientSecret?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class HapagLloydPricesHttpClient {
  private readonly baseUrl: string;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: HapagLloydPricesHttpClientConfig) {
    this.baseUrl = (config.baseUrl || HL_PRICES_PRODUCTION_SERVER_URL).replace(
      /\/+$/,
      ''
    );
    this.clientId = (config.clientId || '').trim();
    this.clientSecret = (config.clientSecret || '').trim();
    this.timeoutMs =
      typeof config.timeoutMs === 'number' && config.timeoutMs > 0
        ? config.timeoutMs
        : 20000;
    this.fetchImpl = config.fetchImpl || simulationFetch;
  }

  public isConfigured(): boolean {
    return Boolean(this.clientId && this.clientSecret);
  }

  public getBaseUrl(): string {
    return this.baseUrl;
  }

  /**
   * Executes `POST /prices` against the Hapag-Lloyd Prices API v2.1.4 server.
   */
  public async postPrices(
    payload: HlOfferRequest,
    externalSignal?: AbortSignal
  ): Promise<
    | { ok: true; status: number; data: HlOfferResponse }
    | { ok: false; error: NormalizedCarrierError }
  > {
    return this.executePost<HlOfferResponse>('/prices', payload, externalSignal);
  }

  /**
   * Executes `POST /quotations` against the Hapag-Lloyd Prices API v2.1.4 server.
   */
  public async postQuotations(
    payload: HlQuotationFromOfferRequest,
    externalSignal?: AbortSignal
  ): Promise<
    | { ok: true; status: number; data: HlQuotationFromOfferResponse }
    | { ok: false; error: NormalizedCarrierError }
  > {
    const result = await this.executePost<HlQuotationFromOfferResponse>(
      '/quotations', payload, externalSignal
    );
    if (!result.ok) {
      const error = result.error;
      const uncertain = error.category !== 'AUTH_ERROR' &&
        error.category !== 'VALIDATION_ERROR' && error.code !== 'PRICES_REQUEST_ABORTED' &&
        (error.category === 'TIMEOUT' || !error.httpStatus || error.httpStatus >= 500 ||
          error.code === 'PRICES_MALFORMED_JSON' || error.code === 'PRICES_INVALID_RESPONSE_SCHEMA');
      if (uncertain) return {
        ok: false,
        error: {
          ...error, outcomeUnknown: true, code: 'QUOTATION_OUTCOME_UNKNOWN',
          messageVi: 'Chưa xác định kết quả tạo Quotation; không tự thử lại. Kiểm tra với hãng trước khi gửi yêu cầu mới.',
        },
      };
    } else {
      const checked = normalizeHapagQuotationResponse(result.data, payload, 'LIVE');
      if (!checked.quotation) return {
        ok: false,
        error: {
          ...checked.errors[0], outcomeUnknown: true,
          messageVi: 'Phản hồi tạo Quotation không đầy đủ; kiểm tra với hãng trước khi thử lại.',
        },
      };
      // Spec v2.1.4 documents 201 + Location + Expires, but the real API answered
      // HTTP 200 with only `expires` (pilot 2026-11-11). Any 2xx with a valid body
      // (quotationNumber, validFrom, validTo) is a created quotation — reporting it
      // as a failure would invite a retry that creates a duplicate + emailed PDF.
      // Location/Expires are optional; expiry prefers body `expiryDate`.
      const expiresHeader = result.quotationAcknowledgement?.expires?.trim();
      const data: HlQuotationFromOfferResponse = {
        ...result.data,
        expiryDate:
          (typeof result.data.expiryDate === 'string' && result.data.expiryDate.trim()) ||
          expiresHeader ||
          undefined,
      };
      return { ok: true, status: result.status, data };
    }
    return result;
  }

  private async executePost<T>(
    endpointPath: '/prices' | '/quotations',
    bodyPayload: HlOfferRequest | HlQuotationFromOfferRequest,
    externalSignal?: AbortSignal
  ): Promise<
    | { ok: true; status: number; data: T;
        quotationAcknowledgement?: { location: string | null; expires: string | null } }
    | { ok: false; error: NormalizedCarrierError }
  > {
    const sensitive = [bodyPayload.customerIdentifier, this.clientId, this.clientSecret];
    if (!this.isConfigured()) {
      return {
        ok: false,
        error: {
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          category: 'AUTH_ERROR',
          code: 'PRICES_CREDENTIALS_MISSING',
          messageVi:
            'Chưa cấu hình thông tin xác thực Hapag-Lloyd Prices API (X-IBM-Client-Id / X-IBM-Client-Secret) trên máy chủ.',
          technicalDetail:
            'Missing HAPAG_LLOYD_CLIENT_ID or HAPAG_LLOYD_CLIENT_SECRET for LIVE Prices HTTP request.',
        },
      };
    }

    const url = `${this.baseUrl}${endpointPath}`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeoutMs);

    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        clearTimeout(timeoutId);
        return {
          ok: false,
          error: {
            carrierCode: 'HLCU',
            carrierName: 'Hapag-Lloyd',
            category: 'TIMEOUT',
            code: 'PRICES_REQUEST_ABORTED',
            messageVi: 'Yêu cầu báo giá Hapag-Lloyd đã bị hủy (Request Cancelled).',
            technicalDetail: 'AbortSignal was already aborted before HTTP call.',
          },
        };
      }
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'X-IBM-Client-Id': this.clientId,
          'X-IBM-Client-Secret': this.clientSecret,
        },
        body: JSON.stringify(bodyPayload),
        signal: controller.signal,
      });

      const rawText = await response.text();
      let parsedBody: unknown = undefined;
      if (rawText.trim().length > 0) {
        try {
          parsedBody = JSON.parse(rawText);
        } catch {
          if (!response.ok) {
            return {
              ok: false,
              error: normalizeHapagPricesProblem(
                new Error(
                  `HTTP ${response.status} non-JSON response from ${endpointPath}`
                ),
                response.status,
                sensitive,
              ),
            };
          }
          return {
            ok: false,
            error: {
              carrierCode: 'HLCU',
              carrierName: 'Hapag-Lloyd',
              category: 'API_ERROR',
              code: 'PRICES_MALFORMED_JSON',
              httpStatus: response.status,
              messageVi:
                'Phản hồi từ Hapag-Lloyd Prices API không đúng định dạng JSON hợp lệ.',
              technicalDetail: `Malformed JSON payload returned from ${endpointPath} (HTTP ${response.status}).`,
            },
          };
        }
      }

      if (!response.ok) {
        return {
          ok: false,
          error: normalizeHapagPricesProblem(
            parsedBody || {
              status: response.status,
              title: response.statusText || `HTTP ${response.status}`,
            },
            response.status,
            sensitive,
          ),
        };
      }

      if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
        return {
          ok: false,
          error: {
            carrierCode: 'HLCU',
            carrierName: 'Hapag-Lloyd',
            category: 'API_ERROR',
            code: 'PRICES_INVALID_RESPONSE_SCHEMA',
            httpStatus: response.status,
            messageVi:
              'Phản hồi từ Hapag-Lloyd Prices API không đúng cấu trúc đối tượng JSON theo đặc tả OpenAPI.',
            technicalDetail: `Expected JSON object from ${endpointPath}, received ${typeof parsedBody}.`,
          },
        };
      }

      return {
        ok: true,
        status: response.status,
        data: parsedBody as T,
        ...(endpointPath === '/quotations' ? {
          quotationAcknowledgement: {
            location: response.headers.get('Location'),
            expires: response.headers.get('Expires'),
          },
        } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        error: normalizeHapagPricesProblem(err, 503, sensitive),
      };
    } finally {
      clearTimeout(timeoutId);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  }
}
