/** PostgreSQL is the source of carrier business evidence in every application mode. */
import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { probe } from './db.ts';
import type {
  ScheduleOption,
  DemoFreightRateOffer,
  NormalizedVesselSchedule,
  NormalizedQuotationResult,
} from '../shared/types.ts';
export type CatalogKind =
  | 'schedule_snapshots'
  | 'vessel_publications'
  | 'rate_offers'
  | 'carrier_quotations';
const tables = new Set<CatalogKind>([
  'schedule_snapshots',
  'vessel_publications',
  'rate_offers',
  'carrier_quotations',
]);
export const contentHash = (value: unknown): string => {
  const stable = (v: any): any =>
    Array.isArray(v)
      ? v.map(stable)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, stable(v[k])]),
          )
        : v;
  return createHash('sha256')
    .update(JSON.stringify(stable(value)))
    .digest('hex');
};
export interface CarrierCatalogSource {
  schedules(): Promise<ScheduleOption[]>;
  offers(): Promise<DemoFreightRateOffer[]>;
  vessels(): Promise<NormalizedVesselSchedule[]>;
  quotation(offerId: string): Promise<any | undefined>;
}
export async function insertCarrierEvidence(
  db: Pool | PoolClient,
  kind: CatalogKind,
  input: {
    key: string;
    originalId: string;
    provider: string;
    mode: 'MOCK' | 'LIVE';
    dataKind: 'TEST' | 'LIVE';
    payload: any;
    raw?: any;
    context?: any;
    variant?: string;
    publishedAt?: string;
  },
) {
  if (!tables.has(kind)) throw new Error('Unknown carrier evidence kind');
  const checksum = contentHash({
    payload: input.payload,
    raw: input.raw ?? null,
    publishedAt: input.publishedAt ?? null,
    context: input.context ?? {},
  });
  const result = await db.query(
    `INSERT INTO gfl_${kind}(id,data_kind,source_mode,provider,original_id,origin_key,variant,payload,raw_payload,context,payload_hash,published_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(origin_key) DO NOTHING RETURNING *`,
    [
      randomUUID(),
      input.dataKind,
      input.mode,
      input.provider,
      input.originalId,
      input.key,
      input.variant || 'current',
      JSON.stringify(input.payload),
      input.raw === undefined ? null : JSON.stringify(input.raw),
      JSON.stringify(input.context ?? {}),
      checksum,
      input.publishedAt ?? null,
    ],
  );
  const row =
    result.rows[0] ||
    (
      await db.query(`SELECT * FROM gfl_${kind} WHERE origin_key=$1`, [
        input.key,
      ])
    ).rows[0];
  if (
    row.payload_hash !== checksum ||
    row.data_kind !== input.dataKind ||
    row.source_mode !== input.mode ||
    row.original_id !== input.originalId ||
    row.provider !== input.provider ||
    row.variant !== (input.variant || 'current')
  )
    throw new Error('Carrier evidence source key changed');
  return row;
}
export class PostgresCarrierCatalog implements CarrierCatalogSource {
  constructor(
    readonly pool: Pool,
    readonly kind: 'TEST' | 'LIVE',
  ) {}
  private async records<T>(table: CatalogKind, mode = 'MOCK'): Promise<T[]> {
    return (
      await probe(
        this.pool,
        `SELECT DISTINCT ON (provider, original_id) payload FROM gfl_${table} WHERE data_kind=$1 AND source_mode=$2 AND variant='current' ORDER BY provider,original_id,imported_at DESC,id`,
        [this.kind, mode],
      )
    ).rows.map((r) => r.payload);
  }
  schedules() {
    return this.records<ScheduleOption>('schedule_snapshots');
  }
  offers() {
    return this.records<DemoFreightRateOffer>('rate_offers');
  }
  vessels() {
    return this.records<NormalizedVesselSchedule>('vessel_publications');
  }
  async quotation(offerId: string) {
    const rows = await probe(
      this.pool,
      "SELECT payload FROM gfl_carrier_quotations WHERE data_kind=$1 AND source_mode='MOCK' AND variant='current' AND context->>'sourceOfferId'=$2",
      [this.kind, offerId],
    );
    return rows.rows[0]?.payload;
  }
  /**
   * Latest stored offer for the same route, product, equipment and source mode,
   * excluding the offers of the current response (plan: "so với lần tra trước").
   */
  async previousOffer(input: {
    mode: 'MOCK' | 'LIVE';
    carrierCode: string;
    pol: string;
    pod: string;
    productType: string;
    equipmentType: string;
    excludeIds: string[];
  }): Promise<{ offer: DemoFreightRateOffer; seenAt: string } | undefined> {
    const row = (
      await this.pool.query(
        `SELECT payload, imported_at FROM gfl_rate_offers
         WHERE data_kind=$1 AND source_mode=$2 AND variant='current'
           AND payload->>'carrierCode'=$3 AND payload->>'polCode'=$4 AND payload->>'podCode'=$5
           AND payload->>'productType'=$6 AND (payload->'equipmentRates') ? $7
           AND NOT (payload->>'id' = ANY($8::text[]))
         ORDER BY imported_at DESC, id DESC LIMIT 1`,
        [
          this.kind,
          input.mode,
          input.carrierCode,
          input.pol,
          input.pod,
          input.productType,
          input.equipmentType,
          input.excludeIds,
        ],
      )
    ).rows[0];
    return row
      ? { offer: row.payload, seenAt: new Date(row.imported_at).toISOString() }
      : undefined;
  }
  /** Called only after existing adapters authorize/normalize a response; never performs network I/O. */
  async ingest(db: PoolClient, table: CatalogKind, items: any[], context: any) {
    const rows = [];
    for (const item of items) {
      const mode = item.sourceMode;
      if (mode !== 'MOCK' && mode !== 'LIVE')
        throw new Error('Carrier source mode is required');
      // A demo record moved onto today's timeline is a view of seeded evidence,
      // not a new carrier publication (backend/carriers/demoPlannerData.ts).
      if (mode === 'MOCK' && typeof item.demoShiftDays === 'number') {
        rows.push({ payload: item });
        continue;
      }
      if (mode === 'MOCK') {
        const existing = (
          await db.query(
            `SELECT payload FROM gfl_${table} WHERE data_kind=$1 AND source_mode='MOCK' AND payload=$2::jsonb LIMIT 1`,
            [this.kind, JSON.stringify(item)],
          )
        ).rows[0];
        if (existing) {
          rows.push(existing);
          continue;
        }
      }
      const originalId = String(
        item.id ||
          item.quotationNumber ||
          `${item.carrierServiceCode}:${item.vesselIMONumber}`,
      );
      const key = `ingest:${this.kind}:${table}:${mode}:${contentHash({ item, context })}`;
      rows.push(
        await insertCarrierEvidence(db, table, {
          key,
          originalId,
          provider: item.sourceProvider || item.carrierCode || 'HLCU',
          mode,
          dataKind: this.kind,
          payload: item,
          context,
        }),
      );
    }
    return rows.map((r) => r.payload);
  }
}

/** A successful external acknowledgement is not an application success until durable recording succeeds. */
export async function persistQuotationAcknowledgement(
  result: import('../shared/carrierCore.ts').CarrierExecutionResult<NormalizedQuotationResult>,
  persist: () => Promise<unknown>,
): Promise<
  import('../shared/carrierCore.ts').CarrierExecutionResult<NormalizedQuotationResult>
> {
  if (result.status !== 'SUCCESS' || !result.items.length) return result;
  try {
    await persist();
    return result;
  } catch (error) {
    if (result.sourceMode !== 'LIVE') throw error;
    return {
      ...result,
      status: 'ERROR',
      items: [],
      error: {
        carrierCode: result.carrierCode,
        carrierName: result.carrierName,
        category: 'API_ERROR',
        code: 'QUOTATION_OUTCOME_UNKNOWN',
        outcomeUnknown: true,
        messageVi:
          'Hãng đã phản hồi nhưng chưa lưu được kết quả vào PostgreSQL. Đối soát với hãng trước khi thử lại; không tự động gửi lại.',
        technicalDetail:
          'External acknowledgement could not be durably recorded. Reconcile with the carrier before a human retry.',
      },
    };
  }
}
