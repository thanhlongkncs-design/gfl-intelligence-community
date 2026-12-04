/** Explicit in-memory carrier source for isolated contract/domain tests only. */
export * from '../../backend/carriers/carrierServices.ts';
import { HapagLloydCarrierAdapter as Adapter } from '../../backend/carriers/hapagLloydCarrierAdapter.ts';
import {
  createDefaultCarrierRegistry as registry,
  ScheduleService,
  RateService,
  MockCarrierAdapter as MockAdapter,
} from '../../backend/carriers/carrierServices.ts';
import type {
  ScheduleOption,
  DemoFreightRateOffer,
  NormalizedVesselSchedule,
} from '../../shared/types.ts';
import { manifest } from './oceanDomain.ts';
import { buildMockHapagQuotationResponseFixture } from './prices.ts';
export const getNormalizedDemoSchedules = (): ScheduleOption[] =>
  structuredClone(manifest.scheduleSets.normalized);
export const getNormalizedDemoRateOffers = (): DemoFreightRateOffer[] =>
  structuredClone(manifest.normalizedOffers);
export const fixtureCatalog = {
  schedules: async () => getNormalizedDemoSchedules(),
  offers: async () => getNormalizedDemoRateOffers(),
  vessels: async (): Promise<NormalizedVesselSchedule[]> =>
    structuredClone(manifest.vessels),
  quotation: async (id: string) =>
    buildMockHapagQuotationResponseFixture({ offerId: id } as any),
};
export class HapagLloydCarrierAdapter extends Adapter {
  constructor(config: ConstructorParameters<typeof Adapter>[0] = 'MOCK') {
    super(config);
    this.catalog = fixtureCatalog;
  }
}
export function createDefaultCarrierRegistry() {
  return registry(fixtureCatalog);
}
export class MockCarrierAdapter extends MockAdapter {
  constructor(config: ConstructorParameters<typeof MockAdapter>[0]) {
    super(config);
    this.catalog = fixtureCatalog;
  }
}
export const defaultCarrierRegistry = createDefaultCarrierRegistry();
export const defaultScheduleService = new ScheduleService(
  defaultCarrierRegistry,
);
export const defaultRateService = new RateService(defaultCarrierRegistry);
