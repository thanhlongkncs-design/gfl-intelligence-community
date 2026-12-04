import { simulationFetch } from "../simulationTransport.ts";
/** Manual, read-only DCSA T&T. Independent credentials, mode and quota bucket. */
import { createHash } from 'node:crypto';
import {
  normalizeTrackingEvents,
  type TrackingReference,
  type TrackingMode,
  type TrackingRefreshOutcome,
} from '../../shared/tracking.ts';
import {
  LiveRequestGuard,
  describeLiveGuardRejectionVi,
  type LiveUsageStore,
} from './liveRequestGuard.ts';
import { ApiError } from '../operations.ts';

export const HL_TRACKING_LIVE_URL =
  'https://api.hlag.com/hlag/external/v2/events';
export const HL_TRACKING_MOCK_URL =
  'https://mock.api-portal.hlag.com/v2/events';
export function validateTrackingReference(input: unknown): TrackingReference {
  const r = input as TrackingReference;
  const max = { BOOKING: 35, BL: 20, EQUIPMENT: 15 };
  // The YAML specifies lengths, not numeric-only bookings or compulsory ISO containers.
  if (
    !r ||
    r.carrierCode !== 'HLCU' ||
    !Object.hasOwn(max, r.kind) ||
    typeof r.value !== 'string' ||
    !r.value.trim() ||
    r.value.length > max[r.kind] ||
    /[\x00-\x1f\x7f]/.test(r.value)
  )
    throw new ApiError(
      422,
      'Mã theo dõi hãng không hợp lệ (booking ≤35, B/L ≤20, container ≤15 ký tự).',
    );
  return { carrierCode: 'HLCU', kind: r.kind, value: r.value.trim() };
}
export interface TrackingRuntime {
  mode: TrackingMode;
  clientId?: string;
  clientSecret?: string;
  baseUrl?: string;
  dailyLimit?: number;
  minIntervalMs?: number;
  store?: LiveUsageStore;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Explicit injected MOCK evidence. Default MOCK is empty, never fabricated. */
  mockEvents?: unknown[];
}
const messages: Record<number, string> = {
  400: 'Yêu cầu theo dõi không hợp lệ.',
  401: 'Chưa xác thực được API theo dõi.',
  403: 'Tài khoản chưa được cấp quyền API theo dõi.',
  429: 'Hãng đang giới hạn lượt theo dõi; chưa rõ thời điểm mở lại.',
  500: 'Dữ liệu lô hàng không rõ ràng tại hãng; cần kiểm tra mã theo dõi.',
};
export class TrackingRefreshFailure extends ApiError {
  constructor(
    status: number,
    message: string,
    readonly observation: {
      httpStatus: number | null;
      outcome: TrackingRefreshOutcome;
      receivedAt: string;
      cost: number;
    },
  ) {
    super(status, message);
  }
}

export class HapagLloydTrackingAdapter {
  readonly guard: LiveRequestGuard;
  readonly fingerprint: string;
  private readonly now: () => number;
  constructor(private readonly config: TrackingRuntime) {
    this.now = config.now || Date.now;
    this.guard = new LiveRequestGuard('TRACKING', this.now);
    this.guard.configure({
      dailyLimit: config.dailyLimit ?? 40,
      minIntervalMs: config.minIntervalMs ?? 60000,
      cacheTtlMs: 0,
    });
    this.guard.useStore(config.store);
    this.fingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          config.mode,
          config.baseUrl || HL_TRACKING_LIVE_URL,
          config.clientId,
          config.clientSecret,
        ]),
      )
      .digest('hex');
  }
  get mode() {
    return this.config.mode;
  }
  get credentialsConfigured() {
    return Boolean(this.config.clientId && this.config.clientSecret);
  }
  getUsage() {
    return this.guard.getUsage();
  }
  async refresh(reference: TrackingReference, since?: string) {
    reference = validateTrackingReference(reference);
    if (since && !Number.isFinite(Date.parse(since)))
      throw new ApiError(422, 'Mốc tra cứu không hợp lệ.');
    let httpStatus: number | null = null,
      cost = 0;
    try {
      const query = new URLSearchParams({
        [{
          BOOKING: 'carrierBookingReference',
          BL: 'transportDocumentReference',
          EQUIPMENT: 'equipmentReference',
        }[reference.kind]]: reference.value,
      });
      query.set('limit', '1000');
      if (since) query.set('eventCreatedDateTime:gte', since);
      const execute = async () => {
        cost = 1;
        const response = await (this.config.fetchImpl || simulationFetch)(
          `${this.config.baseUrl || HL_TRACKING_LIVE_URL}?${query}`,
          {
            method: 'GET',
            headers: {
              'X-IBM-Client-Id': this.config.clientId!,
              'X-IBM-Client-Secret': this.config.clientSecret!,
              Accept: 'application/json',
            },
            signal: AbortSignal.timeout(this.config.timeoutMs ?? 20000),
            redirect: 'error',
          },
        );
        httpStatus = response.status;
        if (![200, 204, 404].includes(response.status))
          throw new ApiError(
            response.status === 429 ? 429 : 502,
            messages[response.status] ||
              'Không lấy được dữ liệu theo dõi từ hãng.',
          );
        // Never interpret undocumented header windows as reset times. No retry/cache.
        const raw = response.status === 200 ? await response.json() : [];
        // A truncated/paginated response must never be interpreted as full membership.
        if (
          (Array.isArray(raw) && raw.length >= 1000) ||
          response.headers.get('next-page-cursor') ||
          /\brel\s*=\s*(?:"[^"]*\bnext\b[^"]*"|next\b)/i.test(
            response.headers.get('link') || '',
          )
        )
          throw new ApiError(
            502,
            'Hãng trả dữ liệu nhiều trang; chưa thể xác nhận đầy đủ sự kiện.',
          );
        return { raw, status: response.status };
      };
      let data: { raw: unknown; status: number };
      if (this.mode === 'MOCK')
        data = { raw: this.config.mockEvents || [], status: 200 };
      else {
        if (!this.config.clientId || !this.config.clientSecret)
          throw new ApiError(
            503,
            'Chưa cấu hình thông tin truy cập API theo dõi.',
          );
        let outcome;
        try {
          outcome = await this.guard.run(
            this.fingerprint + query.toString(),
            execute,
            { policy: 'REFRESH', purpose: 'MANUAL' },
          );
        } catch (error) {
          if (error instanceof ApiError) throw error;
          throw new ApiError(
            502,
            'Kết nối API theo dõi không thành công; chưa xác nhận dữ liệu mới.',
          );
        }
        if (!outcome.ok)
          throw new ApiError(
            429,
            describeLiveGuardRejectionVi('API theo dõi', outcome),
          );
        if (!outcome.currentConfig)
          throw new ApiError(
            409,
            'Cấu hình theo dõi đã thay đổi; dữ liệu chưa được áp dụng.',
          );
        data = outcome.value;
        cost = 1;
      }
      const receivedAt = new Date(this.now()).toISOString();
      let events;
      try {
        events = await normalizeTrackingEvents(data.raw, this.mode, receivedAt);
      } catch {
        throw new ApiError(
          502,
          'Dữ liệu theo dõi hãng không hợp lệ; giữ nguyên quan sát trước đó.',
        );
      }
      const revisions = new Map<string, string>();
      for (const event of events) {
        const key = `${event.identity}:${event.createdAt}`;
        if (revisions.has(key) && revisions.get(key) !== event.contentHash)
          throw new ApiError(
            502,
            'Hãng trả nhiều phiên bản sự kiện cùng mốc thời gian; cần kiểm tra dữ liệu.',
          );
        revisions.set(key, event.contentHash);
      }
      // Carrier-scoped document chains allow transport events (which omit the
      // container field) only when the same response anchors that container to
      // an explicit booking/B/L. Contradictory references always fail closed.
      const referenceType = { BOOKING: 'BKG', BL: 'TRD', EQUIPMENT: 'EQ' }[
        reference.kind
      ];
      const direct = (e: (typeof events)[number]) =>
        e.documentReferences.some(
          (d) =>
            d.documentReferenceType === referenceType &&
            d.documentReferenceValue === reference.value,
        ) ||
        (reference.kind === 'EQUIPMENT'
          ? e.equipment === reference.value
          : e.documentType === referenceType &&
            e.documentId === reference.value);
      const anchors = events.filter(direct);
      const documents = anchors.flatMap((e) =>
        e.documentReferences.filter((d) =>
          ['BKG', 'TRD'].includes(d.documentReferenceType),
        ),
      );
      // Equipment numbers are reused. Multiple booking cycles in one response
      // cannot identify this shipment merely because the box number is equal.
      if (reference.kind === 'EQUIPMENT') {
        const bookings = new Set(
          documents
            .filter((d) => d.documentReferenceType === 'BKG')
            .map((d) => d.documentReferenceValue),
        );
        const bills = new Set(
          documents
            .filter((d) => d.documentReferenceType === 'TRD')
            .map((d) => d.documentReferenceValue),
        );
        if (bookings.size > 1 || (bookings.size === 0 && bills.size > 1))
          throw new ApiError(
            502,
            'Container có dữ liệu nhiều booking/chuyến; chưa xác định được lô hàng.',
          );
      }
      if (
        events.some((e) => {
          const stated = e.documentReferences
            .filter((d) => d.documentReferenceType === referenceType)
            .map((d) => d.documentReferenceValue);
          if (reference.kind === 'EQUIPMENT' && e.equipment)
            stated.push(e.equipment);
          if (stated.some((value) => value !== reference.value)) return true;
          return (
            !direct(e) &&
            !e.documentReferences.some((d) =>
              documents.some(
                (a) =>
                  a.documentReferenceType === d.documentReferenceType &&
                  a.documentReferenceValue === d.documentReferenceValue,
              ),
            )
          );
        })
      )
        throw new ApiError(
          502,
          'Sự kiện hãng không khớp mã theo dõi; chưa liên kết dữ liệu.',
        );
      return {
        ...data,
        events,
        receivedAt,
        sourceMode: this.mode,
        outcome: (data.status === 200
          ? 'COMPLETE'
          : 'NO_NEW_DATA') as TrackingRefreshOutcome,
        message:
          data.status === 200
            ? undefined
            : 'Không có dữ liệu mới / chưa xác định; giữ bằng chứng đã ghi nhận.',
        cost,
        quota: this.getUsage(),
        since: since || null,
      };
    } catch (error) {
      const failure =
        error instanceof ApiError
          ? error
          : new ApiError(
              502,
              'Kết nối API theo dõi không thành công; chưa xác nhận dữ liệu mới.',
            );
      throw new TrackingRefreshFailure(failure.status, failure.message, {
        httpStatus,
        outcome:
          httpStatus === 200 || httpStatus === 206 ? 'PARTIAL' : 'FAILED',
        receivedAt: new Date(this.now()).toISOString(),
        cost,
      });
    }
  }
}
