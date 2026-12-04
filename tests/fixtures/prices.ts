import type { ContainerEquipmentType } from '../../shared/types.ts';
import { UI_TO_ISO_EQUIPMENT_MAP } from '../../shared/carrierCore.ts';
import type {
  HlQuotationFromOfferRequest,
  HlQuotationFromOfferResponse,
  HlOfferRequest,
  HlOfferResponse,
  HlOffer,
  HlOfferEquipment,
  HlRate,
} from '../../backend/carriers/hapagLloydPricesAdapter.ts';
import {
  DEMO_SCHEDULE_SNAPSHOTS,
  DEMO_FREIGHT_RATE_OFFERS,
  PORT_MAP,
} from './oceanDomain.ts';
import * as source from '../../backend/carriers/hapagLloydPricesAdapter.ts';
export function buildMockHapagQuotationResponseFixture(
  req: HlQuotationFromOfferRequest,
): HlQuotationFromOfferResponse {
  const suffix =
    req.offerId
      .replace(/[^A-Za-z0-9]/g, '')
      .slice(-6)
      .toUpperCase() || '801920';
  return {
    quotationNumber: `Q-${suffix}`,
    validFrom: '2026-10-15T00:00:00.000Z',
    validTo: '2026-11-15T23:59:59.000Z',
    expiryDate: '2026-11-15T23:59:59.000Z',
  };
}

export function buildMockHapagOfferResponseFixture(
  requestPayload: HlOfferRequest,
): HlOfferResponse {
  const hlDemoOffers = DEMO_FREIGHT_RATE_OFFERS.filter(
    (o) =>
      o.carrierCode === 'HLCU' &&
      o.polCode === requestPayload.placeOfReceipt.locode &&
      o.podCode === requestPayload.placeOfDelivery.locode,
  );

  const offers: HlOffer[] = hlDemoOffers.map((demoOffer, idx) => {
    const equipments: HlOfferEquipment[] = Object.entries(
      demoOffer.equipmentRates,
    ).map(([uiEqKey, breakdown]) => {
      const uiEq = uiEqKey as ContainerEquipmentType;
      const isoSize = UI_TO_ISO_EQUIPMENT_MAP[uiEq] || '45GP';

      const rates: HlRate[] = (breakdown?.charges || []).map((c) => {
        const isSea =
          c.category === 'OCEAN_FREIGHT' ||
          c.code === 'OCF' ||
          c.code === 'SEA';
        const isDoc = c.basis === 'PER_BL';
        const isCargoItem = c.basis === 'PER_CARGO_ITEM';
        const alreadyInLumpSum = Boolean(c.alreadyIncludedInLumpSum);

        return {
          chargeTypeCode: isSea ? 'SEA' : c.code,
          chargeTypeShortDescription: c.name,
          currency: c.currency,
          unitOfMeasure: isDoc ? 'BL' : 'CONTAINER',
          amount: c.amount,
          // DEMO: spot ocean freight follows the market and may change with GRIs
          // (spec: subjectToGri can only be filled for chargeTypeCode SEA).
          subjectToGri: isSea && demoOffer.productType === 'QUICK_QUOTES_SPOT',
          // In YAML: `included` means "included into lump sum", NOT "included in comparable quote total"
          included: alreadyInLumpSum,
          chargeable: isSea ? true : Boolean(c.includedInComparableTotal),
          modeOfTransport: 'VESSEL',
          carrierServiceName: 'FE3',
          exclusiveRate: false,
          motDirectionIndicator:
            c.category === 'SURCHARGE_EXCLUDED' ? 'POST' : 'LOCAL',
          locationProposal:
            c.category === 'SURCHARGE_EXCLUDED'
              ? 'BASE_PORT_TO'
              : 'MAIN_CARRIAGE',
          seaFreightIndicator: isSea,
          rateBaseType: isDoc
            ? 'DOCUMENT'
            : isCargoItem
              ? 'CARGO_ITEM'
              : 'CONTAINER',
          pcIndicator: 'PREPAID',
        };
      });

      const isSpot = demoOffer.productType === 'QUICK_QUOTES_SPOT';

      return {
        requestedEquipment: {
          requestedEquipmentSizeType: isoSize,
          requestedEquipmentUnits:
            requestPayload.requestedEquipment.requestedEquipmentUnits,
          isNonOperatingReefer: false,
          shippersOwnedContainer: false,
        },
        commodity: {
          commodityTypeGroup: 'FAK',
          commodityTypeGroupNumber: 0,
          name: 'FREIGHT ALL KINDS',
          description: 'General Cargo Consolidated (FAK)',
          cargoGrossWeight: requestPayload.commodity.cargoGrossWeight,
          cargoGrossWeightUnit: requestPayload.commodity.cargoGrossWeightUnit,
        },
        ...(isSpot
          ? {
              cancellationFeeAmount: 150,
              cancellationFeeCurrency: demoOffer.currency,
              cancellationFeeUoM: 'CONTAINER',
              noShowFeeAmount: 300,
              noShowFeeCurrency: demoOffer.currency,
              noShowFeeUoM: 'CONTAINER',
            }
          : {}),
        rates,
        valueAddedServices: [
          {
            vasId: `24595eb0-5cfc-4381-9c3a-cedc19750${idx + 1}01`,
            productConfiguratorVasId: `cfg-sg100-${isoSize}`,
            vasGroup: 'ShipGreen',
            vasCode: 'BI99',
            name: 'Ship Green 100%',
            description:
              'Ship Green 100% (Giảm phát thải CO2 bằng nhiên liệu sinh học biofuel)',
            included: false,
            vasRates: [
              {
                chargeTypeCode: 'SGR',
                chargeTypeShortDescription: 'Ship Green Biofuel Surcharge',
                currency: demoOffer.currency,
                unitOfMeasure: 'CONTAINER',
                amount: uiEq === '20GP' ? 65 : 130,
                subjectToGri: false,
                included: false,
                chargeable: true,
                locationProposal: 'MAIN_CARRIAGE',
                modeOfTransport: 'VESSEL',
                motDirectionIndicator: 'LOCAL',
                exclusiveRate: false,
                seaFreightIndicator: false,
                rateBaseType: 'CONTAINER',
              },
            ],
          },
          {
            vasId: `24595eb0-5cfc-4381-9c3a-cedc19750${idx + 1}02`,
            productConfiguratorVasId: `cfg-adft-${isoSize}`,
            vasGroup: 'DestinationFreetime',
            vasCode: 'ADFT',
            name: 'Additional Freetime 7 Days',
            description:
              'Thêm 7 ngày miễn phí lưu container (Freetime) tại cảng đích',
            included: false,
            freetimeDays: 7,
            vasRates: [
              {
                chargeTypeCode: 'FTD',
                chargeTypeShortDescription: 'Destination Freetime Package',
                currency: demoOffer.currency,
                unitOfMeasure: 'CONTAINER',
                amount: 95,
                subjectToGri: false,
                included: false,
                chargeable: true,
                locationProposal: 'BASE_PORT_TO',
                modeOfTransport: 'VESSEL',
                motDirectionIndicator: 'POST',
                exclusiveRate: false,
                seaFreightIndicator: false,
                rateBaseType: 'CONTAINER',
              },
            ],
          },
        ],
      };
    });

    return {
      _scheduleId: demoOffer.scheduleId,
      _offerId: demoOffer.id,
      _incomparabilityReason: demoOffer.incomparabilityReason,
      carrierOfferRequestReference: `550e8400-e29b-41d4-a716-44665544000${idx + 1}`,
      productIdentifier: demoOffer.productType,
      // Per YAML `Offer` schema: location fields are 5-char `Locode` strings
      placeOfReceipt: demoOffer.polCode,
      placeOfReceiptDate: `${demoOffer.validFrom}T00:00:00.000Z`,
      placeOfDelivery: demoOffer.podCode,
      placeOfDeliveryDateTime: `${demoOffer.validTo}T15:00:00.000Z`,
      portOfLoading: demoOffer.polCode,
      portOfLoadingDateTime: `${demoOffer.validFrom}T14:30:00.000Z`,
      portOfDischarge: demoOffer.podCode,
      portOfDischargeDateTime: `${demoOffer.validTo}T15:00:00.000Z`,
      receiptTypeAtOrigin: requestPayload.receiptTypeAtOrigin,
      deliveryTypeAtDestination: requestPayload.deliveryTypeAtDestination,
      transitTime: 32,
      offerValidTo: `${demoOffer.validTo}T23:59:59.000Z`,
      potentialQuotationValidFrom: demoOffer.validFrom,
      potentialQuotationValidTo: demoOffer.validTo,
      potentialQuotationExpiryDate: demoOffer.validTo,
      termsAndConditions: demoOffer.conditionsAndExclusions,
      legs: [
        {
          modeOfTransport: 'VESSEL',
          departureLocation: {
            unLocationCode: demoOffer.polCode,
            UNLocationCode: demoOffer.polCode,
          },
          departureDateTime: `${demoOffer.validFrom}T14:30:00.000Z`,
          arrivalLocation: {
            unLocationCode: demoOffer.podCode,
            UNLocationCode: demoOffer.podCode,
          },
          arrivalDateTime: `${demoOffer.validTo}T15:00:00.000Z`,
          carrierServiceName: 'FE3',
          vesselName: 'EXAMPLE VOYAGER AI',
          scheduleVoyageNumber: '414X',
        },
      ],
      equipments,
    };
  });

  return {
    carrierPriceRequestReference: '00000000-0ce0-4000-8000-000000000028',
    request: requestPayload,
    offers,
  };
}
