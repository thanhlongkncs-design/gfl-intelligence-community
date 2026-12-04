/**
 * LIVE request guard — the single place that decides whether a LIVE carrier call
 * may hit the network. One guard per API product (Schedules, Prices) gives:
 *
 *   1. Quota: `dailyLimit` calls per rolling 24h and `minIntervalMs` between calls.
 *      The provider's daily reset rule is not documented, so a rolling window is
 *      used — it never exceeds the limit whatever the real reset rule is.
 *   2. Persistence: call timestamps are written to a small JSON file, so usage
 *      survives backend restarts (single-instance deployments).
 *   3. Cache: successful responses are reused until their expiry. Keys are built by
 *      the adapter from endpoint + normalized request + configuration fingerprint.
 *   4. Dedup: identical concurrent requests share one upstream call.
 *   5. Carrier limits: `observeCarrierRateLimit()` records the carrier's own
 *      `x-ratelimit-remaining`; once the widest window reports nothing left, calls
 *      are refused locally (`CARRIER_LIMIT`) for 24 h or until a newer observation.
 *      It can only tighten the local limits, never loosen them.
 *   6. Isolation: `invalidate()` (called on any credential / base URL / mode change)
 *      drops the cache and detaches in-flight calls; results of a call started under
 *      an older configuration are flagged `currentConfig: false` and never cached.
 *
 * Limits are changed with `configure()`, which never touches the usage counters.
 * MOCK mode never goes through a guard.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  bindingRateLimitWindow,
  type CarrierRateLimitWindow,
  type LiveFetchPolicy,
  type LiveQuotaUsage,
} from '../../shared/carrierCore.ts';

export interface LiveGuardSettings {
  dailyLimit: number;
  minIntervalMs: number;
  /** Default cache lifetime for successful responses; 0 disables caching. */
  cacheTtlMs: number;
  /**
   * Optional split of `dailyLimit` (rolling 24h) by purpose:
   *  - monitoring: max calls for automated/batch schedule checks;
   *  - reserve: kept for explicit manual refreshes only;
   *  - manual searches get the rest (dailyLimit − monitoring − reserve).
   * Omit to let every purpose share the whole limit.
   */
  allocation?: { monitoring: number; reserve: number };
}

export type LiveCallPurpose = 'MANUAL' | 'MONITORING';

export type LiveGuardOutcome<T> =
  | {
      ok: true;
      value: T;
      origin: 'NETWORK' | 'CACHE';
      fetchedAt: number;
      expiresAt?: number;
      /** false when the configuration changed while the call was in flight. */
      currentConfig: boolean;
      /** Set when a REFRESH was refused by quota and a still-valid cached value was served. */
      refreshRefused?: 'MIN_INTERVAL' | 'DAILY_LIMIT' | 'ALLOCATION' | 'CARRIER_LIMIT';
    }
  | {
      ok: false;
      reason: 'MIN_INTERVAL' | 'DAILY_LIMIT' | 'ALLOCATION' | 'CARRIER_LIMIT' | 'NOT_CACHED';
      retryAfterMs: number;
    };

/** Persists call timestamps per API so quota usage survives restarts. */
export interface LiveUsageStore {
  reserve?(api: string, settings: LiveGuardSettings | null, purpose: LiveCallPurpose, policy: LiveFetchPolicy): Promise<Extract<LiveGuardOutcome<never>, { ok: false }> | undefined>;
  load(api: string): number[];
  save(api: string, timestamps: number[]): void;
}

/** Minimal JSON-file store (atomic write via rename). Fine for one backend instance. */
export class FileUsageStore implements LiveUsageStore {
  constructor(private readonly filePath: string) {}

  private readAll(): Record<string, number[]> {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  load(api: string): number[] {
    const list = this.readAll()[api];
    return Array.isArray(list) ? list.filter((n) => Number.isFinite(n)) : [];
  }

  save(api: string, timestamps: number[]): void {
    const all = this.readAll();
    all[api] = timestamps;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(all));
    fs.renameSync(tmp, this.filePath);
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

interface CacheEntry {
  value: unknown;
  fetchedAt: number;
  expiresAt: number;
}

export class LiveRequestGuard {
  private settings: LiveGuardSettings | null = null; // null = unlimited, no cache
  private store?: LiveUsageStore;
  private callTimestamps: number[] = []; // every call (all purposes)
  private monitoringTimestamps: number[] = []; // subset made for monitoring
  private cache = new Map<string, CacheEntry>();
  private inFlight = new Map<string, Promise<LiveGuardOutcome<unknown>>>();
  private generation = 0;
  /** Last carrier-reported limits; `callsSince` counts calls sent after it. */
  private carrierLimit?: { windows: CarrierRateLimitWindow[]; observedAt: number; callsSince: number };

  constructor(
    readonly api: string,
    private readonly now: () => number = Date.now
  ) {}

  /** Updates limits / TTL. Usage counters are kept, so raising a limit never resets them. */
  configure(settings: LiveGuardSettings | null): void {
    this.settings = settings
      ? {
          dailyLimit: Math.max(1, Math.floor(settings.dailyLimit)),
          minIntervalMs: Math.max(0, Math.floor(settings.minIntervalMs)),
          cacheTtlMs: Math.max(0, Math.floor(settings.cacheTtlMs)),
          allocation: settings.allocation
            ? {
                monitoring: Math.max(0, Math.floor(settings.allocation.monitoring)),
                reserve: Math.max(0, Math.floor(settings.allocation.reserve)),
              }
            : undefined,
        }
      : null;
  }

  /** Attaches persistent storage and merges previously recorded usage. */
  useStore(store: LiveUsageStore | undefined): void {
    if (!store) return;
    this.store = store;
    // Timestamp arrays are snapshots, not sets of reservation identities. Preserve
    // multiplicity while taking the maximum overlap so reloading a snapshot does
    // not count the same calls twice. Atomic stores own the complete snapshot.
    const merge = (a: number[], b: number[]) => {
      const counts = (values: number[]) => {
        const result = new Map<number, number>();
        for (const at of values) result.set(at, (result.get(at) || 0) + 1);
        return result;
      };
      const merged = counts(a);
      for (const [at, count] of counts(b)) {
        merged.set(at, Math.max(merged.get(at) || 0, count));
      }
      return [...merged]
        .flatMap(([at, count]) => Array<number>(count).fill(at))
        .sort((x, y) => x - y);
    };
    if (store.reserve) {
      this.callTimestamps = store.load(this.api);
      this.monitoringTimestamps = store.load(`${this.api}:MONITORING`);
      this.prune(this.now());
      return;
    }
    this.callTimestamps = merge(this.callTimestamps, store.load(this.api));
    this.monitoringTimestamps = merge(this.monitoringTimestamps, store.load(`${this.api}:MONITORING`));
    this.prune(this.now());
  }

  /**
   * Records the carrier's own rate-limit headers from a network response. The
   * reported remaining already includes that call. Window durations are not
   * stated by the carrier, so a refusal lasts 24 h (the widest documented window)
   * unless a later response reports fresh capacity.
   */
  observeCarrierRateLimit(windows: CarrierRateLimitWindow[] | undefined, at: number = this.now()): void {
    if (!windows?.length) return;
    if (this.carrierLimit && at < this.carrierLimit.observedAt) return;
    this.carrierLimit = { windows, observedAt: at, callsSince: 0 };
  }

  private carrierRefusal(now: number): Extract<LiveGuardOutcome<never>, { ok: false }> | undefined {
    const c = this.carrierLimit;
    if (!c || now - c.observedAt >= DAY_MS) return undefined;
    const binding = bindingRateLimitWindow(c.windows);
    if (!binding || binding.remaining - c.callsSince > 0) return undefined;
    return { ok: false, reason: 'CARRIER_LIMIT', retryAfterMs: c.observedAt + DAY_MS - now };
  }

  /** Drops cache and in-flight sharing. Call on any credential / URL / mode change. */
  invalidate(): void {
    this.generation += 1;
    this.cache.clear();
    this.inFlight.clear();
  }

  /**
   * Runs `call` subject to policy, cache and quota.
   * `cacheUntil(value, fetchedAt)` returns the expiry timestamp for a cacheable
   * value, or `undefined` when the value must not be cached (errors, partial data).
   * Pass `cacheUntil: undefined` for operations that must never be cached or
   * shared (e.g. POST /quotations).
   */
  async run<T>(
    key: string,
    call: () => Promise<T>,
    options: {
      policy?: LiveFetchPolicy;
      cacheUntil?: (value: T, fetchedAt: number) => number | undefined;
      purpose?: LiveCallPurpose;
    } = {}
  ): Promise<LiveGuardOutcome<T>> {
    const policy = options.policy ?? 'CACHE_FIRST';
    const purpose = options.purpose ?? 'MANUAL';
    const shareable = Boolean(options.cacheUntil);
    const now = this.now();

    if (shareable && policy !== 'REFRESH') {
      const hit = this.cache.get(key);
      if (hit && hit.expiresAt > now) {
        return {
          ok: true,
          value: hit.value as T,
          origin: 'CACHE',
          fetchedAt: hit.fetchedAt,
          expiresAt: hit.expiresAt,
          currentConfig: true,
        };
      }
      if (hit) this.cache.delete(key);
      const pending = this.inFlight.get(key);
      if (pending) return pending as Promise<LiveGuardOutcome<T>>;
    }

    if (policy === 'CACHE_ONLY') {
      return { ok: false, reason: 'NOT_CACHED', retryAfterMs: 0 };
    }

    const generation = this.generation;
    const execute = async (): Promise<LiveGuardOutcome<T>> => {
    const refusal =
      this.carrierRefusal(now) ??
      (this.store?.reserve ? await this.store.reserve(this.api, this.settings, purpose, policy) : this.checkQuota(now, purpose, policy));
    if (refusal) {
      // A refused refresh keeps showing the still-valid cached result instead of nothing.
      const hit = shareable ? this.cache.get(key) : undefined;
      if (hit && hit.expiresAt > now && refusal.reason !== 'NOT_CACHED') {
        return {
          ok: true,
          value: hit.value as T,
          origin: 'CACHE',
          fetchedAt: hit.fetchedAt,
          expiresAt: hit.expiresAt,
          currentConfig: true,
          refreshRefused: refusal.reason,
        };
      }
      return refusal;
    }

    if (!this.store?.reserve) this.recordCall(now, purpose);
    if (this.carrierLimit) this.carrierLimit.callsSince += 1;
    const promise = (async (): Promise<LiveGuardOutcome<T>> => {
      const value = await call();
      const currentConfig = generation === this.generation;
      const expiresAt =
        currentConfig && options.cacheUntil ? options.cacheUntil(value, now) : undefined;
      if (expiresAt !== undefined && expiresAt > this.now()) {
        this.cache.set(key, { value, fetchedAt: now, expiresAt });
      }
      return { ok: true, value, origin: 'NETWORK', fetchedAt: now, expiresAt, currentConfig };
    })();

    return promise;
    };
    const promise = execute();
    if (shareable) this.inFlight.set(key, promise as Promise<LiveGuardOutcome<unknown>>);
    try {
      return await promise;
    } finally {
      if (this.inFlight.get(key) === promise) this.inFlight.delete(key);
    }
  }

  /** Still-valid cached entry for `key`, without spending quota (undefined if none). */
  peek<T>(key: string): { value: T; fetchedAt: number; expiresAt: number } | undefined {
    const hit = this.cache.get(key);
    return hit && hit.expiresAt > this.now()
      ? { value: hit.value as T, fetchedAt: hit.fetchedAt, expiresAt: hit.expiresAt }
      : undefined;
  }

  /** Default cache expiry for a value fetched at `fetchedAt` (undefined = no caching). */
  defaultExpiry(fetchedAt: number): number | undefined {
    const ttl = this.settings?.cacheTtlMs ?? 0;
    return ttl > 0 ? fetchedAt + ttl : undefined;
  }

  /** Milliseconds until the next call would be allowed (0 = now). */
  msUntilAllowed(purpose: LiveCallPurpose = 'MANUAL'): number {
    const now = this.now();
    return (this.carrierRefusal(now) ?? this.checkQuota(now, purpose))?.retryAfterMs ?? 0;
  }

  getUsage(): LiveQuotaUsage {
    if (this.store?.reserve) { this.callTimestamps = this.store.load(this.api); this.monitoringTimestamps = this.store.load(this.api + ':MONITORING'); }
    const now = this.now();
    this.prune(now);
    const used = this.callTimestamps.length;
    const s = this.settings;
    const refusal = this.carrierRefusal(now) ?? this.checkQuota(now);
    const last = this.callTimestamps[this.callTimestamps.length - 1];
    const cooldownEnd = s && last !== undefined ? last + s.minIntervalMs : 0;
    const c = this.carrierLimit && now - this.carrierLimit.observedAt < DAY_MS ? this.carrierLimit : undefined;
    const binding = c ? bindingRateLimitWindow(c.windows) : undefined;
    return {
      dailyLimit: s ? s.dailyLimit : null,
      minIntervalMs: s?.minIntervalMs ?? 0,
      cacheTtlMs: s?.cacheTtlMs ?? 0,
      usedLast24h: used,
      remainingLast24h: s ? Math.max(0, s.dailyLimit - used) : null,
      nextAllowedAt: refusal ? new Date(now + refusal.retryAfterMs).toISOString() : undefined,
      cooldownUntil: cooldownEnd > now ? new Date(cooldownEnd).toISOString() : undefined,
      cachedResponses: [...this.cache.values()].filter((e) => e.expiresAt > now).length,
      usedByPurpose: { manual: used - this.monitoringTimestamps.length, monitoring: this.monitoringTimestamps.length },
      allocation: s?.allocation
        ? {
            manual: Math.max(0, s.dailyLimit - s.allocation.monitoring - s.allocation.reserve),
            monitoring: s.allocation.monitoring,
            reserve: s.allocation.reserve,
          }
        : undefined,
      carrierReported:
        c && binding
          ? {
              windows: c.windows,
              observedAt: new Date(c.observedAt).toISOString(),
              binding,
              remainingNow: Math.max(0, binding.remaining - c.callsSince),
            }
          : undefined,
    };
  }

  private checkQuota(
    now: number,
    purpose: LiveCallPurpose = 'MANUAL',
    policy: LiveFetchPolicy = 'CACHE_FIRST'
  ): Extract<LiveGuardOutcome<never>, { ok: false }> | undefined {
    const s = this.settings;
    if (!s) return undefined;
    this.prune(now);
    const last = this.callTimestamps[this.callTimestamps.length - 1];
    if (last !== undefined && now - last < s.minIntervalMs) {
      return { ok: false, reason: 'MIN_INTERVAL', retryAfterMs: s.minIntervalMs - (now - last) };
    }
    if (this.callTimestamps.length >= s.dailyLimit) {
      // The oldest call that must age out before we are back under the limit.
      const blocking = this.callTimestamps[this.callTimestamps.length - s.dailyLimit];
      return { ok: false, reason: 'DAILY_LIMIT', retryAfterMs: blocking + DAY_MS - now };
    }
    const alloc = s.allocation;
    if (alloc) {
      const monitoringUsed = this.monitoringTimestamps.length;
      const manualUsed = this.callTimestamps.length - monitoringUsed;
      const manualShare = Math.max(0, s.dailyLimit - alloc.monitoring - alloc.reserve);
      const overShare =
        purpose === 'MONITORING'
          ? monitoringUsed >= alloc.monitoring
          : manualUsed >= manualShare + (policy === 'REFRESH' ? alloc.reserve : 0);
      if (overShare) {
        const own = purpose === 'MONITORING' ? this.monitoringTimestamps : this.callTimestamps;
        return { ok: false, reason: 'ALLOCATION', retryAfterMs: Math.max(0, (own[0] ?? now) + DAY_MS - now) };
      }
    }
    return undefined;
  }

  private recordCall(now: number, purpose: LiveCallPurpose): void {
    this.callTimestamps.push(now);
    this.store?.save(this.api, this.callTimestamps);
    if (purpose === 'MONITORING') {
      this.monitoringTimestamps.push(now);
      this.store?.save(`${this.api}:MONITORING`, this.monitoringTimestamps);
    }
  }

  private prune(now: number): void {
    const before = this.callTimestamps.length + this.monitoringTimestamps.length;
    this.callTimestamps = this.callTimestamps.filter((t) => now - t < DAY_MS);
    this.monitoringTimestamps = this.monitoringTimestamps.filter((t) => now - t < DAY_MS);
    if (this.store && this.callTimestamps.length + this.monitoringTimestamps.length !== before) {
      this.store.save(this.api, this.callTimestamps);
      this.store.save(`${this.api}:MONITORING`, this.monitoringTimestamps);
    }
  }
}

/** Vietnamese message for a refused LIVE call. */
export function describeLiveGuardRejectionVi(
  apiLabel: string,
  rejection: Extract<LiveGuardOutcome<never>, { ok: false }>
): string {
  if (rejection.reason === 'NOT_CACHED') {
    return `Chưa có kết quả ${apiLabel} đã lưu cho điều kiện này. Bấm nút tra cứu để lấy dữ liệu LIVE (dùng 1 lượt API nếu chưa có kết quả còn hạn).`;
  }
  const seconds = Math.ceil(rejection.retryAfterMs / 1000);
  const wait =
    seconds >= 3600
      ? `${Math.ceil(seconds / 3600)} giờ`
      : seconds >= 60
      ? `${Math.ceil(seconds / 60)} phút`
      : `${seconds} giây`;
  if (rejection.reason === 'CARRIER_LIMIT') {
    return `Hãng báo đã hết lượt ${apiLabel} (x-ratelimit-remaining = 0). Hệ thống không gửi thêm yêu cầu cho tới khi hãng cấp lại lượt — thử lại sau khoảng ${wait}.`;
  }
  if (rejection.reason === 'ALLOCATION') {
    return `Đã dùng hết phần hạn mức ${apiLabel} dành cho mục đích này trong 24 giờ gần nhất (phân bổ tra cứu / theo dõi / dự phòng). Thử lại sau khoảng ${wait} hoặc dùng "Làm mới" nếu còn lượt dự phòng.`;
  }
  return rejection.reason === 'DAILY_LIMIT'
    ? `Đã dùng hết hạn mức ${apiLabel} trong 24 giờ gần nhất. Hệ thống tạm dừng gọi API thật để không vượt giới hạn — thử lại sau khoảng ${wait}.`
    : `${apiLabel} đang giới hạn tần suất gọi. Vui lòng thử lại sau ${wait}.`;
}
