export * from '../../shared/carrierCore.ts';
import { buildInitialPlannerSearchFilters as initial } from '../../shared/carrierCore.ts';
import { manifest } from './oceanDomain.ts';
import { demoShiftDaysFor, shiftDateText } from '../../backend/carriers/demoPlannerData.ts';
export const DEMO_PLANNER_PRESET = manifest.plannerPreset;
export function buildInitialPlannerSearchFilters(
  mode: 'MOCK' | 'LIVE' = 'MOCK',
  now = new Date(),
) {
  const filters = initial(mode, now);
  // The seeded demo window moves with the MOCK demo timeline (demoPlannerData.ts).
  const shift = demoShiftDaysFor(now.getTime());
  const preset = Object.fromEntries(
    Object.entries(DEMO_PLANNER_PRESET).map(([k, v]) => [k, typeof v === 'string' ? shiftDateText(v, shift) : v]),
  );
  return mode === 'LIVE'
    ? filters
    : {
        ...filters,
        ...preset,
        polCode: 'VNHPH',
        podCode: 'DEHAM',
        isUsingDemoSnapshotDefaults: true,
        unconfirmedCargoFields: ['cargoGrossWeightKg', 'containerQuantity'] as (
          'cargoGrossWeightKg' | 'containerQuantity'
        )[],
        cargoFieldSources: {
          cargoGrossWeightKg: 'DEMO_PRESET',
          containerQuantity: 'DEMO_PRESET',
        } as const,
      };
}

/** Synthetic decision fixture: each optimization priority has its own winner. */
export function commercialDecisionFixture(
  now = Date.parse('2026-11-12T00:00:00Z'),
) {
  const base = manifest.scheduleSets.normalized[0];
  const specs = [
    ['COST', 'ECONOMY EXPRESS', 23, 20, 2, 1000, 8],
    ['ETA', 'EARLY EXPRESS', 13, 10, 2, 3000, 8],
    ['TRANSIT', 'SWIFT EXPRESS', 38, 5, 3, 1800, 8],
    ['TRANSFERS', 'DIRECT EXPRESS', 40, 15, 0, 2200, 8],
    ['BALANCE', 'BALANCE EXPRESS', 16, 18, 1, 1400, 8],
    ['DEPARTURE', 'FIRST EXPRESS', 43, 25, 2, 2800, 7],
  ] as const;
  const date = (days: number) =>
    new Date(now + days * 86400000).toISOString().slice(0, 10);
  const schedules = specs.map(
    ([id, vessel, eta, transit, transfers, , etd]) => ({
      ...base,
      id: `DECISION-${id}`,
      sourceMode: 'MOCK' as const,
      motherVessel: vessel,
      vesselName: vessel,
      motherVoyage: '001W',
      voyageNumber: '001W',
      etd: `${date(etd)} 00:00`,
      eta: `${date(eta)} 00:00`,
      etdTimezone: 'UTC',
      etaTimezone: 'UTC',
      transitDays: transit,
      transshipmentCount: transfers,
      transshipmentPort: undefined,
      transshipmentLocode: undefined,
      feederVessel: undefined,
      feederVoyage: undefined,
      legs: [],
      cutOffs: [],
    }),
  );
  const offers = schedules.map((s, i) => ({
    ...manifest.normalizedOffers[0],
    id: `PRICE-${s.id}`,
    scheduleId: s.id,
    sourceMode: 'MOCK' as const,
    legs: [],
    validFrom: date(0),
    validTo: date(100),
    offerValidTo: new Date(now + 86400000).toISOString(),
    equipmentRates: {
      '40HC': {
        equipmentType: '40HC' as const,
        currency: 'USD',
        oceanFreight: specs[i][5],
        comparableUnitRate: specs[i][5],
        charges: [
          {
            code: 'SEA',
            name: 'Synthetic ocean freight',
            category: 'OCEAN_FREIGHT' as const,
            amount: specs[i][5],
            currency: 'USD',
            basis: 'PER_CONTAINER' as const,
            includedInComparableTotal: true,
          },
        ],
      },
    },
  }));
  const filters = {
    ...buildInitialPlannerSearchFilters('MOCK', new Date(now)),
    polCode: base.pol.unlocode,
    podCode: base.pod.unlocode,
    equipmentType: '40HC' as const,
    containerQuantity: 2,
    maxTransshipments: 99,
    etdFrom: date(0),
    etdTo: '',
    latestEta: '',
    unconfirmedCargoFields: [],
  };
  return { schedules, offers, filters };
}
