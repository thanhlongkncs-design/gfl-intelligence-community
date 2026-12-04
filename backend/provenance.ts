/**
 * Server-side provenance for AI grounding — isolated per search.
 *
 * Every carrier search this backend answers is stored as its own record with a
 * random, unguessable `provenanceId` (returned to the browser with the results),
 * the search context (route, customer, cargo) and the fingerprint of the
 * effective carrier configuration (mode, base URL, credentials). The Copilot
 * may only verify facts against the ONE record the browser references, so:
 *   - offers from independent searches / customers are never mixed;
 *   - after a credential, base URL or mode change the record no longer
 *     verifies anything (configuration fingerprint mismatch);
 *   - records expire (TTL) and the store is bounded (oldest dropped first).
 * In memory, single process — see README residual risks.
 */
import { randomUUID } from 'node:crypto';
import type {
  DemoFreightRateOffer,
  PlannerSearchFilters,
  ScheduleOption,
} from "../shared/types.ts";
import type { PricingConditions, ProvenanceResolver } from '../shared/aiGrounding.ts';
import { buildShipmentOptions } from '../shared/shipmentOptions.ts';

const TTL_MS = 6 * 60 * 60 * 1000;
const MAX_SEARCHES = 500;

export interface ProvenanceContext {
  /** Fingerprint of the effective carrier configuration at search time. */
  configFingerprint: string;
  filters?: PlannerSearchFilters;
  pol: string;
  pod: string;
  customerIdentifier?: string;
  equipmentType?: string;
  containerQuantity?: number;
  /** Price-determining conditions of the rate request sent (absent → no price is verified). */
  pricing?: PricingConditions;
}

interface SearchRecord {
  schedules: Map<string, ScheduleOption>;
  offers: DemoFreightRateOffer[];
  context: ProvenanceContext;
  recordedAt: number;
}

export class ProvenanceRegistry {
  private searches = new Map<string, SearchRecord>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Stores one search result set; returns its provenance id. */
  recordSearch(
    schedules: ScheduleOption[] = [],
    offers: DemoFreightRateOffer[] = [],
    context: ProvenanceContext
  ): string {
    const id = randomUUID();
    // The Copilot verifies against the same unified option list the Planner shows.
    const unified = buildShipmentOptions(
      schedules.filter((s) => s?.id),
      offers.filter((o) => o?.id),
    );
    this.searches.set(id, {
      schedules: new Map(unified.options.map((s) => [s.id, s])),
      offers: unified.offers,
      context: { ...context },
      recordedAt: this.now(),
    });
    while (this.searches.size > MAX_SEARCHES) this.searches.delete(this.searches.keys().next().value as string);
    return id;
  }

  /**
   * Resolver scoped to one search. Returns a Vietnamese reason instead when the
   * record is unknown, expired, or was produced under another carrier configuration.
   */
  resolve(
    provenanceId: string | undefined,
    currentConfigFingerprint: string
  ): { resolver?: ProvenanceResolver; reasonVi?: string } {
    const rec = provenanceId ? this.searches.get(provenanceId) : undefined;
    if (!rec || this.now() - rec.recordedAt >= TTL_MS) {
      if (rec) this.searches.delete(provenanceId!);
      return { reasonVi: 'Không có bản ghi tìm kiếm hợp lệ trên máy chủ cho dữ liệu đang hiển thị — dữ liệu được coi là chưa xác minh.' };
    }
    if (rec.context.configFingerprint !== currentConfigFingerprint) {
      return {
        reasonVi:
          'Cấu hình API hãng tàu (chế độ, địa chỉ hoặc khóa) đã thay đổi sau lần tìm kiếm này — kết quả cũ không còn được xác minh. Hãy tra cứu lại.',
      };
    }
    const offers = rec.offers;
    return {
      resolver: {
        getSchedule: (id) => rec.schedules.get(id),
        getSchedules: () => [...rec.schedules.values()],
        getOffers: () => offers,
        context: {
          filters: rec.context.filters,
          pol: rec.context.pol,
          pod: rec.context.pod,
          customerIdentifier: rec.context.customerIdentifier,
          equipmentType: rec.context.equipmentType,
          containerQuantity: rec.context.containerQuantity,
          pricing: rec.context.pricing ? { ...rec.context.pricing } : undefined,
        },
      },
    };
  }
}
