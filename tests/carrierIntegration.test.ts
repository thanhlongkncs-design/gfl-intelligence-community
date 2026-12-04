import { demoShiftDaysFor, shiftDateText } from '../backend/carriers/demoPlannerData.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultCarrierRegistry, defaultRateService, defaultScheduleService, getNormalizedDemoRateOffers, getNormalizedDemoSchedules, HapagLloydCarrierAdapter, RateService, ScheduleService } from './fixtures/carriers.ts';
import {
  AuthoritativeSearchCoordinator,
  executeAuthoritativeCarrierSearch,
} from '../frontend/src/api/carrierApi.ts';
import {
  type DcsaErrorResponse,
  type DcsaPointToPoint,
  type DcsaServiceSchedule,
  HapagLloydSchedulesHttpClient,
  normalizeHapagDcsaError,
  normalizeHapagPointToPointResponse,
  normalizeHapagVesselScheduleResponse,
  validateAndMapHapagScheduleQuery,
  validateAndMapHapagVesselScheduleQuery,
} from '../backend/carriers/hapagLloydScheduleAdapter.ts';
import {
  buildAndValidateHapagOfferRequest,
  buildAndValidateHapagQuotationRequest,
  HapagLloydPricesHttpClient,
  type HlOfferResponse,
  normalizeHapagOfferResponse,
  normalizeHapagPricesProblem,
  normalizeHapagQuotationResponse,
  normalizeHapagRateLine,
} from '../backend/carriers/hapagLloydPricesAdapter.ts';
import { buildInitialPlannerSearchFilters, computeValidLiveSearchDates, extractActiveSearchDiagnostics, mapPlannerFiltersToCarrierRequests, redactSensitiveCarrierText, resolveCarrierConnectionStatus } from './fixtures/core.ts';
import { matchOfferToSchedule } from '../shared/sourceMatching.ts';
import { getUnmatchedOffersForRoute, matchApplicableRateForSchedule } from './fixtures/oceanDomain.ts';
import {
  computeRouteIntelligence,
  formatOceanCurrency,
  interpretUserConversation,
} from '../shared/intelligence.ts';
import type { PlannerSearchFilters, ScheduleOption } from '../shared/types.ts';

test('1. Schedule Normalization (DCSA Commercial Schedules v1.0.2 PointToPoint)', () => {
  const queryValidation = validateAndMapHapagScheduleQuery({
    placeOfReceipt: 'VNHPH',
    placeOfDelivery: 'DEHAM',
    departureStartDate: '2026-10-20',
    departureEndDate: '2026-11-10',
    maxTranshipment: 1,
    receiptTypeAtOrigin: 'CY',
    deliveryTypeAtDestination: 'CY',
  });

  assert.equal(queryValidation.valid, true);
  if (queryValidation.valid) {
    assert.equal(queryValidation.params.placeOfReceipt, 'VNHPH');
    assert.equal(queryValidation.params.placeOfDelivery, 'DEHAM');
    assert.equal(queryValidation.params.maxTranshipment, 1);
  }

  const rawDcsaPayload: DcsaPointToPoint[] = [
    {
      solutionNumber: 1,
      receiptTypeAtOrigin: 'CY',
      deliveryTypeAtDestination: 'CY',
      transitTime: 33,
      placeOfReceipt: {
        facilityTypeCode: 'POTE',
        dateTime: '2026-10-25T14:30:00+07:00',
        location: {
          locationName: 'Hải Phòng',
          UNLocationCode: 'VNHPH',
          facility: {
            facilityCode: 'HHIT',
            facilityCodeListProvider: 'SMDG',
          },
        },
      },
      placeOfDelivery: {
        facilityTypeCode: 'POTE',
        dateTime: '2026-11-27T15:00:00+01:00',
        location: {
          locationName: 'Hamburg',
          UNLocationCode: 'DEHAM',
          facility: {
            facilityCode: 'CTA',
            facilityCodeListProvider: 'SMDG',
          },
        },
      },
      cutOffTimes: [
        {
          cutOffDateTimeCode: 'FCO',
          cutOffDateTime: '2026-10-23T17:00:00+07:00',
        },
        {
          cutOffDateTimeCode: 'VCO',
          cutOffDateTime: '2026-10-23T12:00:00+07:00',
        },
        {
          cutOffDateTimeCode: 'DCO',
          cutOffDateTime: '2026-10-22T16:00:00+07:00',
        },
        {
          cutOffDateTimeCode: 'ECP',
          cutOffDateTime: '2026-10-19T08:00:00+07:00',
        },
      ],
      legs: [
        {
          sequenceNumber: 1,
          transport: {
            modeOfTransport: 'VESSEL',
            universalServiceReference: 'CE-00085',
            universalExportVoyageReference: '416X',
            vessel: {
              vesselIMONumber: '9801005',
              name: 'EXAMPLE VOYAGER AQ',
              operatorCarrierCode: 'HLCU',
            },
            servicePartners: [
              {
                carrierCode: 'HLCU',
                carrierServiceName: 'Asia Feeder',
                carrierServiceCode: 'AF1',
                carrierExportVoyageNumber: '416X',
              },
            ],
          },
          departure: {
            dateTime: '2026-10-25T14:30:00+07:00',
            location: { UNLocationCode: 'VNHPH', locationName: 'Hải Phòng' },
          },
          arrival: {
            dateTime: '2026-10-30T08:00:00+08:00',
            location: {
              UNLocationCode: 'MYTPP',
              locationName: 'Tanjung Pelepas',
            },
          },
        },
        {
          sequenceNumber: 2,
          transport: {
            modeOfTransport: 'VESSEL',
            universalServiceReference: 'SR0002B',
            universalExportVoyageReference: '414X',
            vessel: {
              vesselIMONumber: '9801016',
              name: 'EXAMPLE VOYAGER AK',
              operatorCarrierCode: 'MAEU',
            },
            servicePartners: [
              {
                carrierCode: 'HLCU',
                carrierServiceName: 'Far East Loop 3',
                carrierServiceCode: 'FE3',
                carrierExportVoyageNumber: '414X',
              },
            ],
          },
          departure: {
            dateTime: '2026-11-01T02:00:00+08:00',
            location: {
              UNLocationCode: 'MYTPP',
              locationName: 'Tanjung Pelepas',
            },
          },
          arrival: {
            dateTime: '2026-11-27T15:00:00+01:00',
            location: { UNLocationCode: 'DEHAM', locationName: 'Hamburg' },
          },
        },
      ],
    },
  ];

  const { schedules, warnings } = normalizeHapagPointToPointResponse(
    rawDcsaPayload,
    'MOCK'
  );
  assert.equal(warnings.length, 0);
  assert.equal(schedules.length, 1);

  const sched = schedules[0];
  // Never infer carrier from vessel name ('EXAMPLE VOYAGER AK' operated on HLCU schedule must stay HLCU)
  assert.equal(sched.carrierCode, 'HLCU');
  assert.equal(sched.carrierName, 'Hapag-Lloyd');
  assert.equal(sched.vesselName, 'EXAMPLE VOYAGER AK');
  assert.equal(sched.voyageNumber, '414X');
  assert.equal(sched.feederVessel, 'EXAMPLE VOYAGER AQ');
  assert.equal(sched.transitDays, 33);
  assert.equal(sched.transshipmentCount, 1);
  assert.equal(sched.transshipmentLocode, 'MYTPP');
  assert.equal(sched.transshipmentDwellHours, 42);
  assert.equal(sched.etd, '2026-10-25 14:30');
  assert.equal(sched.eta, '2026-11-27 15:00');
  assert.equal(sched.sourceMode, 'MOCK');
  assert.equal(sched.cutOffs.length, 4);
  assert.equal(sched.cutOffs[0].code, 'FCL');
  assert.equal(sched.cutOffs[0].dcsaCode, 'FCO');
  assert.equal(sched.cutOffs[1].code, 'VGM');
  assert.equal(sched.cutOffs[2].code, 'DOC');
  assert.equal(sched.cutOffs[3].dcsaCode, 'ECP');
});

test('2. Prices API v2.1.4 Schema Contract: Locode strings on Offer, integer commodityTypeGroupNumber, UnitOfMeasure enum, and VAS (name, description, included, freetimeDays)', () => {
  const reqVal = buildAndValidateHapagOfferRequest({
    placeOfReceipt: 'VNHPH',
    placeOfDelivery: 'DEHAM',
    portOfLoading: 'VNHPH',
    portOfDischarge: 'DEHAM',
    equipmentType: '40HC',
    quantity: 2,
    commodityTypeGroup: 'FAK',
    commodityTypeGroupNumber: 100,
    cargoGrossWeight: 18500,
    cargoGrossWeightUnit: 'KG',
    receiptTypeAtOrigin: 'CY',
    deliveryTypeAtDestination: 'CY',
    earliestDepartureDate: '2026-10-25',
    productIdentifiers: ['QUICK_QUOTES', 'QUICK_QUOTES_SPOT'],
  });

  assert.equal(reqVal.valid, true);
  if (!reqVal.valid) return;

  assert.equal(
    reqVal.payload.requestedEquipment.requestedEquipmentSizeType,
    '45GP'
  );
  assert.equal(reqVal.payload.requestedEquipment.requestedEquipmentUnits, 2);
  assert.equal(reqVal.payload.commodity.cargoGrossWeight, 18500);
  assert.equal(reqVal.payload.commodity.cargoGrossWeightUnit, 'KG');
  assert.equal(reqVal.payload.commodity.commodityTypeGroupNumber, 100);
  assert.equal(
    typeof reqVal.payload.commodity.commodityTypeGroupNumber,
    'number'
  );

  // Offer uses YAML-canonical Locode 5-char strings (NOT Location objects),
  // UnitOfMeasure enum values ('CONTAINER', 'BL', 'DAY'), and VAS schema fields.
  const rawOfferResponse: HlOfferResponse = {
    carrierPriceRequestReference: '437517f0-90a2-4929-8071-8be9a98df199',
    request: reqVal.payload,
    offers: [
      {
        _scheduleId: 'HL-VNHPH-DEHAM-OPT-A',
        carrierOfferRequestReference: '550e8400-e29b-41d4-a716-446655440099',
        productIdentifier: 'QUICK_QUOTES_SPOT',
        placeOfReceipt: 'VNHPH',
        placeOfDelivery: 'DEHAM',
        portOfLoading: 'VNHPH',
        portOfDischarge: 'DEHAM',
        receiptTypeAtOrigin: 'CY',
        deliveryTypeAtDestination: 'CY',
        offerValidTo: '2026-11-15T23:59:59Z',
        potentialQuotationValidFrom: '2026-10-20',
        potentialQuotationValidTo: '2026-11-15',
        potentialQuotationExpiryDate: '2026-10-28',
        termsAndConditions: ['Subject to Spot terms and cancellation fee.'],
        equipments: [
          {
            requestedEquipment: {
              requestedEquipmentSizeType: '45GP',
              requestedEquipmentUnits: 2,
              isNonOperatingReefer: false,
              shippersOwnedContainer: false,
            },
            commodity: {
              commodityTypeGroup: 'FAK',
              commodityTypeGroupNumber: 100,
            },
            cancellationFeeAmount: 150,
            cancellationFeeCurrency: 'USD',
            cancellationFeeUoM: 'CONTAINER',
            noShowFeeAmount: 300,
            noShowFeeCurrency: 'USD',
            noShowFeeUoM: 'CONTAINER',
            compensationFeeAmount: 50,
            compensationFeeCurrency: 'USD',
            compensationFeeUoM: 'CONTAINER',
            rates: [
              {
                chargeTypeCode: 'SEA',
                chargeTypeShortDescription: 'Ocean Freight',
                currency: 'USD',
                unitOfMeasure: 'CONTAINER',
                amount: 1420,
                subjectToGri: false,
                included: false,
                chargeable: true,
                locationProposal: 'MAIN_CARRIAGE',
                seaFreightIndicator: true,
                rateBaseType: 'CONTAINER',
                pcIndicator: 'PREPAID',
              },
              {
                chargeTypeCode: 'MFR',
                chargeTypeShortDescription: 'Marine Fuel Recovery',
                currency: 'USD',
                unitOfMeasure: 'CONTAINER',
                amount: 310,
                included: false,
                chargeable: true,
                locationProposal: 'MAIN_CARRIAGE',
                seaFreightIndicator: false,
                rateBaseType: 'CONTAINER',
              },
              {
                chargeTypeCode: 'THD',
                chargeTypeShortDescription: 'Terminal Handling Destination',
                currency: 'EUR',
                unitOfMeasure: 'CONTAINER',
                included: false,
                chargeable: false,
                locationProposal: 'BASE_PORT_TO',
                seaFreightIndicator: false,
                rateBaseType: 'CONTAINER',
              },
            ],
            valueAddedServices: [
              {
                vasId: 'VAS-001',
                productConfiguratorVasId: '245',
                vasCode: 'SG100',
                name: 'Ship Green 100%',
                description:
                  '100% biofuel CO2e emissions avoidance for ocean leg',
                vasGroup: 'DECARBONIZATION',
                included: false,
                freetimeDays: 0,
                vasRates: [
                  {
                    chargeTypeCode: 'SGR',
                    currency: 'USD',
                    unitOfMeasure: 'CONTAINER',
                    amount: 130,
                    included: false,
                    chargeable: true,
                    seaFreightIndicator: false,
                    rateBaseType: 'CONTAINER',
                  },
                ],
              },
              {
                vasId: 'VAS-002',
                productConfiguratorVasId: '312',
                vasCode: 'FTD07',
                name: '7 Additional Freetime Days at Destination',
                description: 'Additional 7 days detention/demurrage freetime',
                vasGroup: 'DESTINATION_FREETIME',
                included: true,
                freetimeDays: 7,
                vasRates: [
                  {
                    chargeTypeCode: 'FTD',
                    currency: 'USD',
                    unitOfMeasure: 'DAY',
                    amount: 0,
                    included: true,
                    chargeable: false,
                    seaFreightIndicator: false,
                    rateBaseType: 'CONTAINER',
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  };

  const { offers, errors } = normalizeHapagOfferResponse(
    rawOfferResponse,
    'MOCK'
  );
  assert.equal(errors.length, 0);
  assert.equal(offers.length, 1);

  const offer = offers[0];
  assert.equal(offer.carrierCode, 'HLCU');
  assert.equal(offer.polCode, 'VNHPH');
  assert.equal(offer.podCode, 'DEHAM');
  assert.equal(offer.portOfLoading, 'VNHPH');
  assert.equal(offer.portOfDischarge, 'DEHAM');
  assert.equal(offer.commodityTypeGroupNumber, 100);
  assert.equal(offer.productType, 'QUICK_QUOTES_SPOT');
  assert.equal(offer.sourceMode, 'MOCK');
  assert.equal(
    offer.carrierPriceRequestReference,
    '437517f0-90a2-4929-8071-8be9a98df199'
  );
  assert.equal(
    offer.carrierOfferRequestReference,
    '550e8400-e29b-41d4-a716-446655440099'
  );
  assert.equal(offer.potentialQuotationValidTo, '2026-11-15');

  const hcBreakdown = offer.equipmentRates['40HC'];
  assert.ok(hcBreakdown);
  assert.equal(hcBreakdown.isoEquipmentSizeType, '45GP');
  assert.equal(hcBreakdown.oceanFreight, 1420);
  assert.equal(hcBreakdown.comparableUnitRate, 1730);
  assert.equal(hcBreakdown.cancellationFeeAmount, 150);
  assert.equal(hcBreakdown.cancellationFeeUoM, 'CONTAINER');
  assert.equal(hcBreakdown.noShowFeeAmount, 300);
  assert.equal(hcBreakdown.noShowFeeUoM, 'CONTAINER');
  assert.equal(hcBreakdown.compensationFeeAmount, 50);
  assert.equal(hcBreakdown.compensationFeeUoM, 'CONTAINER');
  assert.equal(hcBreakdown.charges.length, 3);
  assert.equal(hcBreakdown.charges[0].category, 'OCEAN_FREIGHT');
  assert.equal(hcBreakdown.charges[1].category, 'SURCHARGE_INCLUDED');
  assert.equal(hcBreakdown.charges[2].category, 'SURCHARGE_EXCLUDED');

  // Verify VAS fields: name, description, included, freetimeDays, and vasRates
  assert.equal(hcBreakdown.valueAddedServices?.length, 2);
  const vas1 = hcBreakdown.valueAddedServices![0];
  assert.equal(vas1.vasId, 'VAS-001');
  assert.equal(vas1.productConfiguratorVasId, '245');
  assert.equal(vas1.vasCode, 'SG100');
  assert.equal(vas1.name, 'Ship Green 100%');
  assert.equal(
    vas1.description,
    '100% biofuel CO2e emissions avoidance for ocean leg'
  );
  assert.equal(vas1.included, false);
  assert.equal(vas1.freetimeDays, 0);
  assert.equal(vas1.amount, 130);
  assert.equal(vas1.unitOfMeasure, 'CONTAINER');
  assert.equal(vas1.vasRates?.length, 1);

  const vas2 = hcBreakdown.valueAddedServices![1];
  assert.equal(vas2.vasId, 'VAS-002');
  assert.equal(vas2.name, '7 Additional Freetime Days at Destination');
  assert.equal(
    vas2.description,
    'Additional 7 days detention/demurrage freetime'
  );
  assert.equal(vas2.included, true);
  assert.equal(vas2.freetimeDays, 7);
});

test('3. Price Calculation Safety: Lump-Sum Included Charges, Document/Cargo-Item Charges, Mixed/Non-USD Currencies, and Unlinked Offers', () => {
  // 3A. Lump-sum included charge (`included: true`), document charge (`rateBaseType: 'DOCUMENT'`, `unitOfMeasure: 'BL'`),
  // and cargo-item charge (`rateBaseType: 'CARGO_ITEM'`) must NEVER be double-counted or added to per-container unit rate!
  const lumpSumAndDocResponse: HlOfferResponse = {
    carrierPriceRequestReference: 'REF-SAFETY-LUMPSUM',
    offers: [
      {
        _scheduleId: 'HL-VNHPH-DEHAM-OPT-A',
        carrierOfferRequestReference: 'OFFER-SAFETY-001',
        productIdentifier: 'QUICK_QUOTES',
        placeOfReceipt: 'VNHPH',
        placeOfDelivery: 'DEHAM',
        receiptTypeAtOrigin: 'CY',
        deliveryTypeAtDestination: 'CY',
        equipments: [
          {
            requestedEquipment: {
              requestedEquipmentSizeType: '45GP',
              requestedEquipmentUnits: 2,
              isNonOperatingReefer: false,
              shippersOwnedContainer: false,
            },
            rates: [
              {
                chargeTypeCode: 'SEA',
                chargeTypeShortDescription: 'Ocean Freight Lump Sum',
                currency: 'USD',
                unitOfMeasure: 'CONTAINER',
                amount: 1500,
                included: false,
                chargeable: true,
                seaFreightIndicator: true,
                rateBaseType: 'CONTAINER',
              },
              {
                // Already included in lump sum (`included: true`) -> must NOT be added to 1500!
                chargeTypeCode: 'MFR',
                chargeTypeShortDescription: 'Marine Fuel Recovery (In Lump Sum)',
                currency: 'USD',
                unitOfMeasure: 'CONTAINER',
                amount: 310,
                included: true,
                chargeable: true,
                seaFreightIndicator: false,
                rateBaseType: 'CONTAINER',
              },
              {
                // Additional per-container surcharge (`included: false`, `chargeable: true`) -> added to 1500
                chargeTypeCode: 'ETS',
                chargeTypeShortDescription: 'EU ETS Surcharge',
                currency: 'USD',
                unitOfMeasure: 'CONTAINER',
                amount: 95,
                included: false,
                chargeable: true,
                seaFreightIndicator: false,
                rateBaseType: 'CONTAINER',
              },
              {
                // Document-level charge (`rateBaseType: 'DOCUMENT'`, `unitOfMeasure: 'BL'`) -> must NOT be added to per-container rate!
                chargeTypeCode: 'MTD',
                chargeTypeShortDescription: ' Transport Document Issuance Fee',
                currency: 'USD',
                unitOfMeasure: 'BL',
                amount: 65,
                included: false,
                chargeable: true,
                seaFreightIndicator: false,
                rateBaseType: 'DOCUMENT',
              },
              {
                // Cargo-item-level charge (`rateBaseType: 'CARGO_ITEM'`) -> must NOT be treated as per-container charge!
                chargeTypeCode: 'DGD',
                chargeTypeShortDescription: 'Cargo Item Handling Fee',
                currency: 'USD',
                unitOfMeasure: 'METRIC_TON',
                amount: 40,
                included: false,
                chargeable: true,
                seaFreightIndicator: false,
                rateBaseType: 'CARGO_ITEM',
              },
            ],
          },
        ],
      },
    ],
  };

  const normSafety = normalizeHapagOfferResponse(lumpSumAndDocResponse, 'MOCK');
  assert.equal(normSafety.errors.length, 0);
  assert.equal(normSafety.offers.length, 1);

  const safeOffer = normSafety.offers[0];
  const hc = safeOffer.equipmentRates['40HC']!;
  // Only SEA (1500) + ETS (95) = 1595 per container. MFR (310 lump-sum included), MTD (65 per B/L), and DGD (40 per cargo item) are NOT added!
  assert.equal(hc.oceanFreight, 1500);
  assert.equal(hc.comparableUnitRate, 1595);

  const mfrLine = hc.charges.find((c) => c.code === 'MFR')!;
  assert.equal(mfrLine.alreadyIncludedInLumpSum, true);
  assert.equal(mfrLine.includedInComparableTotal, false);

  const mtdLine = hc.charges.find((c) => c.code === 'MTD')!;
  assert.equal(mtdLine.basis, 'PER_BL');
  assert.equal(mtdLine.includedInComparableTotal, false);

  const dgdLine = hc.charges.find((c) => c.code === 'DGD')!;
  assert.equal(dgdLine.basis, 'PER_CARGO_ITEM');
  assert.equal(dgdLine.includedInComparableTotal, false);

  // 3B. Mixed currencies across per-container chargeable lines -> must NOT sum USD + EUR together, must mark isCompleteComparable = false
  const mixedCurrencyResponse: HlOfferResponse = {
    carrierPriceRequestReference: 'REF-MIXED-CURR',
    offers: [
      {
        _scheduleId: 'HL-VNHPH-DEHAM-OPT-A',
        productIdentifier: 'QUICK_QUOTES_SPOT',
        placeOfReceipt: 'VNHPH',
        placeOfDelivery: 'DEHAM',
        receiptTypeAtOrigin: 'CY',
        deliveryTypeAtDestination: 'CY',
        equipments: [
          {
            requestedEquipment: {
              requestedEquipmentSizeType: '45GP',
              requestedEquipmentUnits: 2,
              isNonOperatingReefer: false,
              shippersOwnedContainer: false,
            },
            rates: [
              {
                chargeTypeCode: 'SEA',
                chargeTypeShortDescription: 'Ocean Freight',
                currency: 'USD',
                unitOfMeasure: 'CONTAINER',
                amount: 1400,
                included: false,
                chargeable: true,
                seaFreightIndicator: true,
                rateBaseType: 'CONTAINER',
              },
              {
                chargeTypeCode: 'ETS',
                chargeTypeShortDescription: 'EU ETS Surcharge in EUR',
                currency: 'EUR',
                unitOfMeasure: 'CONTAINER',
                amount: 110,
                included: false,
                chargeable: true,
                seaFreightIndicator: false,
                rateBaseType: 'CONTAINER',
              },
            ],
          },
        ],
      },
    ],
  };

  const normMixed = normalizeHapagOfferResponse(mixedCurrencyResponse, 'MOCK');
  assert.equal(normMixed.offers.length, 1);
  const mixedOffer = normMixed.offers[0];
  assert.equal(mixedOffer.isCompleteComparable, false);
  assert.ok(mixedOffer.incomparabilityReason?.includes('nhiều loại tiền tệ'));
  // EUR 110 must NOT be added to USD 1400
  assert.equal(mixedOffer.equipmentRates['40HC']?.comparableUnitRate, 1400);

  // 3C. Non-USD currency (e.g. GBP) must NEVER be silently converted to 'USD'
  const gbpResponse: HlOfferResponse = {
    carrierPriceRequestReference: 'REF-GBP-CURR',
    offers: [
      {
        _scheduleId: 'HL-VNHPH-DEHAM-OPT-A',
        productIdentifier: 'QUICK_QUOTES',
        placeOfReceipt: 'VNHPH',
        placeOfDelivery: 'DEHAM',
        receiptTypeAtOrigin: 'CY',
        deliveryTypeAtDestination: 'CY',
        equipments: [
          {
            requestedEquipment: {
              requestedEquipmentSizeType: '45GP',
              requestedEquipmentUnits: 1,
              isNonOperatingReefer: false,
              shippersOwnedContainer: false,
            },
            rates: [
              {
                chargeTypeCode: 'SEA',
                chargeTypeShortDescription: 'Ocean Freight in GBP',
                currency: 'GBP',
                unitOfMeasure: 'CONTAINER',
                amount: 1250,
                included: false,
                chargeable: true,
                seaFreightIndicator: true,
                rateBaseType: 'CONTAINER',
              },
            ],
          },
        ],
      },
    ],
  };

  const normGbp = normalizeHapagOfferResponse(gbpResponse, 'MOCK');
  assert.equal(normGbp.offers.length, 1);
  assert.equal(normGbp.offers[0].currency, 'GBP');
  assert.equal(normGbp.offers[0].isCompleteComparable, false);
  assert.equal(formatOceanCurrency(1250, 'GBP'), '1,250 GBP');

  // 3D. Unlinked offer (without _scheduleId) gets scheduleId === '' and is NEVER attached to any schedule
  const unlinkedResponse: HlOfferResponse = {
    carrierPriceRequestReference: 'REF-UNLINKED',
    offers: [
      {
        // No _scheduleId provided
        productIdentifier: 'QUICK_QUOTES_SPOT',
        placeOfReceipt: 'VNHPH',
        placeOfDelivery: 'DEHAM',
        receiptTypeAtOrigin: 'CY',
        deliveryTypeAtDestination: 'CY',
        equipments: [
          {
            requestedEquipment: {
              requestedEquipmentSizeType: '45GP',
              requestedEquipmentUnits: 2,
              isNonOperatingReefer: false,
              shippersOwnedContainer: false,
            },
            rates: [
              {
                chargeTypeCode: 'SEA',
                currency: 'USD',
                unitOfMeasure: 'CONTAINER',
                amount: 1300,
                included: false,
                chargeable: true,
                seaFreightIndicator: true,
                rateBaseType: 'CONTAINER',
              },
            ],
          },
        ],
      },
    ],
  };

  const normUnlinked = normalizeHapagOfferResponse(unlinkedResponse, 'MOCK');
  assert.equal(normUnlinked.offers.length, 1);
  assert.equal(normUnlinked.offers[0].scheduleId, '');

  const demoSched = getNormalizedDemoSchedules()[0];
  const matchedUnlinked = matchApplicableRateForSchedule(
    demoSched,
    { equipmentType: '40HC', containerQuantity: 2 },
    normUnlinked.offers
  );
  assert.equal(matchedUnlinked, null);
});

test('4. Negative Contract Tests: Unsupported Equipment Codes, Non-Integer commodityTypeGroupNumber, and Problem.globalTransactionId', () => {
  // 4a. Unknown/unsupported ISO equipment code in request (must NOT silently convert to 45GP / 40HC)
  const unknownIsoReq = buildAndValidateHapagOfferRequest({
    placeOfReceipt: 'VNHPH',
    placeOfDelivery: 'DEHAM',
    equipmentType: '40HC',
    isoEquipmentSizeType: '99XX',
    quantity: 2,
    receiptTypeAtOrigin: 'CY',
    deliveryTypeAtDestination: 'CY',
    earliestDepartureDate: '2026-10-25',
  });
  assert.equal(unknownIsoReq.valid, false);
  if (!unknownIsoReq.valid) {
    assert.equal(unknownIsoReq.error.code, 'PRICES_UNSUPPORTED_EQUIPMENT_CODE');
    assert.equal(
      unknownIsoReq.error.property,
      'requestedEquipment.requestedEquipmentSizeType'
    );
  }

  // 4b. Unknown/unsupported ISO equipment code ('99XX') and specialized ISO code ('45RT') in OfferResponse (must NOT silently map to 40HC)
  const badEquipResponse: HlOfferResponse = {
    carrierPriceRequestReference: 'REF-BAD-EQUIP',
    offers: [
      {
        productIdentifier: 'QUICK_QUOTES',
        placeOfReceipt: 'VNHPH',
        placeOfDelivery: 'DEHAM',
        receiptTypeAtOrigin: 'CY',
        deliveryTypeAtDestination: 'CY',
        equipments: [
          {
            requestedEquipment: {
              requestedEquipmentSizeType: '99XX',
              requestedEquipmentUnits: 2,
              isNonOperatingReefer: false,
              shippersOwnedContainer: false,
            },
            rates: [
              {
                chargeTypeCode: 'SEA',
                currency: 'USD',
                unitOfMeasure: 'CONTAINER',
                amount: 1400,
                included: false,
                chargeable: true,
                seaFreightIndicator: true,
                rateBaseType: 'CONTAINER',
              },
            ],
          },
          {
            // Specialized Reefer ISO code 45RT (documented in YAML) must NOT be silently converted to 40HC dry container
            requestedEquipment: {
              requestedEquipmentSizeType: '45RT',
              requestedEquipmentUnits: 2,
              isNonOperatingReefer: true,
              shippersOwnedContainer: false,
            },
            rates: [
              {
                chargeTypeCode: 'SEA',
                currency: 'USD',
                unitOfMeasure: 'CONTAINER',
                amount: 2400,
                included: false,
                chargeable: true,
                seaFreightIndicator: true,
                rateBaseType: 'CONTAINER',
              },
            ],
          },
        ],
      },
    ],
  };

  const normBadEquip = normalizeHapagOfferResponse(badEquipResponse, 'MOCK');
  assert.equal(normBadEquip.offers.length, 0);
  assert.ok(
    normBadEquip.errors.some(
      (e) => e.code === 'PRICES_UNSUPPORTED_EQUIPMENT_CODE'
    )
  );
  assert.ok(
    normBadEquip.errors.some(
      (e) => e.code === 'PRICES_NON_STANDARD_EQUIPMENT_CODE'
    )
  );

  // 4c. Non-integer commodityTypeGroupNumber rejected
  const badCommodityNumReq = buildAndValidateHapagOfferRequest({
    placeOfReceipt: 'VNHPH',
    placeOfDelivery: 'DEHAM',
    equipmentType: '40HC',
    quantity: 2,
    commodityTypeGroupNumber: 12.5,
    receiptTypeAtOrigin: 'CY',
    deliveryTypeAtDestination: 'CY',
    earliestDepartureDate: '2026-10-25',
  });
  assert.equal(badCommodityNumReq.valid, false);
  if (!badCommodityNumReq.valid) {
    assert.equal(
      badCommodityNumReq.error.code,
      'PRICES_INVALID_COMMODITY_GROUP_NUMBER'
    );
  }

  // 4d. Problem response containing globalTransactionId (Prices API v2.1.4 Problem schema)
  const problemErr = normalizeHapagPricesProblem({
    type: 'https://api.hlag.com/problems/unauthorized',
    title: 'Unauthorized',
    status: 401,
    detail: 'Invalid X-IBM-Client-Id or X-IBM-Client-Secret',
    globalTransactionId: 'GTX-987654321-HLAG',
  });
  assert.equal(problemErr.httpStatus, 401);
  assert.equal(problemErr.category, 'AUTH_ERROR');
  assert.equal(problemErr.globalTransactionId, 'GTX-987654321-HLAG');
  assert.equal(
    problemErr.providerCorrelationReference,
    'GTX-987654321-HLAG'
  );
  assert.ok(problemErr.messageVi.includes('GTX-987654321-HLAG'));

  // 4e. DCSA ErrorResponse (7000-series errorCode)
  const dcsaErrorPayload: DcsaErrorResponse = {
    httpMethod: 'GET',
    requestUri: '/point-to-point-routes',
    statusCode: 400,
    statusCodeText: 'Bad Request',
    providerCorrelationReference: 'CORR-DCSA-7004',
    errorDateTime: '2026-10-18T08:00:00Z',
    errors: [
      {
        errorCode: 7004,
        property: 'departureStartDate',
        value: '2026-13-45',
        errorCodeText: 'Invalid date',
        errorCodeMessage: 'departureStartDate is not a valid ISO date.',
      },
    ],
  };
  const normDcsaErr = normalizeHapagDcsaError(dcsaErrorPayload);
  assert.equal(normDcsaErr.code, '7004');
  assert.equal(normDcsaErr.property, 'departureStartDate');
  assert.equal(normDcsaErr.providerCorrelationReference, 'CORR-DCSA-7004');
});

test('5. Authoritative Backend Search Data Flow, Stale Result/Offer Prevention, and Honest Backend Error Handling', async () => {
  const defaultFilters: PlannerSearchFilters = {
    polCode: 'VNHPH',
    podCode: 'DEHAM',
    etdFrom: '2026-10-20',
    etdTo: '2026-11-10',
    latestEta: '2026-12-05',
    maxTransshipments: 1,
    serviceMode: 'CY/CY',
    priority: 'SHORTEST_TRANSIT',
    equipmentType: '40HC',
    containerQuantity: 2,
    quoteProductFilter: 'ALL',
    carrierFilter: 'ALL',
  };

  // 5A. Authoritative backend search results appear in UI data flow (even when distinct from local demo catalog)
  const backendSchedule1: ScheduleOption = {
    ...getNormalizedDemoSchedules()[0],
    id: 'BACKEND-ONLY-SCHED-001',
    vesselName: 'BACKEND AUTHORITATIVE EXPRESS',
    motherVessel: 'BACKEND AUTHORITATIVE EXPRESS',
  };
  const backendOffer1 = {
    ...getNormalizedDemoRateOffers()[0],
    id: 'BACKEND-ONLY-OFFER-001',
    scheduleId: 'BACKEND-ONLY-SCHED-001',
  };

  const coordinator = new AuthoritativeSearchCoordinator();

  const res1 = await coordinator.runSearch(defaultFilters, {
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          schedules: [backendSchedule1],
          offers: [backendOffer1],
          scheduleDiagnostics: [],
          rateDiagnostics: [],
          hasPartialFailure: false,
          dataSourceMode: 'MOCK_ONLY',
          dataSourceSummaryVi: 'Authoritative backend response #1',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      ),
  });

  assert.ok(res1);
  assert.equal(res1.usedLocalDemoFallback, false);
  const state1 = coordinator.getState();
  assert.equal(state1.schedules.length, 1);
  assert.equal(state1.schedules[0].id, 'BACKEND-ONLY-SCHED-001');
  assert.equal(state1.offers.length, 1);
  assert.equal(state1.offers[0].id, 'BACKEND-ONLY-OFFER-001');

  // 5B. Prevent stale search results and stale offers from Request #1 from contaminating Request #2
  const backendSchedule2: ScheduleOption = {
    ...getNormalizedDemoSchedules()[4],
    id: 'BACKEND-ONLY-SCHED-002',
    vesselName: 'ROTTERDAM DIRECT II',
    motherVessel: 'ROTTERDAM DIRECT II',
  };
  const backendOffer2 = {
    ...getNormalizedDemoRateOffers()[3],
    id: 'BACKEND-ONLY-OFFER-002',
    scheduleId: 'BACKEND-ONLY-SCHED-002',
  };

  const res2 = await coordinator.runSearch(
    { ...defaultFilters, polCode: 'VNSGN', podCode: 'NLRTM' },
    {
        fetchImpl: async () =>
        new Response(
          JSON.stringify({
            schedules: [backendSchedule2],
            offers: [backendOffer2],
            scheduleDiagnostics: [],
            rateDiagnostics: [],
            hasPartialFailure: false,
            dataSourceMode: 'MOCK_ONLY',
            dataSourceSummaryVi: 'Authoritative backend response #2',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        ),
    }
  );

  assert.ok(res2);
  const state2 = coordinator.getState();
  // Stale schedule #1 and stale offer #1 MUST be completely gone!
  assert.equal(state2.schedules.length, 1);
  assert.equal(state2.schedules[0].id, 'BACKEND-ONLY-SCHED-002');
  assert.equal(state2.offers.length, 1);
  assert.equal(state2.offers[0].id, 'BACKEND-ONLY-OFFER-002');
  assert.equal(
    state2.offers.some((o) => o.id === 'BACKEND-ONLY-OFFER-001'),
    false
  );

  // 5C. Backend failure (HTTP 500 or network failure) in API_AUTHORITATIVE mode must NOT fall back to misleading Live/Mock data
  const failedBackendRes = await coordinator.runSearch(defaultFilters, {
    fetchImpl: async () =>
      new Response(
        JSON.stringify({ error: 'Upstream gateway failure' }),
        { status: 502, headers: { 'Content-Type': 'application/json' } }
      ),
  });

  assert.ok(failedBackendRes);
  assert.equal(failedBackendRes.usedLocalDemoFallback, false);
  assert.equal(failedBackendRes.hasPartialFailure, true);
  assert.equal(failedBackendRes.schedules.length, 0);
  assert.equal(failedBackendRes.offers.length, 0);
  assert.equal(failedBackendRes.backendError?.code, 'BACKEND_HTTP_502');

  const stateAfterError = coordinator.getState();
  assert.equal(stateAfterError.schedules.length, 0);
  assert.equal(stateAfterError.offers.length, 0);

  // 5D. Network failure in API_AUTHORITATIVE mode vs explicit DEMO_FALLBACK mode
  const networkFailAuthoritative = await executeAuthoritativeCarrierSearch(
    defaultFilters,
    {
        fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
    }
  );
  assert.equal(networkFailAuthoritative.usedLocalDemoFallback, false);
  assert.equal(networkFailAuthoritative.schedules.length, 0);
  assert.equal(networkFailAuthoritative.offers.length, 0);
  assert.equal(
    networkFailAuthoritative.backendError?.code,
    'BACKEND_NETWORK_ERROR'
  );

  let localCalls=0;
  const retiredOptions:any={fallbackPolicy:'DEMO_FALLBACK',fetchImpl:async()=>{throw new Error('Offline');},localDemoSearch:async()=>{localCalls++;return {};}};
  const networkFailDemoMode=await executeAuthoritativeCarrierSearch(defaultFilters,retiredOptions);
  assert.equal(networkFailDemoMode.usedLocalDemoFallback,false);
  assert.equal(networkFailDemoMode.schedules.length,0);
  assert.equal(networkFailDemoMode.offers.length,0);
  assert.equal(localCalls,0);

});

test('6. Fault Isolation: One Carrier Failing Independently in Multi-Carrier Search', async () => {
  const registry = createDefaultCarrierRegistry();
  const scheduleService = new ScheduleService(registry);
  const rateService = new RateService(registry);

  // Simulate Maersk (MAEU) failing with a timeout while Hapag-Lloyd (HLCU) remains healthy
  registry.setSimulatedFailure('MAEU', {
    carrierCode: 'MAEU',
    carrierName: 'Maersk',
    category: 'TIMEOUT',
    code: 'MAERSK_GATEWAY_TIMEOUT',
    messageVi: 'Quá thời gian chờ phản hồi từ Maersk.',
    technicalDetail: 'Simulated Maersk timeout after 5000ms',
  });

  const schedResult = await scheduleService.searchSchedules({
    placeOfReceipt: 'VNHPH',
    placeOfDelivery: 'DEHAM',
    maxTranshipment: 1,
    carrierFilter: 'ALL',
  });

  assert.equal(schedResult.hasPartialFailure, true);
  assert.ok(schedResult.schedules.length > 0);
  assert.ok(schedResult.schedules.every((s) => s.carrierCode === 'HLCU'));

  const hlDiag = schedResult.carrierDiagnostics.find(
    (d) => d.carrierCode === 'HLCU'
  );
  const maeuDiag = schedResult.carrierDiagnostics.find(
    (d) => d.carrierCode === 'MAEU'
  );
  assert.equal(hlDiag?.status, 'SUCCESS');
  assert.equal(maeuDiag?.status, 'ERROR');
  assert.equal(maeuDiag?.error?.code, 'MAERSK_GATEWAY_TIMEOUT');

  const rateResult = await rateService.searchRates({
    placeOfReceipt: 'VNHPH',
    placeOfDelivery: 'DEHAM',
    equipmentType: '40HC',
    quantity: 2,
    receiptTypeAtOrigin: 'CY',
    deliveryTypeAtDestination: 'CY',
    earliestDepartureDate: '2026-10-25',
    carrierFilter: 'ALL',
  });

  assert.equal(rateResult.hasPartialFailure, true);
  assert.ok(rateResult.offers.length > 0);
  assert.ok(rateResult.offers.every((o) => o.carrierCode === 'HLCU'));
});

test('7. Switching Mock/Live Capability Configuration & Honest Credential Status', async () => {
  const registry = createDefaultCarrierRegistry();

  const statusesWithCreds = registry.getStatuses({
    HLCU: true,
    MAEU: false,
  });

  const hlStatus = statusesWithCreds.find((s) => s.code === 'HLCU')!;
  assert.ok(hlStatus);
  assert.equal(hlStatus.credentialsConfigured, true);
  assert.equal(hlStatus.isLiveConnected, false);
  assert.equal(hlStatus.mode, 'MOCK');
  assert.equal(
    hlStatus.connectionState,
    'CREDENTIALS_CONFIGURED_UNVERIFIED'
  );

  registry.setCarrierMode('HLCU', 'LIVE');
  const hlAdapter = registry.get('HLCU')!;
  assert.equal(hlAdapter.getIntegrationMode(), 'LIVE');

  const liveStatusUnverified = resolveCarrierConnectionStatus({
    code: 'HLCU',
    name: 'Hapag-Lloyd',
    shortName: 'Hapag-Lloyd',
    sourceProvider: 'HAPAG_LLOYD_DEMO',
    mode: 'LIVE',
    capabilities: hlAdapter.getCapabilities(),
    credentialsConfigured: true,
    liveVerified: false,
  });
  assert.equal(liveStatusUnverified.isLiveConnected, false);
  assert.equal(
    liveStatusUnverified.connectionState,
    'LIVE_ENABLED_UNVERIFIED'
  );

  const liveSchedRes = await hlAdapter.searchSchedules({
    placeOfReceipt: 'VNHPH',
    placeOfDelivery: 'DEHAM',
  });
  assert.equal(liveSchedRes.status, 'UNAVAILABLE');
  assert.equal(liveSchedRes.error?.code, 'SCHEDULES_CREDENTIALS_MISSING');
  assert.equal(liveSchedRes.error?.category, 'AUTH_ERROR');

  registry.setCarrierMode('HLCU', 'MOCK');
  const mockSchedRes = await hlAdapter.searchSchedules({
    placeOfReceipt: 'VNHPH',
    placeOfDelivery: 'DEHAM',
  });
  assert.equal(mockSchedRes.status, 'SUCCESS');
  // OPT-D is the demo departure only Prices returns (Prices-only option).
  assert.ok(mockSchedRes.items.length >= 3);
  assert.ok(!mockSchedRes.items.some((s) => s.id === 'HL-VNHPH-DEHAM-OPT-D'));
});

test('8. Preserving Existing Demo Behavior & Multi-Carrier Rate Matching', () => {
  const schedules = getNormalizedDemoSchedules();
  const offers = getNormalizedDemoRateOffers();

  assert.equal(schedules.length, 12);
  assert.ok(offers.length >= 8);

  const hlMaastricht = schedules.find(
    (s) => s.id === 'HL-VNHPH-DEHAM-OPT-B'
  )!;
  const maeuMaastricht = schedules.find(
    (s) => s.id === 'MAEU-VNHPH-DEHAM-OPT-M2'
  )!;

  assert.ok(hlMaastricht);
  assert.ok(maeuMaastricht);
  assert.equal(hlMaastricht.carrierCode, 'HLCU');
  assert.equal(maeuMaastricht.carrierCode, 'MAEU');

  const hlRate = matchApplicableRateForSchedule(
    hlMaastricht,
    { equipmentType: '40HC', containerQuantity: 2 },
    offers
  );
  const maeuRate = matchApplicableRateForSchedule(
    maeuMaastricht,
    { equipmentType: '40HC', containerQuantity: 2 },
    offers
  );

  assert.ok(hlRate);
  assert.ok(maeuRate);
  assert.equal(hlRate.carrierCode, 'HLCU');
  assert.equal(maeuRate.carrierCode, 'MAEU');
  assert.notEqual(hlRate.unitPrice, maeuRate.unitPrice);

  const vnhphDehamSchedules = schedules.filter(
    (s) => s.pol.unlocode === 'VNHPH' && s.pod.unlocode === 'DEHAM'
  );
  const intel = computeRouteIntelligence(
    vnhphDehamSchedules,
    {
      polCode: 'VNHPH',
      podCode: 'DEHAM',
      etdFrom: '2026-10-20',
      etdTo: '2026-11-10',
      latestEta: '2026-12-05',
      maxTransshipments: 1,
      serviceMode: 'CY/CY',
      priority: 'SHORTEST_TRANSIT',
      equipmentType: '40HC',
      containerQuantity: 2,
    },
    offers,
    Date.parse('2026-11-10T00:00:00Z'), // fixed demo offers are valid at this fixture time
  );

  assert.ok(intel.earliestEtaOption);
  assert.ok(intel.shortestTransitOption);
  assert.ok(intel.lowestPriceOption);
  assert.ok(intel.recommendedOption);
});

test('9. Regression #1: Multi-Equipment Mixed Currencies (20GP in EUR, 40GP/40HC in USD) Preserves Equipment Currency Identity and Never Marks Offer Comparable', () => {
  const crossEquipmentMixedResponse: HlOfferResponse = {
    carrierPriceRequestReference: 'REF-CROSS-EQUIP-MIXED-CURR',
    offers: [
      {
        _scheduleId: 'HL-VNHPH-DEHAM-OPT-A',
        carrierOfferRequestReference: 'OFFER-CROSS-EQUIP-001',
        productIdentifier: 'QUICK_QUOTES',
        placeOfReceipt: 'VNHPH',
        placeOfDelivery: 'DEHAM',
        receiptTypeAtOrigin: 'CY',
        deliveryTypeAtDestination: 'CY',
        potentialQuotationValidFrom: '2026-10-15',
        potentialQuotationValidTo: '2026-11-15',
        equipments: [
          {
            requestedEquipment: {
              requestedEquipmentSizeType: '22GP',
              requestedEquipmentUnits: 2,
              isNonOperatingReefer: false,
              shippersOwnedContainer: false,
            },
            rates: [
              {
                chargeTypeCode: 'SEA',
                chargeTypeShortDescription: 'Ocean Freight 20GP in EUR',
                currency: 'EUR',
                unitOfMeasure: 'CONTAINER',
                amount: 950,
                included: false,
                chargeable: true,
                seaFreightIndicator: true,
                rateBaseType: 'CONTAINER',
              },
              {
                chargeTypeCode: 'MFR',
                chargeTypeShortDescription: 'Marine Fuel Recovery 20GP in EUR',
                currency: 'EUR',
                unitOfMeasure: 'CONTAINER',
                amount: 180,
                included: false,
                chargeable: true,
                seaFreightIndicator: false,
                rateBaseType: 'CONTAINER',
              },
            ],
          },
          {
            requestedEquipment: {
              requestedEquipmentSizeType: '42GP',
              requestedEquipmentUnits: 2,
              isNonOperatingReefer: false,
              shippersOwnedContainer: false,
            },
            rates: [
              {
                chargeTypeCode: 'SEA',
                chargeTypeShortDescription: 'Ocean Freight 40GP in USD',
                currency: 'USD',
                unitOfMeasure: 'CONTAINER',
                amount: 1380,
                included: false,
                chargeable: true,
                seaFreightIndicator: true,
                rateBaseType: 'CONTAINER',
              },
              {
                chargeTypeCode: 'MFR',
                chargeTypeShortDescription: 'Marine Fuel Recovery 40GP in USD',
                currency: 'USD',
                unitOfMeasure: 'CONTAINER',
                amount: 310,
                included: false,
                chargeable: true,
                seaFreightIndicator: false,
                rateBaseType: 'CONTAINER',
              },
            ],
          },
          {
            requestedEquipment: {
              requestedEquipmentSizeType: '45GP',
              requestedEquipmentUnits: 2,
              isNonOperatingReefer: false,
              shippersOwnedContainer: false,
            },
            rates: [
              {
                chargeTypeCode: 'SEA',
                chargeTypeShortDescription: 'Ocean Freight 40HC in USD',
                currency: 'USD',
                unitOfMeasure: 'CONTAINER',
                amount: 1480,
                included: false,
                chargeable: true,
                seaFreightIndicator: true,
                rateBaseType: 'CONTAINER',
              },
              {
                chargeTypeCode: 'MFR',
                chargeTypeShortDescription: 'Marine Fuel Recovery 40HC in USD',
                currency: 'USD',
                unitOfMeasure: 'CONTAINER',
                amount: 330,
                included: false,
                chargeable: true,
                seaFreightIndicator: false,
                rateBaseType: 'CONTAINER',
              },
            ],
          },
        ],
      },
    ],
  };

  const { offers, errors } = normalizeHapagOfferResponse(
    crossEquipmentMixedResponse,
    'MOCK'
  );
  assert.equal(errors.length, 0);
  assert.equal(offers.length, 1);

  const offer = offers[0];
  // Offer-level currency must NOT be overwritten to 'USD' by the last equipment
  assert.notEqual(offer.currency, 'USD');
  assert.equal(offer.currency, 'MIXED');
  // Mixed-currency offer across equipments must NEVER be marked directly comparable
  assert.equal(offer.isCompleteComparable, false);
  assert.ok(offer.incomparabilityReason?.includes('EUR'));
  assert.ok(offer.incomparabilityReason?.includes('USD'));

  // Each equipment breakdown must preserve its own exact currency identity
  assert.equal(offer.equipmentRates['20GP']?.currency, 'EUR');
  assert.equal(offer.equipmentRates['20GP']?.comparableUnitRate, 1130);
  assert.equal(offer.equipmentRates['40GP']?.currency, 'USD');
  assert.equal(offer.equipmentRates['40GP']?.comparableUnitRate, 1690);
  assert.equal(offer.equipmentRates['40HC']?.currency, 'USD');
  assert.equal(offer.equipmentRates['40HC']?.comparableUnitRate, 1810);

  // Matching against schedule preserves equipment currency (EUR for 20GP, USD for 40HC) and marks both non-comparable
  const targetSchedule = getNormalizedDemoSchedules().find(
    (s) => s.id === 'HL-VNHPH-DEHAM-OPT-A'
  )!;
  const matched20gp = matchApplicableRateForSchedule(
    targetSchedule,
    { equipmentType: '20GP', containerQuantity: 2 },
    offers
  );
  const matched40hc = matchApplicableRateForSchedule(
    targetSchedule,
    { equipmentType: '40HC', containerQuantity: 2 },
    offers
  );

  assert.ok(matched20gp);
  assert.equal(matched20gp.currency, 'EUR');
  assert.equal(matched20gp.unitPrice, 1130);
  assert.equal(matched20gp.isDirectlyComparable, false);

  assert.ok(matched40hc);
  assert.equal(matched40hc.currency, 'USD');
  assert.equal(matched40hc.unitPrice, 1810);
  assert.equal(matched40hc.isDirectlyComparable, false);
});

test('10. Regression #2: Fixture Metadata _isCompleteComparable: true Cannot Override Pricing Safety Checks in MOCK or LIVE Mode', () => {
  const unsafeFixtureResponse: HlOfferResponse = {
    carrierPriceRequestReference: 'REF-UNSAFE-FIXTURE-OVERRIDE',
    offers: [
      {
        _scheduleId: 'HL-VNHPH-DEHAM-OPT-A',
        _isCompleteComparable: true,
        productIdentifier: 'QUICK_QUOTES_SPOT',
        placeOfReceipt: 'VNHPH',
        placeOfDelivery: 'DEHAM',
        receiptTypeAtOrigin: 'CY',
        deliveryTypeAtDestination: 'CY',
        equipments: [
          {
            requestedEquipment: {
              requestedEquipmentSizeType: '45GP',
              requestedEquipmentUnits: 2,
              isNonOperatingReefer: false,
              shippersOwnedContainer: false,
            },
            rates: [
              {
                chargeTypeCode: 'SEA',
                currency: 'EUR',
                unitOfMeasure: 'CONTAINER',
                amount: 1400,
                included: false,
                chargeable: true,
                seaFreightIndicator: true,
                rateBaseType: 'CONTAINER',
              },
              {
                chargeTypeCode: 'MFR',
                currency: 'USD',
                unitOfMeasure: 'CONTAINER',
                amount: 310,
                included: false,
                chargeable: true,
                seaFreightIndicator: false,
                rateBaseType: 'CONTAINER',
              },
            ],
          },
        ],
      },
    ],
  };

  const mockNorm = normalizeHapagOfferResponse(unsafeFixtureResponse, 'MOCK');
  assert.equal(mockNorm.offers.length, 1);
  assert.equal(mockNorm.offers[0].isCompleteComparable, false);
  assert.ok(mockNorm.offers[0].incomparabilityReason);

  const liveNorm = normalizeHapagOfferResponse(unsafeFixtureResponse, 'LIVE');
  assert.equal(liveNorm.offers.length, 1);
  assert.equal(liveNorm.offers[0].isCompleteComparable, false);
  assert.ok(liveNorm.offers[0].incomparabilityReason);
});

test('11. Regression #3: Successful Schedule Search with Failed Price Search Preserves and Surfaces rateDiagnostics Separately', async () => {
  const filters: PlannerSearchFilters = {
    polCode: 'VNHPH',
    podCode: 'DEHAM',
    etdFrom: '2026-10-20',
    etdTo: '2026-11-10',
    latestEta: '2026-12-05',
    maxTransshipments: 1,
    serviceMode: 'CY/CY',
    priority: 'SHORTEST_TRANSIT',
    equipmentType: '40HC',
    containerQuantity: 2,
    quoteProductFilter: 'ALL',
    carrierFilter: 'HLCU',
  };

  const sampleSchedule = getNormalizedDemoSchedules()[0];
  const coordinator = new AuthoritativeSearchCoordinator();

  const res = await coordinator.runSearch(filters, {
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          schedules: [sampleSchedule],
          offers: [],
          scheduleDiagnostics: [
            {
              carrierCode: 'HLCU',
              carrierName: 'Hapag-Lloyd',
              sourceProvider: 'HAPAG_LLOYD_DEMO',
              sourceMode: 'MOCK',
              sourceLabelVi: 'Dữ liệu lịch tàu (DEMO)',
              status: 'SUCCESS',
              items: [sampleSchedule],
              durationMs: 4,
            },
          ],
          rateDiagnostics: [
            {
              carrierCode: 'HLCU',
              carrierName: 'Hapag-Lloyd',
              sourceProvider: 'HAPAG_LLOYD_DEMO',
              sourceMode: 'MOCK',
              sourceLabelVi: 'Lỗi dịch vụ báo giá',
              status: 'ERROR',
              items: [],
              error: {
                carrierCode: 'HLCU',
                carrierName: 'Hapag-Lloyd',
                category: 'API_ERROR',
                code: 'HTTP_503',
                httpStatus: 503,
                globalTransactionId: 'GTX-PRICES-503-001',
                messageVi:
                  'Hapag-Lloyd Prices API trả về lỗi (503): Pricing engine temporarily unavailable [globalTransactionId: GTX-PRICES-503-001]',
              },
              durationMs: 12,
            },
          ],
          hasPartialFailure: true,
          dataSourceMode: 'MOCK_ONLY',
          dataSourceSummaryVi: 'Schedule OK, Prices API Failed',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      ),
  });

  assert.ok(res);
  const state = coordinator.getState();
  assert.equal(state.schedules.length, 1);
  assert.equal(state.offers.length, 0);
  assert.equal(state.scheduleDiagnostics.length, 1);
  assert.equal(state.scheduleDiagnostics[0].status, 'SUCCESS');
  assert.equal(state.rateDiagnostics.length, 1);
  assert.equal(state.rateDiagnostics[0].status, 'ERROR');
  assert.equal(state.rateDiagnostics[0].error?.code, 'HTTP_503');

  const separated = extractActiveSearchDiagnostics({
    scheduleDiagnostics: state.scheduleDiagnostics,
    rateDiagnostics: state.rateDiagnostics,
  });
  assert.equal(separated.hasScheduleError, false);
  assert.equal(separated.scheduleErrors.length, 0);
  assert.equal(separated.hasRateError, true);
  assert.equal(separated.rateErrors.length, 1);
  assert.ok(
    separated.rateErrors[0].error?.messageVi.includes('GTX-PRICES-503-001')
  );
});

test('12. Regression #4: normalizeHapagRateLine Classifies rateBaseType CONTAINER with unitOfMeasure UNIT as PER_CONTAINER and Excludes Ambiguous Units from Comparable Totals', () => {
  const ambiguousContainerLine = normalizeHapagRateLine({
    chargeTypeCode: 'SLF',
    chargeTypeShortDescription: 'Container Seal / Equipment Unit Fee',
    currency: 'USD',
    unitOfMeasure: 'UNIT',
    amount: 45,
    included: false,
    chargeable: true,
    seaFreightIndicator: false,
    rateBaseType: 'CONTAINER',
  });

  // Must be classified as PER_CONTAINER per YAML RateBaseType='CONTAINER', NEVER PER_CARGO_ITEM
  assert.equal(ambiguousContainerLine.basis, 'PER_CONTAINER');
  // Ambiguous unitOfMeasure ('UNIT' instead of 'CONTAINER') must NEVER be automatically included in comparable total
  assert.equal(ambiguousContainerLine.includedInComparableTotal, false);
  assert.equal(ambiguousContainerLine.category, 'SURCHARGE_EXCLUDED');

  const offerWithAmbiguousUnit: HlOfferResponse = {
    carrierPriceRequestReference: 'REF-AMBIGUOUS-UNIT',
    offers: [
      {
        _scheduleId: 'HL-VNHPH-DEHAM-OPT-A',
        productIdentifier: 'QUICK_QUOTES',
        placeOfReceipt: 'VNHPH',
        placeOfDelivery: 'DEHAM',
        receiptTypeAtOrigin: 'CY',
        deliveryTypeAtDestination: 'CY',
        equipments: [
          {
            requestedEquipment: {
              requestedEquipmentSizeType: '45GP',
              requestedEquipmentUnits: 2,
              isNonOperatingReefer: false,
              shippersOwnedContainer: false,
            },
            rates: [
              {
                chargeTypeCode: 'SEA',
                chargeTypeShortDescription: 'Ocean Freight',
                currency: 'USD',
                unitOfMeasure: 'CONTAINER',
                amount: 1400,
                included: false,
                chargeable: true,
                seaFreightIndicator: true,
                rateBaseType: 'CONTAINER',
              },
              {
                chargeTypeCode: 'SLF',
                chargeTypeShortDescription: 'Container Seal / Equipment Unit Fee',
                currency: 'USD',
                unitOfMeasure: 'UNIT',
                amount: 45,
                included: false,
                chargeable: true,
                seaFreightIndicator: false,
                rateBaseType: 'CONTAINER',
              },
            ],
          },
        ],
      },
    ],
  };

  const normAmbiguous = normalizeHapagOfferResponse(
    offerWithAmbiguousUnit,
    'MOCK'
  );
  assert.equal(normAmbiguous.offers.length, 1);
  const offer = normAmbiguous.offers[0];
  const hc = offer.equipmentRates['40HC']!;

  // 45 USD with unitOfMeasure='UNIT' must NOT be added to 1400 USD
  assert.equal(hc.oceanFreight, 1400);
  assert.equal(hc.comparableUnitRate, 1400);
  // Offer must be marked non-comparable because it has a chargeable rate with an ambiguous unit ('UNIT')
  assert.equal(offer.isCompleteComparable, false);
  assert.ok(offer.incomparabilityReason?.includes('UNIT'));
});

test('13. Phase 2: Commercial Schedules v1.0.2 LIVE HTTP Client (/point-to-point-routes & /vessel-schedules) and Error Handling', async () => {
  let capturedUrl = '';
  let capturedHeaders: Record<string, string> = {};

  const sampleLiveRoutes: DcsaPointToPoint[] = [
    {
      solutionNumber: 1,
      receiptTypeAtOrigin: 'CY',
      deliveryTypeAtDestination: 'CY',
      transitTime: 29,
      placeOfReceipt: {
        facilityTypeCode: 'POTE',
        dateTime: '2026-10-27T10:00:00Z',
        location: {
          locationName: 'Hai Phong',
          UNLocationCode: 'VNHPH',
        },
      },
      placeOfDelivery: {
        facilityTypeCode: 'POTE',
        dateTime: '2026-11-25T16:00:00Z',
        location: {
          locationName: 'Hamburg',
          UNLocationCode: 'DEHAM',
        },
      },
      legs: [
        {
          sequenceNumber: 1,
          transport: {
            modeOfTransport: 'VESSEL',
            vessel: {
              vesselIMONumber: '9801013',
              name: 'COMMUNITY PELICAN',
            },
            servicePartners: [
              {
                carrierCode: 'HLCU',
                carrierServiceCode: 'FE3',
                carrierExportVoyageNumber: '832Q',
              },
            ],
          },
          departure: {
            facilityTypeCode: 'POTE',
            dateTime: '2026-10-27T10:00:00Z',
            location: {
              locationName: 'Hai Phong',
              UNLocationCode: 'VNHPH',
            },
          },
          arrival: {
            facilityTypeCode: 'POTE',
            dateTime: '2026-11-25T16:00:00Z',
            location: {
              locationName: 'Hamburg',
              UNLocationCode: 'DEHAM',
            },
          },
        },
      ],
    },
  ];

  const client = new HapagLloydSchedulesHttpClient({
    baseUrl: 'https://api.hlag.com/hlag/external/v1',
    clientId: 'fixture-id',
    clientSecret: 'fixture',
    timeoutMs: 5000,
    fetchImpl: async (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response(JSON.stringify(sampleLiveRoutes), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'API-Version': '1',
        },
      });
    },
  });

  const validQuery = validateAndMapHapagScheduleQuery({
    placeOfReceipt: 'VNHPH',
    placeOfDelivery: 'DEHAM',
    departureStartDate: '2026-10-20',
    departureEndDate: '2026-11-10',
    maxTranshipment: 1,
  });
  assert.equal(validQuery.valid, true);
  if (validQuery.valid) {
    const ptpRes = await client.fetchPointToPointRoutes(validQuery.params);
    assert.equal(ptpRes.ok, true);
    if (ptpRes.ok) {
      assert.ok(
        capturedUrl.startsWith(
          'https://api.hlag.com/hlag/external/v1/point-to-point-routes?'
        )
      );
      assert.ok(capturedUrl.includes('placeOfReceipt=VNHPH'));
      assert.ok(capturedUrl.includes('placeOfDelivery=DEHAM'));
      assert.equal(capturedHeaders['X-IBM-Client-Id'], 'fixture-id');
      assert.equal(
        capturedHeaders['X-IBM-Client-Secret'],
        'fixture'
      );
      assert.equal(capturedHeaders['API-Version'], '1');

      const { schedules: normSchedules } = normalizeHapagPointToPointResponse(
        ptpRes.data,
        'LIVE'
      );
      assert.equal(normSchedules.length, 1);
      assert.equal(normSchedules[0].sourceMode, 'LIVE');
      assert.equal(normSchedules[0].vesselName, 'COMMUNITY PELICAN');
      assert.equal(normSchedules[0].voyageNumber, '832Q');
      // Missing cutOffTimes in live response must NOT be invented
      assert.equal(normSchedules[0].cutOffs.length, 1);
      assert.equal(normSchedules[0].cutOffs[0].status, 'NOT_IN_SNAPSHOT');
    }
  }

  // 13b. Vessel Schedule validation & normalization (/vessel-schedules)
  const invalidVesselQuery = validateAndMapHapagVesselScheduleQuery({});
  assert.equal(invalidVesselQuery.valid, false);
  if (!invalidVesselQuery.valid) {
    assert.equal(invalidVesselQuery.error.code, '7003');
  }

  const validVesselQuery = validateAndMapHapagVesselScheduleQuery({
    vesselIMONumber: '9501332',
    UNLocationCode: 'SGSIN',
  });
  assert.equal(validVesselQuery.valid, true);

  const sampleVesselSchedulePayload: DcsaServiceSchedule[] = [
    {
      carrierServiceName: 'Example service 07',
      carrierServiceCode: 'FE3',
      vesselSchedules: [
        {
          isDummyVessel: false,
          vessel: {
            vesselIMONumber: '9501332',
            name: 'EXAMPLE VOYAGER AD',
          },
          transportCalls: [
            {
              transportCallReference: 'TC-SGSIN-001',
              location: {
                UNLocationCode: 'SGSIN',
                locationName: 'Singapore',
                facilitySMDGCode: 'PSABT',
              },
              carrierImportVoyageNumber: '2641W',
              carrierExportVoyageNumber: '2641W',
              timestamps: [
                {
                  eventTypeCode: 'ARRI',
                  eventClassifierCode: 'EST',
                  eventDateTime: '2026-10-28T09:00:00+08:00',
                },
                {
                  eventTypeCode: 'DEPA',
                  eventClassifierCode: 'PLN',
                  eventDateTime: '2026-10-29T04:00:00+08:00',
                },
              ],
            },
          ],
        },
      ],
    },
  ];

  const { vesselSchedules: normVessels } = normalizeHapagVesselScheduleResponse(
    sampleVesselSchedulePayload,
    'LIVE'
  );
  assert.equal(normVessels.length, 1);
  assert.equal(normVessels[0].vesselIMONumber, '9501332');
  assert.equal(normVessels[0].vesselName, 'EXAMPLE VOYAGER AD');
  assert.equal(normVessels[0].transportCalls.length, 1);
  assert.equal(normVessels[0].transportCalls[0].unlocode, 'SGSIN');

  // 13c. Rate limit (429) and secret redaction
  const rateLimitClient = new HapagLloydSchedulesHttpClient({
    baseUrl: 'https://api.hlag.com/hlag/external/v1',
    clientId: 'SECRET_ID_12345',
    clientSecret: 'SUPER_SECRET_TOKEN_999',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          message:
            'Rate limit exceeded for X-IBM-Client-Secret=SUPER_SECRET_TOKEN_999',
        }),
        { status: 429, headers: { 'Content-Type': 'application/json' } }
      ),
  });
  if (validQuery.valid) {
    const rlRes = await rateLimitClient.fetchPointToPointRoutes(
      validQuery.params
    );
    assert.equal(rlRes.ok, false);
    if (!rlRes.ok) {
      assert.equal(rlRes.error.category, 'RATE_LIMIT');
      assert.equal(rlRes.error.httpStatus, 429);
      assert.equal(
        rlRes.error.technicalDetail?.includes('SUPER_SECRET_TOKEN_999'),
        false
      );
    }
  }
});

test('14. Phase 2: Prices API v2.1.4 Strict LIVE Validation, POST /prices, and POST /quotations Creation Guard', async () => {
  // 14a. Strict LIVE mode rejects demo placeholder email (contact-17@example.test)
  const demoEmailInLive = buildAndValidateHapagOfferRequest(
    {
      placeOfReceipt: 'VNHPH',
      placeOfDelivery: 'DEHAM',
      equipmentType: '40HC',
      quantity: 2,
      receiptTypeAtOrigin: 'CY',
      deliveryTypeAtDestination: 'CY',
      earliestDepartureDate: '2026-11-25',
      cargoGrossWeight: 21500,
      customerIdentifier: 'contact-17@example.test',
      productIdentifiers: ['QUICK_QUOTES_SPOT'],
    },
    { strictLiveMode: true, referenceToday: '2026-11-04' }
  );
  assert.equal(demoEmailInLive.valid, false);
  if (!demoEmailInLive.valid) {
    assert.equal(
      demoEmailInLive.error.code,
      'PRICES_MISSING_LIVE_CUSTOMER_IDENTIFIER'
    );
  }

  // 14b. Strict LIVE mode rejects missing cargoGrossWeight (never invents default 18,000 KG)
  const missingWeightInLive = buildAndValidateHapagOfferRequest(
    {
      placeOfReceipt: 'VNHPH',
      placeOfDelivery: 'DEHAM',
      equipmentType: '40HC',
      quantity: 2,
      receiptTypeAtOrigin: 'CY',
      deliveryTypeAtDestination: 'CY',
      earliestDepartureDate: '2026-11-25',
      customerIdentifier: 'fixture-contact-07@example.test',
      productIdentifiers: ['QUICK_QUOTES_SPOT'],
    },
    { strictLiveMode: true, referenceToday: '2026-11-04' }
  );
  assert.equal(missingWeightInLive.valid, false);
  if (!missingWeightInLive.valid) {
    assert.equal(
      missingWeightInLive.error.code,
      'PRICES_MISSING_LIVE_CARGO_WEIGHT'
    );
  }

  // 14c. Prohibited DG classes (1, 6.2, 7) and SOC with QUICK_QUOTES_SPOT
  const prohibitedDgClass = buildAndValidateHapagOfferRequest(
    {
      placeOfReceipt: 'VNHPH',
      placeOfDelivery: 'DEHAM',
      equipmentType: '40HC',
      quantity: 1,
      receiptTypeAtOrigin: 'CY',
      deliveryTypeAtDestination: 'CY',
      earliestDepartureDate: '2026-11-25',
      cargoGrossWeight: 18000,
      customerIdentifier: 'fixture-contact-07@example.test',
      isHazardous: true,
      imoClass: '6.2',
      unNumber: '2814',
      productIdentifiers: ['QUICK_QUOTES'],
    },
    { strictLiveMode: true, referenceToday: '2026-11-04' }
  );
  assert.equal(prohibitedDgClass.valid, false);
  if (!prohibitedDgClass.valid) {
    assert.equal(
      prohibitedDgClass.error.code,
      'DANGEROUS_GOODS_RESTRICTION'
    );
  }

  const socWithSpot = buildAndValidateHapagOfferRequest(
    {
      placeOfReceipt: 'VNHPH',
      placeOfDelivery: 'DEHAM',
      equipmentType: '40HC',
      quantity: 1,
      receiptTypeAtOrigin: 'CY',
      deliveryTypeAtDestination: 'CY',
      earliestDepartureDate: '2026-11-25',
      cargoGrossWeight: 18000,
      customerIdentifier: 'fixture-contact-07@example.test',
      shippersOwnedContainer: true,
      productIdentifiers: ['QUICK_QUOTES_SPOT'],
    },
    { strictLiveMode: true, referenceToday: '2026-11-04' }
  );
  assert.equal(socWithSpot.valid, false);
  if (!socWithSpot.valid) {
    assert.equal(
      socWithSpot.error.code,
      'SOC_PROHIBITED_FOR_SPOT'
    );
  }

  // 14d. Quotation creation guard: QUICK_QUOTES_SPOT must be rejected (Prices API v2.1.4 allows only QUICK_QUOTES)
  const spotQuotationAttempt = buildAndValidateHapagQuotationRequest({
    offerId: 'HL-SPOT-REF-999',
    productType: 'QUICK_QUOTES_SPOT',
    customerIdentifier: 'fixture-contact-07@example.test',
    userConfirmed: true,
  });
  assert.equal(spotQuotationAttempt.valid, false);
  if (!spotQuotationAttempt.valid) {
    assert.equal(
      spotQuotationAttempt.error.code,
      'QUOTATION_NOT_SUPPORTED_FOR_SPOT'
    );
    assert.equal(spotQuotationAttempt.error.category, 'BUSINESS_RESTRICTION');
  }

  // 14e. Quotation creation guard: userConfirmed must be true
  const unconfirmedQuotation = buildAndValidateHapagQuotationRequest({
    offerId: 'HL-QQ-REF-001',
    productType: 'QUICK_QUOTES',
    customerIdentifier: 'fixture-contact-07@example.test',
    userConfirmed: false,
  });
  assert.equal(unconfirmedQuotation.valid, false);
  if (!unconfirmedQuotation.valid) {
    assert.equal(
      unconfirmedQuotation.error.code,
      'QUOTATION_USER_CONFIRMATION_REQUIRED'
    );
  }

  // 14f. Valid QUICK_QUOTES POST /quotations via HapagLloydPricesHttpClient
  let quotationRequestBody = '';
  const pricesClient = new HapagLloydPricesHttpClient({
    baseUrl: 'https://api.hlag.com/hlag/external/v2',
    clientId: 'PRICES-CLIENT-ID',
    clientSecret: 'PRICES-CLIENT-SECRET',
    fetchImpl: async (_url, init) => {
      quotationRequestBody = String(init?.body ?? '');
      return new Response(
        JSON.stringify({
          quotationNumber: 'Q78901234',
          validFrom: '2026-10-20',
          validTo: '2026-11-20',
          expiryDate: '2026-11-20',
        }),
        { status: 201, headers: { 'Content-Type': 'application/json', Location: '/quotations/Q78901234', Expires: '2026-12-05T00:00:00Z' } }
      );
    },
  });

  const validQuotationReq = buildAndValidateHapagQuotationRequest({
    offerId: 'HL-QQ-REF-001',
    productType: 'QUICK_QUOTES',
    customerIdentifier: 'fixture-contact-07@example.test',
    userConfirmed: true,
  });
  assert.equal(validQuotationReq.valid, true);
  if (validQuotationReq.valid) {
    const qRes = await pricesClient.postQuotations(validQuotationReq.payload);
    assert.equal(qRes.ok, true);
    assert.ok(quotationRequestBody.includes('HL-QQ-REF-001'));
    if (qRes.ok) {
      const normQ = normalizeHapagQuotationResponse(
        qRes.data,
        validQuotationReq.payload,
        'LIVE'
      );
      assert.equal(normQ.errors.length, 0);
      assert.ok(normQ.quotation);
      assert.equal(normQ.quotation.quotationNumber, 'Q78901234');
      assert.equal(normQ.quotation.sourceMode, 'LIVE');
    }
  }
});

test('15. Phase 2: Verifiable Offer-to-Schedule Leg Matching, Unmatched Offer Isolation, and LIVE vs MOCK Ranking Separation', () => {
  const targetSchedule = getNormalizedDemoSchedules().find(
    (s) => s.id === 'HL-VNHPH-DEHAM-OPT-A'
  )!;
  assert.ok(targetSchedule);

  // Build a LIVE offer with NO _scheduleId, but with Offer.legs matching HL-VNHPH-DEHAM-OPT-A
  const liveOfferWithMatchingLegs: HlOfferResponse = {
    carrierPriceRequestReference: 'LIVE-LEG-MATCH-REF',
    offers: [
      {
        carrierOfferRequestReference: 'LIVE-OFFER-LEG-MATCH-001',
        productIdentifier: 'QUICK_QUOTES',
        offerValidTo: '2026-11-15T23:59:59Z',
        placeOfReceipt: 'VNHPH',
        placeOfDelivery: 'DEHAM',
        receiptTypeAtOrigin: 'CY',
        deliveryTypeAtDestination: 'CY',
        potentialQuotationValidFrom: '2026-10-15',
        potentialQuotationValidTo: '2026-11-30',
        legs: targetSchedule.legs.map((leg) => ({
          modeOfTransport: 'VESSEL',
          departureLocation: {
            unLocationCode: leg.polCode,
            locationName: leg.polName,
          },
          departureDateTime: `${leg.etd.split(' ')[0]}T10:00:00Z`,
          arrivalLocation: {
            unLocationCode: leg.podCode,
            locationName: leg.podName,
          },
          arrivalDateTime: `${leg.eta.split(' ')[0]}T14:00:00Z`,
          vesselName: leg.vesselName,
          vesselImoNumber: leg.imoNumber,
          scheduleVoyageNumber: leg.voyageNumber,
        })),
        equipments: [
          {
            requestedEquipment: {
              requestedEquipmentSizeType: '45GP',
              requestedEquipmentUnits: 2,
              isNonOperatingReefer: false,
              shippersOwnedContainer: false,
            },
            rates: [
              {
                chargeTypeCode: 'SEA',
                currency: 'USD',
                unitOfMeasure: 'CONTAINER',
                amount: 1620,
                included: false,
                chargeable: true,
                seaFreightIndicator: true,
                rateBaseType: 'CONTAINER',
              },
            ],
          },
        ],
      },
      // A second LIVE offer with a transshipment hub (CNSHA) that does NOT match targetSchedule
      {
        carrierOfferRequestReference: 'LIVE-OFFER-UNMATCHED-HUB-002',
        productIdentifier: 'QUICK_QUOTES_SPOT',
        placeOfReceipt: 'VNHPH',
        placeOfDelivery: 'DEHAM',
        receiptTypeAtOrigin: 'CY',
        deliveryTypeAtDestination: 'CY',
        potentialQuotationValidFrom: '2026-10-15',
        potentialQuotationValidTo: '2026-11-30',
        legs: [
          {
            modeOfTransport: 'VESSEL',
            departureLocation: { unLocationCode: 'VNHPH' },
            departureDateTime: '2026-10-25T10:00:00Z',
            arrivalLocation: { unLocationCode: 'CNSHA' },
            arrivalDateTime: '2026-10-30T10:00:00Z',
            vesselName: 'SHANGHAI FEEDER',
          },
          {
            modeOfTransport: 'VESSEL',
            departureLocation: { unLocationCode: 'CNSHA' },
            departureDateTime: '2026-11-01T10:00:00Z',
            arrivalLocation: { unLocationCode: 'DEHAM' },
            arrivalDateTime: '2026-11-28T10:00:00Z',
            vesselName: 'EXAMPLE VOYAGER AH',
          },
        ],
        equipments: [
          {
            requestedEquipment: {
              requestedEquipmentSizeType: '45GP',
              requestedEquipmentUnits: 2,
              isNonOperatingReefer: false,
              shippersOwnedContainer: false,
            },
            rates: [
              {
                chargeTypeCode: 'SEA',
                currency: 'USD',
                unitOfMeasure: 'CONTAINER',
                amount: 1390,
                included: false,
                chargeable: true,
                seaFreightIndicator: true,
                rateBaseType: 'CONTAINER',
              },
            ],
          },
        ],
      },
    ],
  };

  const { offers: normLiveOffers } = normalizeHapagOfferResponse(
    liveOfferWithMatchingLegs,
    'LIVE'
  );
  assert.equal(normLiveOffers.length, 2);
  assert.equal(normLiveOffers[0].scheduleId, '');

  const liveSchedule: ScheduleOption = {
    ...targetSchedule,
    sourceMode: 'LIVE',
  };

  assert.equal(matchOfferToSchedule(normLiveOffers[0], liveSchedule).status, 'MATCHED');
  assert.equal(matchOfferToSchedule(normLiveOffers[1], liveSchedule).status, 'UNMATCHED');

  const matchedRate = matchApplicableRateForSchedule(
    liveSchedule,
    { equipmentType: '40HC', containerQuantity: 2 },
    normLiveOffers
  );
  assert.ok(matchedRate);
  assert.equal(matchedRate.matchConfidence, 'VERIFIED_LEG_MATCH');
  assert.equal(matchedRate.unitPrice, 1620);

  // Unmatched offer (CNSHA hub) must be surfaced via getUnmatchedOffersForRoute and NOT attached to liveSchedule
  const unmatched = getUnmatchedOffersForRoute(
    [liveSchedule],
    normLiveOffers,
    {
      pol: 'VNHPH',
      pod: 'DEHAM',
      equipmentType: '40HC',
      containerQuantity: 2,
      quoteProductFilter: 'ALL',
    }
  );
  assert.equal(unmatched.length, 1);
  assert.equal(
    unmatched[0].carrierOfferRequestReference,
    'LIVE-OFFER-UNMATCHED-HUB-002'
  );

  // LIVE vs MOCK ranking separation: when LIVE comparable quote exists, MOCK quotes must NEVER win lowestPriceOption
  const cheapMockSchedule: ScheduleOption = {
    ...getNormalizedDemoSchedules()[1],
    sourceMode: 'MOCK',
  };
  const cheapMockOffer = {
    ...getNormalizedDemoRateOffers()[0],
    scheduleId: cheapMockSchedule.id,
    sourceMode: 'MOCK' as const,
  };

  const mixedPoolIntel = computeRouteIntelligence(
    [liveSchedule, cheapMockSchedule],
    {
      polCode: 'VNHPH',
      podCode: 'DEHAM',
      etdFrom: '2026-10-20',
      etdTo: '2026-11-10',
      latestEta: '2026-12-05',
      maxTransshipments: 1,
      serviceMode: 'CY/CY',
      priority: 'LOWEST_PRICE',
      equipmentType: '40HC',
      containerQuantity: 2,
    },
    [...normLiveOffers, cheapMockOffer],
    Date.parse('2026-11-12T00:00:00Z')
  );

  assert.ok(mixedPoolIntel.lowestPriceOption);
  assert.equal(mixedPoolIntel.lowestPriceOption.sourceMode, 'LIVE');
  assert.equal(mixedPoolIntel.lowestPriceOption.id, liveSchedule.id);
});

test('16. Phase 2: Independent Schedules/Prices Configuration, Truthful Runtime Status Progression, and No Silent Fallback on LIVE Error', async () => {
  const adapter = new HapagLloydCarrierAdapter();

  // Initial state: NOT_CONFIGURED
  const initialStatus = adapter.getStatus();
  assert.equal(
    initialStatus.schedulesIntegration?.connectionState,
    'NOT_CONFIGURED'
  );
  assert.equal(
    initialStatus.pricesIntegration?.connectionState,
    'NOT_CONFIGURED'
  );

  // Configure Schedules as LIVE with credentials, while Prices stays MOCK
  adapter.configureRuntime({
    schedulesMode: 'LIVE',
    pricesMode: 'MOCK',
    schedulesClientId: 'SCHED-ID-001',
    schedulesClientSecret: 'SCHED-SECRET-001',
  });

  const configuredStatus = adapter.getStatus();
  assert.equal(configuredStatus.schedulesIntegration?.mode, 'LIVE');
  assert.equal(
    configuredStatus.schedulesIntegration?.connectionState,
    'CONFIGURED_UNVERIFIED'
  );
  assert.equal(configuredStatus.pricesIntegration?.mode, 'MOCK');
  assert.equal(
    configuredStatus.pricesIntegration?.connectionState,
    'NOT_CONFIGURED'
  );

  // Simulate LIVE HTTP 500 failure on Schedules: must NOT fall back to MOCK schedules!
  adapter.configureRuntime({
    fetchImpl: async () =>
      new Response(JSON.stringify({ message: 'Upstream failure' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      }),
  });

  const failedLiveSched = await adapter.searchSchedules({
    placeOfReceipt: 'VNHPH',
    placeOfDelivery: 'DEHAM',
  });
  assert.equal(failedLiveSched.status, 'ERROR');
  assert.equal(failedLiveSched.sourceMode, 'LIVE');
  assert.equal(failedLiveSched.items.length, 0);

  // Meanwhile, Prices (in MOCK mode) continues working independently
  const mockPricesRes = await adapter.searchRates({
    placeOfReceipt: 'VNHPH',
    placeOfDelivery: 'DEHAM',
    equipmentType: '40HC',
    quantity: 2,
    receiptTypeAtOrigin: 'CY',
    deliveryTypeAtDestination: 'CY',
    earliestDepartureDate: '2026-10-25',
  });
  assert.equal(mockPricesRes.status, 'SUCCESS');
  assert.equal(mockPricesRes.sourceMode, 'MOCK');
  assert.ok(mockPricesRes.items.length > 0);

  // Simulate LIVE HTTP 200 success on Schedules -> transitions schedulesIntegration to LIVE_VERIFIED
  adapter.configureRuntime({
    fetchImpl: async () =>
      new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  });
  const okLiveSched = await adapter.searchSchedules({
    placeOfReceipt: 'VNHPH',
    placeOfDelivery: 'DEHAM',
  });
  assert.equal(okLiveSched.status, 'EMPTY');
  assert.equal(okLiveSched.sourceMode, 'LIVE');

  const verifiedStatus = adapter.getStatus();
  assert.equal(
    verifiedStatus.schedulesIntegration?.connectionState,
    'LIVE_VERIFIED'
  );
  assert.ok(verifiedStatus.schedulesIntegration?.lastVerifiedAt);

  // Redaction check
  const redacted = redactSensitiveCarrierText(
    'Failed call with X-IBM-Client-Secret: SCHED-SECRET-001 and token SCHED-SECRET-001',
    ['SCHED-SECRET-001']
  );
  assert.equal(redacted.includes('SCHED-SECRET-001'), false);
});

test('17. Phase 2 Safety Correction #1: CarrierRegistry.getStatuses() Preserves LIVE_VERIFIED and Reports Schedules/Prices Credentials Independently', async () => {
  const registry = createDefaultCarrierRegistry();
  const hlAdapter = registry.get('HLCU') as HapagLloydCarrierAdapter;
  assert.ok(hlAdapter);

  // Configure ONLY Schedules credentials in LIVE mode; Prices has NO credentials
  hlAdapter.configureRuntime({
    schedulesMode: 'LIVE',
    pricesMode: 'MOCK',
    schedulesClientId: 'SCHED-ONLY-ID',
    schedulesClientSecret: 'SCHED-ONLY-SECRET',
    pricesClientId: '',
    pricesClientSecret: '',
  });

  // Check via CarrierRegistry.getStatuses() (including when a map like { MAEU: false } or { HLCU: true } is passed)
  const statusesBeforeCall = registry.getStatuses({ MAEU: false });
  const hlBefore = statusesBeforeCall.find((s) => s.code === 'HLCU')!;
  assert.equal(hlBefore.schedulesIntegration?.credentialsConfigured, true);
  assert.equal(
    hlBefore.schedulesIntegration?.connectionState,
    'CONFIGURED_UNVERIFIED'
  );
  // Missing Prices credentials MUST NOT appear configured merely because Schedules credentials exist!
  assert.equal(hlBefore.pricesIntegration?.credentialsConfigured, false);
  assert.equal(
    hlBefore.pricesIntegration?.connectionState,
    'NOT_CONFIGURED'
  );

  // Even if someone passes { HLCU: true } into registry.getStatuses(), Prices must STILL report credentialsConfigured: false
  const statusesWithGlobalMap = registry.getStatuses({
    HLCU: true,
    MAEU: false,
  });
  const hlFromGlobalMap = statusesWithGlobalMap.find((s) => s.code === 'HLCU')!;
  assert.equal(hlFromGlobalMap.schedulesIntegration?.credentialsConfigured, true);
  assert.equal(hlFromGlobalMap.pricesIntegration?.credentialsConfigured, false);
  assert.equal(
    hlFromGlobalMap.pricesIntegration?.connectionState,
    'NOT_CONFIGURED'
  );

  // Execute a verified LIVE schedules call (valid empty DCSA array [])
  const futureDates = computeValidLiveSearchDates();
  hlAdapter.configureRuntime({
    fetchImpl: async () =>
      new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  });

  const liveSchedRes = await hlAdapter.searchSchedules({
    placeOfReceipt: 'VNHPH',
    placeOfDelivery: 'DEHAM',
    departureStartDate: futureDates.etdFrom,
  });
  assert.equal(liveSchedRes.status, 'EMPTY');

  // Verify that CarrierRegistry.getStatuses() preserves LIVE_VERIFIED (does NOT override with hardcoded false!)
  const statusesAfterCall = registry.getStatuses({ MAEU: false });
  const hlAfter = statusesAfterCall.find((s) => s.code === 'HLCU')!;
  assert.equal(hlAfter.isLiveConnected, true);
  assert.equal(hlAfter.connectionState, 'LIVE_VERIFIED');
  assert.equal(
    hlAfter.schedulesIntegration?.connectionState,
    'LIVE_VERIFIED'
  );
  assert.equal(hlAfter.schedulesIntegration?.liveVerifiedRuntime, true);
  // Prices remains NOT_CONFIGURED and unverified
  assert.equal(hlAfter.pricesIntegration?.credentialsConfigured, false);
  assert.equal(hlAfter.pricesIntegration?.connectionState, 'NOT_CONFIGURED');
  assert.equal(hlAfter.pricesIntegration?.liveVerifiedRuntime, false);

  // Now simulate an unauthorized (401) failure on Schedules -> must clear LIVE_VERIFIED
  hlAdapter.configureRuntime({
    fetchImpl: async () =>
      new Response(JSON.stringify({ httpMessage: 'Unauthorized' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
  });
  const unauthRes = await hlAdapter.searchSchedules({
    placeOfReceipt: 'VNHPH',
    placeOfDelivery: 'DEHAM',
    departureStartDate: futureDates.etdFrom,
  });
  assert.equal(unauthRes.status, 'ERROR');
  const statusesAfterUnauth = registry.getStatuses({ MAEU: false });
  const hlAfterUnauth = statusesAfterUnauth.find((s) => s.code === 'HLCU')!;
  assert.equal(hlAfterUnauth.isLiveConnected, false);
  assert.equal(
    hlAfterUnauth.schedulesIntegration?.connectionState,
    'CONFIGURED_UNVERIFIED'
  );
  assert.equal(
    hlAfterUnauth.schedulesIntegration?.liveVerifiedRuntime,
    false
  );
  assert.ok(hlAfterUnauth.schedulesIntegration?.lastErrorMessageVi);
});

test('18. Phase 2 Safety Correction #2: Validate Business Responses Against OpenAPI Contract Before Declaring LIVE_VERIFIED', async () => {
  const futureDates = computeValidLiveSearchDates();
  const adapter = new HapagLloydCarrierAdapter({
    schedulesMode: 'LIVE',
    pricesMode: 'LIVE',
    schedulesClientId: 'SCHED-ID',
    schedulesClientSecret: 'SCHED-SECRET',
    pricesClientId: 'PRICES-ID',
    pricesClientSecret: 'PRICES-SECRET',
    defaultCustomerIdentifier: 'fixture-contact-07@example.test',
  });

  // 18a. Prices HTTP 200 with malformed offers field (`offers: "not-an-array"`) -> ERROR and NOT LIVE_VERIFIED
  adapter.configureRuntime({
    fetchImpl: async () =>
      new Response(JSON.stringify({ offers: 'not-an-array' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  });

  const malformedOffersFieldRes = await adapter.searchRates({
    placeOfReceipt: 'VNHPH',
    placeOfDelivery: 'DEHAM',
    equipmentType: '40HC',
    quantity: 2,
    cargoGrossWeight: 18000,
    receiptTypeAtOrigin: 'CY',
    deliveryTypeAtDestination: 'CY',
    earliestDepartureDate: futureDates.etdFrom,
  });
  assert.equal(malformedOffersFieldRes.status, 'ERROR');
  assert.equal(
    malformedOffersFieldRes.error?.code,
    'PRICES_MALFORMED_OFFERS_FIELD'
  );
  assert.notEqual(
    adapter.getStatus().pricesIntegration?.connectionState,
    'LIVE_VERIFIED'
  );
  assert.equal(
    adapter.getStatus().pricesIntegration?.liveVerifiedRuntime,
    false
  );

  // 18b. Prices HTTP 200 with missing `offers` and no `overarchingErrorReason` (`{}`) -> ERROR and NOT LIVE_VERIFIED
  adapter.configureRuntime({
    fetchImpl: async () =>
      new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  });
  const missingOffersArrayRes = await adapter.searchRates({
    placeOfReceipt: 'VNHPH',
    placeOfDelivery: 'DEHAM',
    equipmentType: '40HC',
    quantity: 2,
    cargoGrossWeight: 18000,
    receiptTypeAtOrigin: 'CY',
    deliveryTypeAtDestination: 'CY',
    earliestDepartureDate: futureDates.etdFrom,
  });
  assert.equal(missingOffersArrayRes.status, 'ERROR');
  assert.equal(
    missingOffersArrayRes.error?.code,
    'PRICES_MISSING_OFFERS_ARRAY'
  );
  assert.equal(
    adapter.getStatus().pricesIntegration?.liveVerifiedRuntime,
    false
  );

  // 18c. Prices HTTP 200 with malformed Offer item inside `offers: [{}]` -> ERROR and NOT LIVE_VERIFIED
  adapter.configureRuntime({
    fetchImpl: async () =>
      new Response(JSON.stringify({ offers: [{ foo: 'bar' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  });
  const malformedOfferItemRes = await adapter.searchRates({
    placeOfReceipt: 'VNHPH',
    placeOfDelivery: 'DEHAM',
    equipmentType: '40HC',
    quantity: 2,
    cargoGrossWeight: 18000,
    receiptTypeAtOrigin: 'CY',
    deliveryTypeAtDestination: 'CY',
    earliestDepartureDate: futureDates.etdFrom,
  });
  assert.equal(malformedOfferItemRes.status, 'ERROR');
  assert.equal(
    malformedOfferItemRes.error?.code,
    'PRICES_MALFORMED_OFFER_ITEM'
  );
  assert.equal(
    adapter.getStatus().pricesIntegration?.liveVerifiedRuntime,
    false
  );

  // 18d. Valid empty OfferResponse (`{ offers: [] }`) -> distinguishable as EMPTY and marks LIVE_VERIFIED
  adapter.configureRuntime({
    fetchImpl: async () =>
      new Response(JSON.stringify({ offers: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  });
  const validEmptyOffersRes = await adapter.searchRates({
    placeOfReceipt: 'VNHPH',
    placeOfDelivery: 'DEHAM',
    equipmentType: '40HC',
    quantity: 2,
    cargoGrossWeight: 18000,
    receiptTypeAtOrigin: 'CY',
    deliveryTypeAtDestination: 'CY',
    earliestDepartureDate: futureDates.etdFrom,
  });
  assert.equal(validEmptyOffersRes.status, 'EMPTY');
  assert.equal(validEmptyOffersRes.items.length, 0);
  assert.equal(validEmptyOffersRes.error, undefined);
  assert.equal(
    adapter.getStatus().pricesIntegration?.connectionState,
    'LIVE_VERIFIED'
  );
  assert.equal(
    adapter.getStatus().pricesIntegration?.liveVerifiedRuntime,
    true
  );

  // 18e. Commercial Schedules HTTP 200 with malformed item `[{}]` -> ERROR and resets LIVE_VERIFIED to false
  adapter.configureRuntime({
    fetchImpl: async () =>
      new Response(JSON.stringify([{ invalidScheduleItem: true }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  });
  const malformedSchedRes = await adapter.searchSchedules({
    placeOfReceipt: 'VNHPH',
    placeOfDelivery: 'DEHAM',
    departureStartDate: futureDates.etdFrom,
  });
  assert.equal(malformedSchedRes.status, 'ERROR');
  assert.equal(
    malformedSchedRes.error?.code,
    'DCSA_MALFORMED_SCHEDULE_ITEM'
  );
  assert.equal(
    adapter.getStatus().schedulesIntegration?.liveVerifiedRuntime,
    false
  );

  // 18f. Vessel Schedules HTTP 200 with malformed item `[{}]` -> ERROR and NOT LIVE_VERIFIED
  const malformedVesselRes = await adapter.searchVesselSchedules({
    carrierServiceCode: 'FE3',
  });
  assert.equal(malformedVesselRes.status, 'ERROR');
  assert.equal(
    malformedVesselRes.error?.code,
    'DCSA_MALFORMED_VESSEL_SCHEDULE_ITEM'
  );
  assert.equal(
    adapter.getStatus().schedulesIntegration?.liveVerifiedRuntime,
    false
  );
});

/** The server's confirm step: re-derive the reviewed preview, then write with it. */
async function confirmedQuotation(
  adapter: HapagLloydCarrierAdapter,
  request: Parameters<HapagLloydCarrierAdapter['createQuotationFromOffer']>[0],
) {
  const reviewed = (await adapter.prepareQuotationFromOffer({ ...request, userConfirmed: false })).items[0];
  return adapter.createQuotationFromOffer({ ...request, userConfirmed: true, reviewedPreview: reviewed });
}

test('19. Phase 2 Safety Correction #3: Protect LIVE Quotation Creation (Default Disabled, Server Auth Token, and Server-Verified Offer Identity/Product Eligibility)', async (t) => {
  // Test the authorization gates while the fixed offer/quotation fixtures are valid.
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-11-10T00:00:00Z')});
  const adapter = new HapagLloydCarrierAdapter({
    pricesMode: 'LIVE',
    pricesClientId: 'PRICES-ID',
    pricesClientSecret: 'PRICES-SECRET',
    defaultCustomerIdentifier: 'fixture-contact-07@example.test',
  });

  // Register both a verified LIVE QUICK_QUOTES offer and a verified LIVE QUICK_QUOTES_SPOT offer on the server
  const baseDemoOffer = getNormalizedDemoRateOffers()[0];
  adapter.registerVerifiedOffer({
    ...baseDemoOffer,
    id: 'LIVE-VERIFIED-QQ-001',
    carrierOfferRequestReference: 'LIVE-VERIFIED-QQ-001',
    productType: 'QUICK_QUOTES',
    sourceMode: 'LIVE',
  });
  adapter.registerVerifiedOffer({
    ...baseDemoOffer,
    id: 'LIVE-VERIFIED-SPOT-002',
    carrierOfferRequestReference: 'LIVE-VERIFIED-SPOT-002',
    productType: 'QUICK_QUOTES_SPOT',
    sourceMode: 'LIVE',
  });

  // 19a. LIVE quotation creation is disabled by default even when userConfirmed=true
  const defaultDisabledRes = await adapter.createQuotationFromOffer({
    offerId: 'LIVE-VERIFIED-QQ-001',
    productType: 'QUICK_QUOTES',
    customerIdentifier: 'fixture-contact-07@example.test',
    userConfirmed: true,
  });
  assert.equal(defaultDisabledRes.status, 'UNAVAILABLE');
  assert.equal(
    defaultDisabledRes.error?.code,
    'LIVE_QUOTATION_CREATION_DISABLED_BY_DEFAULT'
  );

  // 19b. Enabling LIVE quotations needs no separate token; without the server-recorded user
  // confirmation nothing is sent to the carrier.
  let carrierCalls = 0;
  adapter.configureRuntime({
    enableLiveQuotations: true,
    fetchImpl: async () => {
      carrierCalls += 1;
      throw new Error('carrier must not be contacted without confirmation');
    },
  });

  const unconfirmedRes = await adapter.createQuotationFromOffer({
    offerId: 'LIVE-VERIFIED-QQ-001',
    productType: 'QUICK_QUOTES',
    customerIdentifier: 'fixture-contact-07@example.test',
    userConfirmed: false,
  });
  assert.equal(unconfirmedRes.status, 'ERROR');
  assert.equal(unconfirmedRes.error?.code, 'QUOTATION_USER_CONFIRMATION_REQUIRED');
  assert.equal(carrierCalls, 0);

  // 19c. Unverified/unknown offerId is rejected on the server
  const unverifiedOfferRes = await adapter.createQuotationFromOffer({
    offerId: 'BROWSER-FABRICATED-OFFER-999',
    productType: 'QUICK_QUOTES',
    customerIdentifier: 'fixture-contact-07@example.test',
    userConfirmed: true,
  });
  assert.equal(unverifiedOfferRes.status, 'ERROR');
  assert.equal(
    unverifiedOfferRes.error?.code,
    'QUOTATION_UNVERIFIED_OFFER_ID'
  );

  // 19d. Browser spoofs productType: 'QUICK_QUOTES' for a server-verified QUICK_QUOTES_SPOT offer -> server rejects with QUOTATION_NOT_SUPPORTED_FOR_SPOT!
  const spoofedSpotOfferRes = await adapter.createQuotationFromOffer({
    offerId: 'LIVE-VERIFIED-SPOT-002',
    productType: 'QUICK_QUOTES', // Spoofed by client!
    customerIdentifier: 'fixture-contact-07@example.test',
    userConfirmed: true,
  });
  assert.equal(spoofedSpotOfferRes.status, 'ERROR');
  assert.equal(
    spoofedSpotOfferRes.error?.code,
    'QUOTATION_NOT_SUPPORTED_FOR_SPOT'
  );
  assert.equal(
    spoofedSpotOfferRes.error?.category,
    'BUSINESS_RESTRICTION'
  );

  // 19e. Malformed HTTP 201 quotation response (`{}`) -> fails contract validation and does NOT set LIVE_VERIFIED
  adapter.configureRuntime({
    fetchImpl: async () =>
      new Response(JSON.stringify({}), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      }),
  });
  const malformedQuotationRes = await confirmedQuotation(adapter, {
    offerId: 'LIVE-VERIFIED-QQ-001',
    productType: 'QUICK_QUOTES',
    customerIdentifier: 'fixture-contact-07@example.test',
    userConfirmed: true,
  });
  assert.equal(malformedQuotationRes.status, 'ERROR');
  assert.equal(
    malformedQuotationRes.error?.code,
    'QUOTATION_MISSING_REQUIRED_FIELDS'
  );
  assert.equal(
    adapter.getStatus().pricesIntegration?.liveVerifiedRuntime,
    false
  );

  // 19f. A valid Quotation verifies its own entitlement, independently of POST /prices.
  adapter.configureRuntime({
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          quotationNumber: 'Q99887766',
          validFrom: '2026-11-05',
          validTo: '2026-12-05',
        }),
        { status: 201, headers: { 'Content-Type': 'application/json', Location: '/quotations/Q99887766', Expires: '2026-12-05T00:00:00Z' } }
      ),
  });
  const validLiveQuotationRes = await confirmedQuotation(adapter, {
    offerId: 'LIVE-VERIFIED-QQ-001',
    productType: 'QUICK_QUOTES',
    customerIdentifier: 'fixture-contact-07@example.test',
    userConfirmed: true,
  });
  assert.equal(validLiveQuotationRes.status, 'SUCCESS');
  assert.equal(validLiveQuotationRes.items[0].quotationNumber, 'Q99887766');
  assert.equal(
    adapter.getQuotationVerification().state,
    'VERIFIED'
  );

  // 19g. MOCK quotation demonstration remains functional for verified demo QUICK_QUOTES offers
  const mockAdapter = new HapagLloydCarrierAdapter('MOCK');
  const demoQuickQuoteOffer = getNormalizedDemoRateOffers().find(
    (o) => o.carrierCode === 'HLCU' && o.productType === 'QUICK_QUOTES'
  )!;
  assert.ok(demoQuickQuoteOffer);

  const mockQuotationRes = await mockAdapter.createQuotationFromOffer({
    offerId:
      demoQuickQuoteOffer.id,
    productType: 'QUICK_QUOTES',
    customerIdentifier: 'fixture-contact-04@example.test',
    userConfirmed: true,
  });
  assert.equal(mockQuotationRes.status, 'SUCCESS');
  assert.equal(mockQuotationRes.sourceMode, 'MOCK');
  assert.ok(mockQuotationRes.items[0].quotationNumber.startsWith('Q'));
});

test('20. Phase 2 Safety Correction #4: Prevent Demo Snapshot Dates From Silently Entering LIVE Requests', async () => {
  const referenceNow = new Date('2026-11-04T08:00:00Z');

  // 20a. MOCK initial filters keep the demo snapshot window (on the MOCK demo timeline) with explicit flag
  const mockFilters = buildInitialPlannerSearchFilters('MOCK', referenceNow);
  const demoShift = demoShiftDaysFor(referenceNow.getTime());
  assert.equal(mockFilters.etdFrom, shiftDateText('2026-10-20', demoShift));
  assert.equal(mockFilters.etdTo, shiftDateText('2026-11-10', demoShift));
  assert.equal(mockFilters.latestEta, shiftDateText('2026-12-05', demoShift));
  assert.equal(mockFilters.isUsingDemoSnapshotDefaults, true);

  // 20b. LIVE initial filters use valid current/future dates and never use 2026-10-20
  const liveFilters = buildInitialPlannerSearchFilters('LIVE', referenceNow);
  assert.equal(liveFilters.isUsingDemoSnapshotDefaults, false);
  assert.notEqual(liveFilters.etdFrom, '2026-10-20');
  assert.ok(liveFilters.etdFrom >= '2026-11-04');
  // B2: LIVE no longer pre-fills ETD-end / ETA-end (Prices caps latestArrivalDate itself).
  assert.equal(liveFilters.etdTo, '');
  assert.equal(liveFilters.latestEta, '');

  // 20c. Passing demo filters (or historical date 2026-10-20) into strict LIVE schedule or rate validation is rejected
  // The seeded (unshifted) demo window: historical for a LIVE request.
  const mappedFromDemoInLive = mapPlannerFiltersToCarrierRequests({ ...mockFilters, etdFrom: '2026-10-20', etdTo: '2026-11-10', latestEta: '2026-12-05' }, {
    strictLiveSchedules: true,
    strictLivePrices: true,
  });

  const schedVal = validateAndMapHapagScheduleQuery(
    mappedFromDemoInLive.scheduleQuery,
    { strictLiveMode: true, referenceToday: '2026-11-04' }
  );
  assert.equal(schedVal.valid, false);
  if (!schedVal.valid) {
    assert.equal(schedVal.error.code, 'DCSA_HISTORICAL_OR_DEMO_DATE_IN_LIVE');
  }

  // Unconfirmed DEMO cargo (18000 kg, 2 cont) is stripped in strict LIVE mode
  assert.equal(mappedFromDemoInLive.rateRequest.cargoGrossWeight, undefined);
  assert.equal(mappedFromDemoInLive.rateRequest.quantity, undefined);

  const rateVal = buildAndValidateHapagOfferRequest(
    {
      ...mappedFromDemoInLive.rateRequest,
      quantity: 1,
      cargoGrossWeight: 9000,
      customerIdentifier: 'fixture-contact-07@example.test',
    },
    { strictLiveMode: true, referenceToday: '2026-11-04' }
  );
  assert.equal(rateVal.valid, false);
  if (!rateVal.valid) {
    assert.equal(
      rateVal.error.code,
      'PRICES_HISTORICAL_OR_DEMO_DATE_IN_LIVE'
    );
  }

  // 20d. Passing LIVE-initialized filters with real customerIdentifier passes strict LIVE validation
  const mappedFromLive = mapPlannerFiltersToCarrierRequests(
    {
      ...liveFilters,
      containerQuantity: 1,
      cargoGrossWeightKg: 9000,
      customerIdentifier: 'fixture-contact-07@example.test',
    },
    {
      strictLiveSchedules: true,
      strictLivePrices: true,
    }
  );
  const validLiveSched = validateAndMapHapagScheduleQuery(
    mappedFromLive.scheduleQuery,
    { strictLiveMode: true, referenceToday: '2026-11-04' }
  );
  assert.equal(validLiveSched.valid, true);

  const validLiveRate = buildAndValidateHapagOfferRequest(
    mappedFromLive.rateRequest,
    { strictLiveMode: true, referenceToday: '2026-11-04' }
  );
  assert.equal(validLiveRate.valid, true);
});




test("Schedule-only discovery preserves server evidence, quota policy and stale safety without pricing", async () => {
  const filters = {
    ...buildInitialPlannerSearchFilters(),
    polCode: "VNHPH",
    podCode: "DEHAM",
    containerQuantity: undefined,
  };
  const schedule: ScheduleOption = {
    ...getNormalizedDemoSchedules()[0],
    sourceMode: "LIVE",
    sourceProvider: "DCSA",
  };
  const diagnostics = [
    {
      carrierCode: "HLCU",
      carrierName: "Hapag-Lloyd",
      sourceProvider: "DCSA",
      sourceMode: "LIVE",
      sourceLabelVi: "LIVE · đã lưu",
      status: "SUCCESS",
      items: [schedule],
      durationMs: 1,
      freshness: { origin: "CACHE", fetchedAt: "2026-11-09T00:00:00Z" },
    },
  ];
  const usage = {
    dailyLimit: 2,
    minIntervalMs: 0,
    cacheTtlMs: 60000,
    usedLast24h: 1,
    remainingLast24h: 1,
    cachedResponses: 1,
  };
  const liveQuota = {
    schedules: usage,
    prices: {
      ...usage,
      usedLast24h: 0,
      remainingLast24h: 2,
      cachedResponses: 0,
    },
  };
  for (const livePolicy of ["CACHE_ONLY", "CACHE_FIRST", "REFRESH"] as const) {
    let calls = 0;
    const signal = new AbortController().signal;
    const result = await executeAuthoritativeCarrierSearch(filters, {
      livePolicy,
      signal,
      fetchImpl: async (url, init) => {
        calls++;
        assert.equal(url, "/api/carriers/schedules/search");
        assert.equal(init?.signal, signal);
        const body = JSON.parse(String(init?.body));
        assert.equal(body.livePolicy, livePolicy);
        assert.equal("containerQuantity" in body.filters, false);
        return Response.json({
          schedules: [schedule],
          carrierDiagnostics: diagnostics,
          dataSourceMode: "LIVE_ONLY",
          liveQuota,
          provenanceId: "server-schedule-only",
          offers: [{ id: "must-never-be-used" }],
        });
      },
    });
    assert.equal(calls, 1);
    assert.deepEqual(result.schedules, [schedule]);
    assert.deepEqual(result.scheduleDiagnostics, diagnostics);
    assert.deepEqual(result.rateDiagnostics, []);
    assert.deepEqual(result.offers, []);
    assert.equal(result.provenanceId, "server-schedule-only");
    assert.deepEqual(result.liveQuota, liveQuota);
    assert.equal(result.dataSourceMode, "LIVE_ONLY");
    assert.equal(result.usedLocalDemoFallback, false);
  }
  const coordinator = new AuthoritativeSearchCoordinator();
  let release!: (response: Response) => void;
  const old = coordinator.runSearch(
    { ...filters, containerQuantity: 2 },
    {
      fetchImpl: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    },
  );
  const latest = await coordinator.runSearch(filters, {
    fetchImpl: async () =>
      Response.json({
        schedules: [schedule],
        carrierDiagnostics: diagnostics,
        provenanceId: "new-schedule-only",
      }),
  });
  release(Response.json({ schedules: [], offers: [{ id: "stale-price" }] }));
  assert.equal(await old, null);
  assert.equal(latest?.provenanceId, "new-schedule-only");
  assert.deepEqual(coordinator.getState().offers, []);
  const failed = await coordinator.runSearch(filters, {
    fetchImpl: async () =>
      Response.json({ error: "database unavailable" }, { status: 503 }),
  });
  assert.equal(failed?.backendError?.code, "BACKEND_HTTP_503");
  assert.match(failed!.backendError!.technicalDetail!, /schedules\/search/);
  assert.deepEqual(coordinator.getState().schedules, []);
  assert.deepEqual(coordinator.getState().offers, []);
});

test('LIVE Hapag prices use server-configured customerIdentifier, not browser input', async () => {
  const seen: Array<{ customerIdentifier?: string }> = [];
  const configuredAccount = 'fixture-contact-03@example.test';
  const adapter = new HapagLloydCarrierAdapter({
    pricesMode: 'LIVE',
    pricesClientId: 'TEST-ID',
    pricesClientSecret: 'TEST-SECRET',
    defaultCustomerIdentifier: configuredAccount,
    fetchImpl: async (_url, init) => {
      seen.push(JSON.parse(String(init?.body ?? '{}')));
      return new Response(JSON.stringify({ offers: [], overarchingErrorReason: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });
  const future = new Date();
  future.setUTCDate(future.getUTCDate() + 8);
  const request = {
    placeOfReceipt: 'VNHPH',
    placeOfDelivery: 'DEHAM',
    equipmentType: '40HC' as const,
    quantity: 1,
    cargoGrossWeight: 28000,
    cargoGrossWeightUnit: 'KG' as const,
    receiptTypeAtOrigin: 'CY' as const,
    deliveryTypeAtDestination: 'CY' as const,
    earliestDepartureDate: future.toISOString().slice(0, 10),
    productIdentifiers: ['QUICK_QUOTES' as const],
    customerIdentifier: 'fixture-contact-12@example.test',
  };
  await adapter.searchRates(request);
  assert.equal(seen.length, 1, 'a valid explicit search should invoke only the stubbed HTTP client');
  assert.equal(seen[0].customerIdentifier, configuredAccount);

  const missing = new HapagLloydCarrierAdapter({
    pricesMode: 'LIVE',
    pricesClientId: 'TEST-ID',
    pricesClientSecret: 'TEST-SECRET',
    defaultCustomerIdentifier: '',
    fetchImpl: async () => { throw new Error('Missing account must fail before HTTP'); },
  });
  const result = await missing.searchRates(request);
  assert.equal(result.error?.code, 'PRICES_MISSING_LIVE_CUSTOMER_IDENTIFIER');
});

test('LIVE Hapag POST /quotations uses server-configured customerIdentifier, not caller input', async () => {
  const configuredAccount = 'fixture-contact-03@example.test';
  const posted: Array<{ url: string; body: Record<string, unknown> }> = [];
  const adapter = new HapagLloydCarrierAdapter({
    pricesMode: 'LIVE',
    pricesClientId: 'TEST-ID',
    pricesClientSecret: 'TEST-SECRET',
    defaultCustomerIdentifier: configuredAccount,
    enableLiveQuotations: true,
    fetchImpl: async (url, init) => {
      posted.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });
  const offer = getNormalizedDemoRateOffers().find((o) => o.productType === 'QUICK_QUOTES')!;
  const offerId = '7f3c2a10-0000-4000-8000-000000000001';
  adapter.registerVerifiedOffer({
    ...offer,
    id: offerId,
    carrierOfferRequestReference: offerId,
    sourceMode: 'LIVE',
    offerValidTo: new Date(Date.now() + 86_400_000).toISOString(),
  });
  await confirmedQuotation(adapter, {
    carrierCode: 'HLCU',
    offerId,
    customerIdentifier: 'fixture-contact-12@example.test',
    userConfirmed: true,
  });
  const quotationCalls = posted.filter((p) => p.url.endsWith('/quotations'));
  assert.equal(quotationCalls.length, 1, 'one stubbed POST /quotations');
  assert.equal(quotationCalls[0].body.customerIdentifier, configuredAccount);
  assert.ok(!JSON.stringify(posted).includes('fixture-contact-12@example.test'));
});

// ── Prices commodity contract: `commodityTypeGroup` + `commodityTypeGroupNumber` go together or not at all ──
import { buildAndValidateHapagOfferRequest as buildOffer, resolveCommodityFields } from '../backend/carriers/hapagLloydPricesAdapter.ts';

const offerBase = {
  placeOfReceipt: 'VNHPH', placeOfDelivery: 'SAJED', equipmentType: '40HC', quantity: 1,
  cargoGrossWeight: 20000, cargoGrossWeightUnit: 'KG' as const,
  receiptTypeAtOrigin: 'CY' as const, deliveryTypeAtDestination: 'CY' as const,
  // Relative on purpose: the LIVE lead-time rule must not fire before the rule under test.
  earliestDepartureDate: new Date(Date.now() + 21 * 86_400_000).toISOString().slice(0, 10),
  productIdentifiers: ['QUICK_QUOTES', 'QUICK_QUOTES_SPOT'] as const,
};
const commodityOf = (extra: Record<string, unknown>) => {
  const built = buildOffer({ ...offerBase, productIdentifiers: [...offerBase.productIdentifiers], ...extra } as never);
  assert.equal(built.valid, true, JSON.stringify(built));
  return built.valid ? built.payload.commodity : undefined;
};

test('Prices commodity: group + number are sent together, normalized, and never one without the other', () => {
  assert.deepEqual(resolveCommodityFields('fak ', 0), { ok: true, fields: { commodityTypeGroup: 'FAK', commodityTypeGroupNumber: 0 } });
  assert.deepEqual(resolveCommodityFields('CHEM', 12), { ok: true, fields: { commodityTypeGroup: 'CHEM', commodityTypeGroupNumber: 12 } });
  const both = commodityOf({ commodityTypeGroup: 'chem', commodityTypeGroupNumber: 12 })!;
  assert.equal(both.commodityTypeGroup, 'CHEM');
  assert.equal(both.commodityTypeGroupNumber, 12);
});

test('Prices commodity: neither field is sent when no carrier-issued number exists (the failing 400 request shape)', () => {
  // Exactly what the Planner produced for the rejected pilot request: default FAK, no number.
  for (const extra of [{}, { commodityTypeGroup: 'FAK' }, { commodityTypeGroup: ' fak ' }, { commodityTypeGroup: '' }]) {
    const commodity = commodityOf(extra)!;
    assert.equal('commodityTypeGroup' in commodity, false, JSON.stringify(extra));
    assert.equal('commodityTypeGroupNumber' in commodity, false, JSON.stringify(extra));
    assert.equal(commodity.cargoGrossWeight, 20000);
  }
  const { rateRequest } = mapPlannerFiltersToCarrierRequests(
    { ...buildInitialPlannerSearchFilters('LIVE', new Date('2026-11-13T12:00:00Z')), polCode: 'VNHPH', podCode: 'SAJED',
      etdFrom: '2026-11-17', containerQuantity: 1, cargoGrossWeightKg: 20000 },
    { strictLivePrices: true },
  );
  const planner = buildOffer(rateRequest);
  assert.equal(planner.valid, true);
  if (planner.valid) assert.deepEqual(Object.keys(planner.payload.commodity).sort(), ['cargoGrossWeight', 'cargoGrossWeightUnit', 'isHazardous'].sort());
});

test('Prices commodity: a lone or non-integer field is refused locally before any carrier call', () => {
  for (const [extra, code] of [
    [{ commodityTypeGroup: 'CHEM' }, 'PRICES_COMMODITY_GROUP_NUMBER_REQUIRED'],
    [{ commodityTypeGroup: 'DRY' }, 'PRICES_COMMODITY_GROUP_NUMBER_REQUIRED'],
    [{ commodityTypeGroupNumber: 7 }, 'PRICES_COMMODITY_GROUP_REQUIRED'],
    [{ commodityTypeGroup: '  ', commodityTypeGroupNumber: 7 }, 'PRICES_COMMODITY_GROUP_REQUIRED'],
    [{ commodityTypeGroup: 'CHEM', commodityTypeGroupNumber: 1.5 }, 'PRICES_INVALID_COMMODITY_GROUP_NUMBER'],
    [{ commodityTypeGroup: 'CHEM', commodityTypeGroupNumber: -1 }, 'PRICES_INVALID_COMMODITY_GROUP_NUMBER'],
  ] as const) {
    const built = buildOffer({ ...offerBase, productIdentifiers: [...offerBase.productIdentifiers], ...extra } as never);
    assert.equal(built.valid, false, JSON.stringify(extra));
    if (!built.valid) {
      assert.equal(built.error.code, code, JSON.stringify(extra));
      assert.equal(built.error.category, 'VALIDATION_ERROR');
    }
  }
});

test('Prices commodity: a LIVE search with an invalid combination spends no quota and sends nothing', async () => {
  let sent = 0;
  const adapter = new HapagLloydCarrierAdapter({ fetchImpl: (async () => { sent += 1; return new Response('{}'); }) as typeof fetch });
  adapter.configureRuntime({
    schedulesMode: 'MOCK', pricesMode: 'LIVE', pricesClientId: 'id', pricesClientSecret: 'secret',
    defaultCustomerIdentifier: 'contact-18@example.test',
    liveQuota: { prices: { dailyLimit: 40, minIntervalMs: 60000, cacheTtlMs: 0 }, schedules: { dailyLimit: 40, minIntervalMs: 60000, cacheTtlMs: 0 } },
  } as never);
  const result = await adapter.searchRates({ ...offerBase, productIdentifiers: [...offerBase.productIdentifiers], commodityTypeGroup: 'CHEM' } as never);
  assert.equal(result.status, 'ERROR');
  assert.equal(result.error?.code, 'PRICES_COMMODITY_GROUP_NUMBER_REQUIRED');
  assert.equal(sent, 0);
  assert.equal(adapter.getLiveQuotaUsage().prices.usedLast24h, 0);
});

// ── Carrier-optional commercial fees arrive as explicit null (real pilot, VNHPH → SAJED) ──
test('Prices: explicit null cancellation/no-show/compensation fields normalize to absent, not to a value', () => {
  const request = buildOffer({ ...offerBase, productIdentifiers: [...offerBase.productIdentifiers] } as never);
  assert.equal(request.valid, true);
  if (!request.valid) return;
  const nulls = Object.fromEntries(
    ['cancellationFee', 'noShowFee', 'compensationFee'].flatMap((f) => [`${f}Amount`, `${f}Currency`, `${f}UoM`]).map((k) => [k, null]),
  );
  const { offers, errors } = normalizeHapagOfferResponse(
    {
      carrierPriceRequestReference: 'ref',
      request: request.payload,
      offers: [
        {
          _scheduleId: 'S1', carrierOfferRequestReference: 'o1', productIdentifier: 'QUICK_QUOTES',
          placeOfReceipt: 'VNHPH', placeOfDelivery: 'SAJED', portOfLoading: 'VNHPH', portOfDischarge: 'SAJED',
          receiptTypeAtOrigin: 'CY', deliveryTypeAtDestination: 'CY', offerValidTo: '2026-11-30T23:59:59Z',
          equipments: [
            {
              requestedEquipment: { requestedEquipmentSizeType: '45GP', requestedEquipmentUnits: 1, isNonOperatingReefer: false, shippersOwnedContainer: false },
              commodity: { commodityTypeGroup: 'FAK', commodityTypeGroupNumber: 0 },
              ...nulls,
              rates: [{ chargeTypeCode: 'SEA', chargeTypeShortDescription: 'Ocean Freight', currency: 'USD', unitOfMeasure: 'CONTAINER', amount: 4610, included: false, chargeable: true, locationProposal: 'MAIN_CARRIAGE', seaFreightIndicator: true, rateBaseType: 'CONTAINER', pcIndicator: null, motDirectionIndicator: null }],
            },
          ],
        },
      ],
    } as never,
    'LIVE',
  );
  assert.equal(errors.length, 0, JSON.stringify(errors));
  const breakdown = offers[0].equipmentRates['40HC']!;
  assert.equal(breakdown.oceanFreight, 4610);
  for (const key of Object.keys(nulls)) assert.equal((breakdown as unknown as Record<string, unknown>)[key], undefined, key);
  assert.ok(!JSON.stringify(offers[0]).includes('"cancellationFeeAmount":null'));
});

test('formatOceanCurrency never throws for absent amounts and keeps existing formats', () => {
  for (const missing of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) assert.equal(formatOceanCurrency(missing as never, 'USD'), '—');
  assert.equal(formatOceanCurrency(4610, 'USD'), '$4,610 USD');
  assert.equal(formatOceanCurrency(0, 'USD'), '$0 USD');
  assert.equal(formatOceanCurrency(1500, 'eur'), '€1,500 EUR');
  assert.equal(formatOceanCurrency(680000, 'VND'), '680,000 VND');
  assert.equal(formatOceanCurrency(730, 'SAR'), '730 SAR');
});

test('Planner transshipment filter defaults to "Tất cả" (99) in every mode; an explicit "đi thẳng" still means 0', () => {
  assert.equal(buildInitialPlannerSearchFilters('LIVE').maxTransshipments, 99);
  assert.equal(buildInitialPlannerSearchFilters('MOCK').maxTransshipments, 99);
  const filtersFor = (text: string) => {
    const intent = interpretUserConversation(text, false, buildInitialPlannerSearchFilters('LIVE'));
    return intent.type === 'COMPLETE_SEARCH' ? intent.filters.maxTransshipments : undefined;
  };
  assert.equal(filtersFor('Tìm chuyến từ Hải Phòng đi Hamburg cuối tháng 11'), 99);
  assert.equal(filtersFor('Tìm chuyến đi thẳng từ Hải Phòng đi Hamburg cuối tháng 11'), 0);
});
