export type ModuleId =
  | 'planner'
  | 'requests'
  | 'watchlist'
  | 'tracking'
  | 'exceptions'
  | 'executive'
  | 'rates'
  | 'settings';

export const OPTIMIZATION_PRIORITIES = [
  'SHORTEST_TRANSIT',
  'EARLIEST_ETA',
  'FEWEST_TRANSSHIPMENTS',
  'EARLIEST_ETD',
  'LOWEST_PRICE',
  'BEST_BALANCE',
] as const;
export type OptimizationPriority = (typeof OPTIMIZATION_PRIORITIES)[number];
export function isOptimizationPriority(
  value: unknown,
): value is OptimizationPriority {
  return (
    typeof value === 'string' &&
    (OPTIMIZATION_PRIORITIES as readonly string[]).includes(value)
  );
}

export type ServiceMode = 'CY/CY' | 'CY/SD' | 'SD/CY' | 'SD/SD';

export type ContainerEquipmentType = '20GP' | '40GP' | '40HC';

export type QuoteProductType = 'QUICK_QUOTES' | 'QUICK_QUOTES_SPOT';
export type QuoteOfferSelection = { productType: QuoteProductType; offerId: string };

export type QuoteProductFilter = 'ALL' | QuoteProductType;

/**
 * MULTI-CARRIER IDENTIFIERS
 * Keeps shipping line identity strictly separate from operating vessel identity.
 */
export type CarrierCode =
  | 'HLCU'
  | 'MAEU'
  | 'ONEY'
  | 'CMDU'
  | 'COSU'
  | 'MSCU'
  | string;

export type CarrierFilter = 'ALL' | CarrierCode;

export type CarrierIntegrationMode = 'MOCK' | 'LIVE';

export type CarrierConnectionState =
  | 'DEMO_MOCK_ACTIVE'
  | 'CREDENTIALS_CONFIGURED_UNVERIFIED'
  | 'LIVE_ENABLED_UNVERIFIED'
  | 'LIVE_VERIFIED'
  | 'UNAVAILABLE';

/**
 * Phase 2 truthful endpoint-level connection states:
 * - NOT_CONFIGURED: Client ID or Client Secret is not configured on the backend.
 * - CONFIGURED_UNVERIFIED: Credentials are present on the backend, but no live API call has been verified yet.
 * - AUTHORIZED: Gateway accepted credentials (not 401/403), e.g. business restriction or validation response.
 * - LIVE_VERIFIED: Actual successful live business API response (HTTP 200/201) verified at runtime.
 */
export type EndpointConnectionState =
  | 'NOT_CONFIGURED'
  | 'CONFIGURED_UNVERIFIED'
  | 'AUTHORIZED'
  | 'LIVE_VERIFIED';

export interface CarrierEndpointIntegrationStatus {
  endpointId: 'COMMERCIAL_SCHEDULES' | 'PRICES_AND_QUOTATIONS';
  labelVi: string;
  mode: CarrierIntegrationMode;
  connectionState: EndpointConnectionState;
  credentialsConfigured?: boolean;
  liveVerifiedRuntime?: boolean;
  statusLabelVi: string;
  baseUrl: string;
  lastVerifiedAt?: string;
  lastHttpStatus?: number;
  lastErrorMessageVi?: string;
}

export interface CarrierCapabilities {
  supportsPointToPointSchedule: boolean;
  supportsVesselSchedule: boolean;
  supportsQuickQuotes: boolean;
  supportsQuickQuotesSpot: boolean;
  supportsTrackAndTrace: boolean;
}

export interface CarrierDefinition {
  code: CarrierCode;
  name: string;
  shortName: string;
  sourceProvider: string;
  mode?: CarrierIntegrationMode;
  connectionState?: CarrierConnectionState;
  capabilities?: CarrierCapabilities;
}

export interface PortRef {
  unlocode: string;
  name: string;
  country: string;
  timezone: string;
  terminals: string[];
}

export interface TransportLeg {
  legSequence: number;
  role: "FEEDER" | "MOTHER" | "DIRECT";
  vesselName: string;
  imoNumber: string;
  voyageNumber: string;
  polCode: string;
  polName: string;
  originTerminal?: string;
  originSmdgCode?: string;
  podCode: string;
  podName: string;
  destinationTerminal?: string;
  destinationSmdgCode?: string;
  etd: string; // YYYY-MM-DD HH:mm
  etdTimezone: string;
  eta: string; // YYYY-MM-DD HH:mm
  etaTimezone: string;
  transitDays?: number;
  modeOfTransport?: "VESSEL" | "BARGE" | "RAIL" | "TRUCK" | string;
  universalServiceReference?: string;
  carrierServiceCode?: string;
  carrierServiceName?: string;
  operatorCarrierCode?: string;
  /** DCSA `servicePartners[].carrierImportVoyageNumber`; `voyageNumber` is the export voyage. */
  importVoyageNumber?: string;
  /** DCSA `vessel.isDummyVessel`: no vessel assigned yet (a missing IMO is stored as '0000000'). */
  isDummyVessel?: boolean;
  /** Prices `Leg.vesselFlag` / `vesselCallSign` (offer-routing options only). */
  vesselFlag?: string;
  vesselCallSign?: string;
}

export interface CutOffMilestone {
  code: 'FCL' | 'VGM' | 'DOC' | 'DGD' | string;
  dcsaCode?: string; // e.g., 'FCO' | 'VCO' | 'DCO' | 'DGC' | 'ECP' | 'EFC' | 'LCO'
  name: string;
  timestamp?: string; // If provided in snapshot
  timezone?: string;
  status: 'PROVIDED_IN_SNAPSHOT' | 'NOT_IN_SNAPSHOT';
  standardDefinition: string;
}

export interface ScheduleOption {
  id: string;
  optionLabel: string; // e.g., "Option A"
  corridorKey: string; // e.g., "VNHPH-DEHAM"
  // Explicit Multi-Carrier Identity (never inferred from vessel name)
  carrierCode: CarrierCode; // e.g., "HLCU" | "MAEU"
  carrierName: string; // e.g., "Hapag-Lloyd" | "Maersk"
  sourceProvider: string; // e.g., "HAPAG_LLOYD_DEMO" | "MAERSK_DEMO"
  sourceMode?: CarrierIntegrationMode; // 'MOCK' | 'LIVE'
  sourceLabelVi?: string; // e.g., "Dữ liệu mô phỏng (DEMO)"
  solutionNumber?: number;
  receiptTypeAtOrigin?: "CY" | "SD" | "CFS";
  deliveryTypeAtDestination?: "CY" | "SD" | "CFS";
  vesselName: string; // Actual main operating vessel name
  voyageNumber: string; // Actual main voyage identifier
  dataSource: "HISTORICAL_SNAPSHOT_DEMO" | "LIVE_API";
  snapshotDate: string;
  pol: PortRef;
  pod: PortRef;
  originTerminal?: string;
  destinationTerminal?: string;
  etd: string; // "2026-10-25 14:30"
  etdTimezone: string; // "UTC+7"
  eta: string; // "2026-11-27 15:00"
  etaTimezone: string; // "UTC+1"
  transitDays?: number;
  transshipmentCount?: number;
  transshipmentPort?: string;
  transshipmentLocode?: string;
  transshipmentDwellHours?: number;
  feederVessel?: string;
  feederVoyage?: string;
  motherVessel: string;
  motherVoyage: string;
  serviceMode: ServiceMode;
  legs: TransportLeg[];
  cutOffs: CutOffMilestone[];
  notes?: string;
  /**
   * API that produced the itinerary. 'PRICES' = an option built from the
   * carrier's offer routing (`Offer.legs[]`) because no single schedule matches
   * (see shared/shipmentOptions.ts). Absent = Schedules.
   */
  routeSource?: "SCHEDULES" | "PRICES";
  /** Offer-routing options: the Prices routing identity and the offers behind it. */
  routingKey?: string;
  sourceOfferIds?: string[];
  /** MOCK demo timeline: whole days the seeded demo record was moved (shared/demoTimeline.ts). */
  demoShiftDays?: number;
}

/**
 * Normalized Vessel Schedule from DCSA `GET /vessel-schedules` (`ServiceSchedule[]`)
 */
export interface NormalizedTransportCall {
  transportCallReference: string;
  portVisitReference?: string;
  unlocode: string;
  locationName: string;
  facilitySMDGCode?: string;
  carrierImportVoyageNumber: string;
  carrierExportVoyageNumber?: string;
  universalImportVoyageReference?: string;
  universalExportVoyageReference?: string;
  arrivalDateTime?: string; // port wall-clock "YYYY-MM-DD HH:mm"
  arrivalTimezone?: string; // offset of arrivalDateTime, e.g. "UTC+1" (from the DCSA timestamp)
  arrivalClassifierCode?: 'PLN' | 'EST' | 'ACT' | string;
  departureDateTime?: string;
  departureTimezone?: string;
  departureClassifierCode?: 'PLN' | 'EST' | 'ACT' | string;
  cutOffs: CutOffMilestone[];
}

export interface NormalizedVesselSchedule {
  id: string;
  carrierCode: CarrierCode;
  carrierName: string;
  sourceMode: CarrierIntegrationMode;
  sourceLabelVi: string;
  carrierServiceCode: string;
  carrierServiceName: string;
  universalServiceReference?: string;
  isDummyVessel: boolean;
  vesselName: string;
  vesselIMONumber?: string;
  vesselFlag?: string;
  vesselCallSign?: string;
  operatorCarrierCode?: string;
  transportCalls: NormalizedTransportCall[];
}

/**
 * Normalized routing leg inside a Hapag-Lloyd Prices API `Offer`
 */
export interface NormalizedOfferLeg {
  sequenceNumber: number;
  modeOfTransport?: string;
  departureLocode?: string;
  departureLocationName?: string;
  departureDateTime: string;
  arrivalLocode?: string;
  arrivalLocationName?: string;
  arrivalDateTime: string;
  vesselName?: string;
  vesselImoNumber?: string;
  vesselCallSign?: string;
  vesselFlag?: string;
  vesselYearBuilt?: number;
  scheduleVoyageNumber?: string;
  carrierServiceName?: string;
}

/**
 * FREIGHT RATE INTELLIGENCE TYPES (Simulated Demo Pricing Fixtures & Normalized Carrier Offers)
 */
export interface NormalizedValueAddedService {
  vasId: string;
  /** False when a carrier service lacks an actual selection reference. Display only. */
  selectionAvailable?: boolean;
  productConfiguratorVasId?: string;
  vasCode: string;
  name: string;
  description?: string;
  vasDescription: string;
  vasGroup?: string;
  included?: boolean;
  freetimeDays?: number;
  isCombinable?: boolean;
  isMultipackage?: boolean;
  amount?: number;
  currency?: string;
  unitOfMeasure?: string;
  rateBaseType?: 'CONTAINER' | 'CARGO_ITEM' | 'DOCUMENT' | string;
  chargeable?: boolean;
  vasRates?: FreightChargeLine[];
}

export interface FreightChargeLine {
  code: string; // e.g., "SEA", "OCF", "MFR", "ETS", "THD", "CSF"
  name: string; // e.g., "Ocean Freight (Cước biển cơ bản)"
  category: 'OCEAN_FREIGHT' | 'SURCHARGE_INCLUDED' | 'SURCHARGE_EXCLUDED';
  amount?: number; // Undefined if unknown/unquantified in partial quote
  currency: 'USD' | 'EUR' | 'VND' | string;
  basis: 'PER_CONTAINER' | 'PER_BL' | 'PER_CARGO_ITEM';
  includedInComparableTotal: boolean;
  alreadyIncludedInLumpSum?: boolean;
  note?: string;
  // Normalized Prices API fields
  seaFreightIndicator?: boolean;
  included?: boolean;
  chargeable?: boolean;
  subjectToGri?: boolean;
  unitOfMeasure?: string; // UnitOfMeasure enum e.g. "CONTAINER", "BL", "PERCENT"
  rateBaseType?: 'CONTAINER' | 'CARGO_ITEM' | 'DOCUMENT';
  locationProposal?:
    | 'BASE_PORT_FROM'
    | 'BASE_PORT_TO'
    | 'MAIN_CARRIAGE'
    | 'ON_CARRIAGE'
    | 'PC_CARRIAGE';
  motDirectionIndicator?: 'LOCAL' | 'PRE' | 'POST';
  pcIndicator?: 'PREPAID' | 'COLLECT';
}

export interface EquipmentRateBreakdown {
  equipmentType: ContainerEquipmentType;
  isoEquipmentSizeType?: string; // e.g., '22GP' | '42GP' | '45GP'
  currency?: string; // Preserves equipment-specific currency identity (e.g., 'USD', 'EUR', 'GBP')
  /** Quantified, single-currency container subtotal; does not imply USD or equivalent fee scope. */
  isComparableInCurrency?: boolean;
  isCompleteComparable?: boolean;
  incomparabilityReason?: string;
  oceanFreight: number;
  comparableUnitRate: number; // Per container amount in equipment currency
  charges: FreightChargeLine[];
  valueAddedServices?: NormalizedValueAddedService[];
  cancellationFeeAmount?: number;
  cancellationFeeCurrency?: string;
  cancellationFeeUoM?: string;
  noShowFeeAmount?: number;
  noShowFeeCurrency?: string;
  noShowFeeUoM?: string;
  compensationFeeAmount?: number;
  compensationFeeCurrency?: string;
  compensationFeeUoM?: string;
}

export interface DemoFreightRateOffer {
  id: string;
  scheduleId: string; // Explicit link to ScheduleOption.id (empty string if no proven applicable schedule reference)
  // Explicit Carrier Identity on Freight Rate
  carrierCode: CarrierCode;
  carrierName: string;
  sourceProvider: string;
  sourceMode?: CarrierIntegrationMode; // 'MOCK' | 'LIVE'
  sourceLabelVi?: string; // e.g., "Báo giá mô phỏng (DEMO)"
  carrierPriceRequestReference?: string;
  carrierOfferRequestReference?: string;
  polCode: string;
  podCode: string;
  portOfLoading?: string;
  portOfDischarge?: string;
  placeOfReceiptDate?: string;
  placeOfDeliveryDateTime?: string;
  portOfLoadingDateTime?: string;
  portOfDischargeDateTime?: string;
  receiptTypeAtOrigin?: 'CY' | 'SD';
  deliveryTypeAtDestination?: 'CY' | 'SD';
  transitTimeDays?: number;
  /** Prices API: the carrier quoted a neighbouring "twin city" instead of the requested place. */
  isOriginLocationExchangedWithTwinCity?: boolean;
  isDestinationLocationExchangedWithTwinCity?: boolean;
  cutOffDateTime?: string;
  documentationClosureDateTime?: string;
  verifiedGrossMassDateTime?: string;
  legs?: NormalizedOfferLeg[];
  /** DG declaration this offer was priced with (Prices FAQ: flag / IMO / UN → DGP estimate; final at booking). */
  dangerousGoods?: {
    imoClass?: string;
    unNumber?: string;
    requestMode: 'FLAG_ONLY' | 'IMO_CLASS' | 'UN_NUMBER';
  };
  productType: QuoteProductType;
  productLabel: 'Quick Quotes' | 'Quick Quotes Spot';
  currency: 'USD' | 'EUR' | string;
  rateBasisLabel: string; // e.g., "/ container"
  validFrom: string; // YYYY-MM-DD
  validTo: string; // YYYY-MM-DD
  offerValidTo?: string;
  potentialQuotationValidFrom?: string;
  potentialQuotationValidTo?: string;
  potentialQuotationExpiryDate?: string;
  commodityGroup?: string;
  commodityTypeGroupNumber?: number;
  cargoGrossWeightKg?: number;
  cargoGrossWeightUnit?: 'KG' | 'LBS';
  minQuantity: number;
  maxQuantity: number;
  isCompleteComparable: boolean; // True only if standard comparable scope & USD currency
  incomparabilityReason?: string; // Explanation if partial scope or different currency
  conditionsAndExclusions: string[];
  /**
   * Rates for the requested equipment only — the answer everywhere (cards,
   * drawer, comparison, Δ, quote handoff). Prices may also price other sizes.
   */
  equipmentRates: Partial<
    Record<ContainerEquipmentType, EquipmentRateBreakdown>
  >;
  /** Equipment the request asked for (Prices `request.requestedEquipment`). */
  requestedEquipmentType?: ContainerEquipmentType;
  /** Other sizes the carrier priced unasked: "tham khảo" only, never the answer. */
  referenceEquipmentRates?: Partial<
    Record<ContainerEquipmentType, EquipmentRateBreakdown>
  >;
}

export type ProductAvailabilityStatus = 'OFFERED' | 'CAPACITY' | 'RESTRICTIONS' | 'NOT_OFFERED';

/**
 * Prices answer per departure and product, including departures the carrier
 * returned WITHOUT a usable price (Offer / Equipment `errorReason`). Booking
 * Watch (B3) reads `offered` + `reasonCode` per departure.
 */
export interface OfferDepartureAvailability {
  carrierCode: CarrierCode;
  sourceMode: CarrierIntegrationMode;
  productType: QuoteProductType;
  carrierOfferRequestReference?: string;
  /** Usable offer id when `offered` (same as DemoFreightRateOffer.id). */
  offerId?: string;
  /** Departure instant from the carrier (placeOfReceiptDate / first leg), ISO. */
  departureDateTime?: string;
  firstVesselName?: string;
  firstVoyageNumber?: string;
  /**
   * Full routing identity: every vessel leg's service + voyage and the POL
   * departure instant. One date can have several routings (e.g. 21/11 via SE3
   * and via SE4) with different answers, so status is per routing.
   */
  routingKey: string;
  legs: Array<{
    serviceName?: string;
    voyageNumber?: string;
    departureLocode?: string;
    arrivalLocode?: string;
    departureDateTime?: string;
    arrivalDateTime?: string;
  }>;
  /** True only when the requested equipment has a usable price. */
  offered: boolean;
  /** Normalized product status (see SPOT_STATUS_VI). */
  status: ProductAvailabilityStatus;
  /** Units requested (CAPACITY hint "thử ít cont hơn" only when > 1). */
  requestedUnits?: number;
  /** Carrier reason for the requested equipment (or the offer) when not offered. */
  reasonCode?: string;
  /** Short Vietnamese label, e.g. "hàng DG". */
  reasonShortVi?: string;
  /** Full per-departure Vietnamese explanation (product-neutral). */
  reasonVi?: string;
  equipment: Array<{
    isoCode: string;
    equipmentType?: ContainerEquipmentType;
    requested: boolean;
    offered: boolean;
    reasonCode?: string;
  }>;
}

export interface MatchedScheduleRate {
  offer: DemoFreightRateOffer;
  breakdown: EquipmentRateBreakdown;
  carrierCode: CarrierCode;
  carrierName: string;
  equipmentType: ContainerEquipmentType;
  quantity: number;
  unitPrice: number;
  totalEstimatedPrice: number;
  currency: 'USD' | 'EUR' | string;
  isDirectlyComparable: boolean;
  incomparabilityReason?: string;
  matchConfidence?: 'EXACT_REFERENCE' | 'VERIFIED_LEG_MATCH';
  /** Per-leg evidence for VERIFIED_LEG_MATCH (shared/sourceMatching.ts). */
  matchEvidence?: {
    confidence?: 'HIGH' | 'LOW';
    reasonVi: string;
  };
}

export interface NormalizedQuotationResult {
  carrierCode: CarrierCode;
  carrierName: string;
  sourceMode: CarrierIntegrationMode;
  sourceLabelVi: string;
  offerId: string;
  quotationNumber: string;
  validFrom?: string;
  validTo?: string;
  expiryDate?: string;
  customerIdentifier?: string;
  receivingEmail?: string;
  locationHeader?: string;
  expiresHeader?: string;
  createdAt: string;
}

/**
 * What a quotation request would send to the carrier, resolved on the server from the
 * server-verified offer. Shown to the staff member before the one-time confirmation.
 */
export interface NormalizedQuotationPreview {
  carrierCode: CarrierCode;
  carrierName: string;
  sourceMode: CarrierIntegrationMode;
  offerId: string;
  productType: QuoteProductType;
  productLabel: string;
  polCode: string;
  podCode: string;
  offerValidTo?: string;
  /** Hapag-Lloyd account (Prices `customerIdentifier`) the quotation is created under. */
  customerIdentifier: string;
  /** Recipient of the carrier's quotation PDF (optional). */
  receivingEmail?: string;
  selectedValueAddedServices: Array<{
    vasId: string;
    requestedEquipmentSizeType: string;
    name?: string;
    vasCode?: string;
  }>;
  /** Hash of the server-verified offer's commercial content (rates, VAS, validity) at review time. */
  offerFingerprint: string;
  /** Immutable commercial evidence captured at review; absent on older ledger rows. */
  commercial?: Pick<DemoFreightRateOffer, 'equipmentRates' | 'conditionsAndExclusions' | 'portOfLoading' | 'portOfDischarge' | 'requestedEquipmentType'>;
}

/** What the staff member may see about an earlier attempt for the same carrier offer. */
export interface QuotationAttemptView {
  status: 'CREATED' | 'UNKNOWN' | 'IN_PROGRESS';
  quotation?: NormalizedQuotationResult;
  requestedAt: string;
}

/** Authenticated business history; account identity and protocol headers stay internal. */
export interface SavedCarrierQuotation {
  id: string;
  status: 'CREATED' | 'UNKNOWN' | 'IN_PROGRESS' | 'REJECTED';
  sourceMode: CarrierIntegrationMode;
  requestedAt: string;
  quotation?: Omit<NormalizedQuotationResult, 'customerIdentifier' | 'locationHeader' | 'expiresHeader'>;
  preview: Omit<NormalizedQuotationPreview, 'customerIdentifier' | 'offerFingerprint'>;
}

export interface PlannerSearchFilters {
  /** UTC calendar-day rule; manual date edits remove it. */
  relativeDeparture?: { days: number };
  polCode: string;
  podCode: string;
  etdFrom: string; // YYYY-MM-DD
  /** Prices-only earliest departure chosen explicitly when etdFrom < today + 4 (Schedules keep etdFrom). */
  pricesEarliestDeparture?: string;
  etdTo: string; // YYYY-MM-DD
  latestEta: string; // YYYY-MM-DD or ''
  maxTransshipments: number; // 0, 1, 2, or 99 (Any)
  serviceMode: ServiceMode;
  priority: OptimizationPriority;
  // Multi-carrier filter ('ALL' | 'HLCU' | 'MAEU' | ...)
  carrierFilter?: CarrierFilter;
  // Pricing criteria (used for rate matching & comparison, not schedule exclusion unless budget filter is active)
  equipmentType?: ContainerEquipmentType;
  containerQuantity?: number;
  quoteProductFilter?: QuoteProductFilter;
  maxBudgetPerContainerUsd?: number | null;
  // Phase 2 mandatory & optional Prices API v2.1.4 shipment parameters
  cargoGrossWeightKg?: number;
  cargoGrossWeightUnit?: 'KG' | 'LBS';
  commodityTypeGroup?: string;
  commodityTypeGroupNumber?: number;
  isHazardous?: boolean;
  imoClass?: string;
  unNumber?: string;
  customerIdentifier?: string;
  shippersOwnedContainer?: boolean;
  isNonOperatingReefer?: boolean;
  /** True only when initialized from or reset to the static historical DEMO snapshot preset */
  isUsingDemoSnapshotDefaults?: boolean;
  /**
   * Cargo fields whose value the user has not confirmed yet: DEMO preset values
   * (18000 kg, 2 containers) or values AI extracted from an email. LIVE Prices
   * requests never send them. Editing / confirming a field removes it
   * (see `confirmPlannerCargoField`); the source explains where it came from.
   */
  unconfirmedCargoFields?: PlannerCargoField[];
  cargoFieldSources?: Partial<Record<PlannerCargoField, CargoValueSource>>;
}

export type PlannerCargoField = 'cargoGrossWeightKg' | 'containerQuantity';
export type CargoValueSource = 'DEMO_PRESET' | 'AI_EMAIL';

export interface LinkedRequestContext {
  requestId: string;
  customerId?: string;
  rfqVersion?: number;
  subject: string;
  customerName: string;
  equipmentSummary: string;
  commodity: string;
  cargoReadyDate: string;
  incoterms: string;
  specialNotes: string;
  syncedAt: string;
}

export type ExtractionFieldKey =
  | 'origin'
  | 'destination'
  | 'equipment'
  | 'quantity'
  | 'cargoReadyDate'
  | 'etdWindow'
  | 'latestEta'
  | 'maxTransshipments'
  | 'priority'
  | 'customerName'
  | 'commodity'
  | 'serviceMode';

export interface EmailHighlightSpan {
  id: string;
  fieldKey: ExtractionFieldKey;
  matchedText: string; // Exact substring in emailBody
  label: string;
  category: 'ROUTE' | 'CARGO' | 'TIMING' | 'COMMERCIAL';
}

export const EMAIL_REQUIREMENT_FIELDS = [
  'originLocode', 'destinationLocode', 'equipment', 'quantity', 'cargoWeightKg',
  'commodity', 'cargoReadyDate', 'etdFrom', 'etdTo', 'latestEta', 'serviceMode',
  'maxTransshipments', 'priority', 'isHazardous', 'imoClass', 'unNumber',
] as const;
export type EmailRequirementField = typeof EMAIL_REQUIREMENT_FIELDS[number];
export interface EmailFieldEvidence {
  field: EmailRequirementField;
  value: string;
  quote: string;
  certainty: 'EXPLICIT' | 'INFERRED' | 'UNCERTAIN';
}
export interface EmailAttachmentSource {
  id:string; name:string; sha256:string; mime:'image/png'|'image/jpeg'|'image/webp'|'application/pdf'; text:string; pages?:number;
}
export interface EmailAnalysisMetadata {
  sources?: EmailAttachmentSource[];
  /** Auto analysis used rules because GFL AI was unavailable/invalid; internal provenance remains intact. */
  fallback?: boolean;
  version: 1;
  provider: 'gemini' | 'openai' | 'anthropic' | 'deterministic';
  model: string;
  analyzedAt: string;
  sourceHash: string;
  evidence: EmailFieldEvidence[];
  warnings: string[];
}
export interface EmailFieldCandidate {
  field: EmailRequirementField;
  value: string;
  quote: string;
  certainty: 'EXPLICIT' | 'UNCERTAIN';
}

export interface ExtractedEmailFields {
  customerName: string;
  originRaw: string;
  originLocode: string;
  destinationRaw: string;
  destinationLocode: string;
  equipment: string;
  quantity: string;
  /** Gross weight in kg as read from the email (AI extraction; must be confirmed). */
  cargoWeightKg?: string;
  cargoWeightBasis?: 'PER_CONTAINER' | 'TOTAL' | 'UNSPECIFIED' | '';
  isHazardous?: 'YES' | 'NO' | '';
  imoClass?: string;
  unNumber?: string;
  /** Advisory extraction evidence; staff confirmations remain authoritative. */
  analysis?: EmailAnalysisMetadata;
  commodity: string;
  cargoReadyDate: string;
  etdFrom: string;
  etdTo: string;
  latestEta: string;
  maxTransshipments: string;
  priority: string;
  serviceMode: string;
}

export interface SmartEmailRequest {
  id: string;
  referenceCode: string;
  senderName: string;
  senderEmail: string;
  companyName: string;
  receivedAt: string;
  subject: string;
  emailBody: string;
  status: 'UNANALYZED' | 'ANALYZED' | 'SAVED';
  isCustom?: boolean;
  highlights: EmailHighlightSpan[];
  extracted: ExtractedEmailFields;
  attachmentIds?: string[];
}

export interface WatchlistEntry {
  monitorId?: string;
  schedule: ScheduleOption;
  savedAt: string;
  linkedRequestId?: string;
  linkedCustomer?: string;
  targetEtaDeadline?: string;
  userNote?: string;
}

export interface RouteIntelligenceSummary {
  /** Canonical ordering for the effective user priority. */
  orderedOptions?: ScheduleOption[];
  priority?: OptimizationPriority;
  priceComparisonIssue?: string;
  hasEtaDeadline?: boolean;
  earliestEtaOption: ScheduleOption | null;
  shortestTransitOption: ScheduleOption | null;
  fewestTransshipmentOption: ScheduleOption | null;
  lowestPriceOption?: ScheduleOption | null;
  bestBalanceOption?: ScheduleOption | null;
  nonCompliantOptions: {
    option: ScheduleOption;
    daysOverdue: number;
  }[];
  compliantOptions: ScheduleOption[];
  recommendedOption: ScheduleOption | null;
  explanationText: string;
}

/**
 * SMART MONITORING & LIFECYCLE MANAGEMENT TYPES
 * Distinguishes 3 record types:
 * A. ROUTE_REQUIREMENT ('SEARCHING' | 'CLOSED' | 'ACTIVE_SEARCH')
 * B. SAVED_ITINERARY   ('WATCHING' | 'CLOSED' | 'SAVED_WATCH')
 * C. BOOKING_RECORD    ('BOOKED' | 'IN_TRANSIT' | 'ARRIVED' | 'DELIVERED' | 'COMPLETED' | 'CANCELLED')
 */
export type MonitoringRecordType =
  | 'ROUTE_REQUIREMENT'
  | 'SAVED_ITINERARY'
  | 'BOOKING_RECORD';

export type BookingLifecycleStatus =
  | 'BOOKED'
  | 'IN_TRANSIT'
  | 'ARRIVED'
  | 'DELIVERED'
  | 'COMPLETED'
  | 'CANCELLED';

export type RecordLifecycleStatus =
  | 'SEARCHING'
  | 'ACTIVE_SEARCH'
  | 'WATCHING'
  | 'SAVED_WATCH'
  | 'CLOSED'
  | BookingLifecycleStatus;

export type SimulatedMilestoneCode =
  | 'VESSEL_DEPARTED'
  | 'VESSEL_ARRIVED'
  | 'CONTAINER_DISCHARGED'
  | 'CONTAINER_GATE_OUT'
  | 'DELIVERY_CONFIRMED';

export interface SimulatedLifecycleEvent {
  id: string;
  code: SimulatedMilestoneCode;
  label: string;
  location: string;
  timestamp: string;
  note?: string;
}

export interface LifecycleHistoryEvent {
  id: string;
  action?:
    | 'CREATED'
    | 'BOOKED'
    | 'IN_TRANSIT'
    | 'ARRIVED'
    | 'DELIVERED'
    | 'COMPLETED'
    | 'CANCELLED'
    | 'CLOSED'
    | 'REOPENED'
    | 'PAUSED'
    | 'RESUMED'
    | 'STATUS_CHANGED';
  fromStatus?: RecordLifecycleStatus;
  toStatus?: RecordLifecycleStatus;
  previousStatus?: RecordLifecycleStatus | 'CREATED';
  newStatus?: RecordLifecycleStatus;
  timestamp: string;
  source?: 'USER_ACTION' | 'SIMULATED_EVIDENCE';
  note?: string;
}

export type LifecycleTransitionEntry = LifecycleHistoryEvent;

export interface MonitoringRecord {
  id: string;
  demoCode?: string; // e.g., "DEMO-01", "DEMO-02", "DEMO-03", "DEMO-04"
  type: MonitoringRecordType;
  lifecycleStatus: RecordLifecycleStatus;
  // Explicit Multi-Carrier Identity (separate from vesselName)
  carrierCode?: CarrierCode; // e.g., "HLCU" | "MAEU"
  carrierName?: string; // e.g., "Hapag-Lloyd" | "Maersk"
  sourceProvider?: string; // e.g., "HAPAG_LLOYD_DEMO" | "MAERSK_DEMO"
  carrierBookingReference?: string; // Carrier booking number when available
  polCode: string;
  podCode: string;
  routeLabel: string;
  // For ROUTE_REQUIREMENT
  etdFrom?: string; // YYYY-MM-DD
  etdTo?: string; // YYYY-MM-DD
  maxTransshipments?: number;
  // For SAVED_ITINERARY & BOOKING_RECORD
  scheduleId?: string; // Stable itinerary identifier
  schedule?: ScheduleOption;
  vesselName?: string;
  voyageNumber?: string;
  etd?: string; // YYYY-MM-DD HH:mm
  eta?: string; // YYYY-MM-DD HH:mm
  // For BOOKING_RECORD
  bookingReference?: string; // Kept in sync with carrierBookingReference for backward compatibility
  linkedRouteRequirementId?: string; // Optional link to a ROUTE_REQUIREMENT
  lastKnownMilestone?: string;
  simulatedEvidence?: SimulatedLifecycleEvent[];
  completionSuggestionDismissed?: boolean;
  completedAt?: string;
  reopenedAt?: string;
  // Reopen baseline tracking so reopening does not regenerate duplicate stale alerts from outdated snapshots
  reopenedBaselineSnapshot?: 'SNAPSHOT_B';
  // Lifecycle transitions history
  lifecycleHistory: LifecycleHistoryEvent[];
  // Shared fields
  latestEta?: string; // Customer deadline (YYYY-MM-DD)
  customerName?: string;
  referenceCode?: string;
  activeStatus: 'ACTIVE' | 'PAUSED' | 'CLOSED';
  latestStateSummary: string;
  lastCheckedAt?: string; // Undefined if newly created and not yet checked
  createdAt: string;
  isSeededDemo?: boolean;
}

export type AlertSeverity = 'CRITICAL' | 'WARNING' | 'INFO';

export type AlertCategory =
  | 'DEADLINE_RISK'
  | 'ETA_CHANGED'
  | 'NEW_MATCHING_SCHEDULE'
  | 'CUTOFF_UPCOMING';

export interface OperationalAlertItem {
  id: string;
  monitoringRecordId: string;
  // Explicit Multi-Carrier Identity on every alert
  carrierCode?: CarrierCode;
  carrierName?: string;
  sourceProvider?: string;
  carrierBookingReference?: string;
  category: AlertCategory;
  severity: AlertSeverity;
  title: string;
  shortChangeText: string; // e.g., "ETA 27/11 → 30/11" or "Chuyến mới: EXAMPLE VOYAGER AB"
  shortStatusText: string; // e.g., "Vẫn đáp ứng thời hạn." or "Vượt hạn ETA 2 ngày."
  routeLabel: string;
  polCode: string;
  podCode: string;
  vesselName: string;
  voyageNumber: string;
  scheduleId: string;
  alternativeScheduleId?: string;
  linkedRequestId?: string;
  customerName: string;
  previousEtd?: string;
  updatedEtd?: string;
  previousEta?: string; // YYYY-MM-DD
  updatedEta?: string; // YYYY-MM-DD
  etaChangeDays?: number; // e.g., +3
  customerDeadline?: string; // YYYY-MM-DD
  interpretation: string;
  detailExplanation: string;
  primaryActionLabel: string;
  primaryActionType:
    | 'VIEW_DETAIL'
    | 'VIEW_SCHEDULE_OPTION'
    | 'VIEW_ALTERNATIVE';
  requiresAction: boolean; // Counts toward "Cần xử lý" if status === 'OPEN' and record is actively monitored
  reviewStatus: 'UNREVIEWED' | 'REVIEWED'; // Counts toward "Thay đổi mới" if 'UNREVIEWED' and record is actively monitored
  status: 'OPEN' | 'RESOLVED';
  lifecycleResolutionNote?: string;
  detectedAt: string;
  snapshotComparisonLabel: string;
  detectionHistory: string[];
  isSeededDemo?: boolean;
}
