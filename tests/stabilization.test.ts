/**
 * Regression tests for the stabilization batch:
 *  1. LIVE Prices never sends unconfirmed DEMO cargo defaults.
 *  2. Config changes invalidate LIVE_VERIFIED independently per endpoint.
 *  3. Mixed valid + malformed Offers are reported as PARTIAL, not LIVE_VERIFIED.
 *  4. LIVE quota guard (40/day, 1/min per API) with dedup — no real carrier calls.
 */
import { demoShiftDaysFor, shiftDateText } from '../backend/carriers/demoPlannerData.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { getNormalizedDemoRateOffers, getNormalizedDemoSchedules, HapagLloydCarrierAdapter } from './fixtures/carriers.ts';
import {
  applyGuidanceFix,
  buildCustomerQuoteDraft,
  buildDeadlineTimeline,
  buildRouteRecommendation,
  describeDataSource,
  getDummyVesselFlag,
  getErrorGuidance,
  getOfferRiskFlags,
  getOfferValidity,
} from '../shared/shipmentInsights.ts';
import {
  computeRouteIntelligence,
  formatViDateTime,
  parseEmailCargoWeightKg,
  parseExtractedQuantity,
} from '../shared/intelligence.ts';
import { matchApplicableRateForSchedule } from './fixtures/oceanDomain.ts';
import type { ScheduleOption } from '../shared/types.ts';
import { buildMockDcsaPointToPointFixtures } from './fixtures/schedules.ts';
import { buildAndValidateHapagOfferRequest } from '../backend/carriers/hapagLloydPricesAdapter.ts';
import { buildMockHapagOfferResponseFixture } from './fixtures/prices.ts';
import { FileUsageStore, LiveRequestGuard } from '../backend/carriers/liveRequestGuard.ts';
import { buildInitialPlannerSearchFilters, computeValidLiveSearchDates, confirmPlannerCargoField, mapPlannerFiltersToCarrierRequests, markUnconfirmedCargo, type NormalizedRateSearchRequest, stripUnconfirmedDemoCargo } from './fixtures/core.ts';

const dates = computeValidLiveSearchDates();

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

function validScheduleBody() {
  return buildMockDcsaPointToPointFixtures().filter(
    (f) =>
      f.placeOfReceipt?.location?.UNLocationCode === 'VNHPH' &&
      f.placeOfDelivery?.location?.UNLocationCode === 'DEHAM'
  );
}

const liveRateRequest: NormalizedRateSearchRequest = {
  placeOfReceipt: 'VNHPH',
  placeOfDelivery: 'DEHAM',
  equipmentType: '40HC',
  quantity: 1,
  cargoGrossWeight: 9000,
  receiptTypeAtOrigin: 'CY',
  deliveryTypeAtDestination: 'CY',
  earliestDepartureDate: dates.etdFrom,
  productIdentifiers: ['QUICK_QUOTES', 'QUICK_QUOTES_SPOT'],
};

function validOfferBody() {
  const v = buildAndValidateHapagOfferRequest({
    ...liveRateRequest,
    customerIdentifier: 'fixture-contact-07@example.test',
  });
  assert.ok(v.valid);
  const body = buildMockHapagOfferResponseFixture(v.payload);
  // This helper models a fresh successful response, not the expired November snapshot.
  // Explicit expiry/short-lived tests below still override this finite timestamp.
  return {...body,offers:body.offers.map(offer=>({...offer,offerValidTo:new Date(Date.now()+7*86400000).toISOString()}))};
}

function liveAdapter(fetchImpl: typeof fetch) {
  return new HapagLloydCarrierAdapter({
    schedulesMode: 'LIVE',
    pricesMode: 'LIVE',
    schedulesClientId: 'SCHED-ID',
    schedulesClientSecret: 'SCHED-SECRET',
    pricesClientId: 'PRICES-ID',
    pricesClientSecret: 'PRICES-SECRET',
    defaultCustomerIdentifier: 'fixture-contact-07@example.test',
    fetchImpl,
  });
}

test('S1. LIVE Prices never uses unconfirmed DEMO defaults (18000 kg / 2 containers)', async () => {
  // LIVE initial filters carry no cargo assumptions at all
  const live = buildInitialPlannerSearchFilters('LIVE');
  assert.equal(live.cargoGrossWeightKg, undefined);
  assert.equal(live.containerQuantity, undefined);

  // MOCK preset keeps DEMO values but flags them as unconfirmed
  const demo = buildInitialPlannerSearchFilters('MOCK');
  assert.equal(demo.cargoGrossWeightKg, 18000);
  assert.equal(demo.containerQuantity, 2);
  assert.deepEqual(demo.unconfirmedCargoFields, [
    'cargoGrossWeightKg',
    'containerQuantity',
  ]);

  // MOCK mapping unchanged (DEMO workflow preserved)
  const mockReq = mapPlannerFiltersToCarrierRequests(demo).rateRequest;
  assert.equal(mockReq.cargoGrossWeight, 18000);
  assert.equal(mockReq.quantity, 2);

  // User edited the date but never touched cargo -> strict LIVE strips DEMO cargo
  const editedDate = { ...demo, isUsingDemoSnapshotDefaults: false, etdFrom: dates.etdFrom };
  const strict = mapPlannerFiltersToCarrierRequests(editedDate, { strictLivePrices: true }).rateRequest;
  assert.equal(strict.cargoGrossWeight, undefined);
  assert.equal(strict.quantity, undefined);

  // Explicit confirmation keeps the value, even when it equals the DEMO value
  const confirmed = confirmPlannerCargoField(
    confirmPlannerCargoField(editedDate, 'containerQuantity', 2),
    'cargoGrossWeightKg',
    18000
  );
  const strictConfirmed = mapPlannerFiltersToCarrierRequests(confirmed, { strictLivePrices: true }).rateRequest;
  assert.equal(strictConfirmed.quantity, 2);
  assert.equal(strictConfirmed.cargoGrossWeight, 18000);

  // stripUnconfirmedDemoCargo (used when the UI learns Prices is LIVE)
  const stripped = stripUnconfirmedDemoCargo(editedDate);
  assert.equal(stripped.cargoGrossWeightKg, undefined);
  assert.equal(stripped.containerQuantity, undefined);
  assert.deepEqual(stripped.unconfirmedCargoFields, []);

  // The LIVE adapter refuses before any HTTP call is made
  let calls = 0;
  const adapter = liveAdapter(async () => {
    calls += 1;
    return jsonResponse({ offers: [] });
  });
  const missingQty = await adapter.searchRates({ ...strict, quantity: undefined, cargoGrossWeight: 9000 });
  assert.equal(missingQty.status, 'ERROR');
  assert.equal(missingQty.error?.code, 'PRICES_MISSING_LIVE_CONTAINER_QUANTITY');
  const missingWeight = await adapter.searchRates({ ...strict, quantity: 1 });
  assert.equal(missingWeight.status, 'ERROR');
  assert.equal(missingWeight.error?.code, 'PRICES_MISSING_LIVE_CARGO_WEIGHT');
  assert.equal(calls, 0, 'no LIVE Prices request may be sent with DEMO cargo');
});

test('S2. Changing credentials, base URL or mode invalidates LIVE_VERIFIED independently', async () => {
  const fetchImpl: typeof fetch = async (input) =>
    String(input).includes('/point-to-point-routes')
      ? jsonResponse(validScheduleBody())
      : jsonResponse(validOfferBody());
  const adapter = liveAdapter(fetchImpl);

  const verify = async () => {
    const s = await adapter.searchSchedules({
      placeOfReceipt: 'VNHPH',
      placeOfDelivery: 'DEHAM',
      departureStartDate: dates.etdFrom,
      departureEndDate: dates.etdTo,
    });
    const r = await adapter.searchRates(liveRateRequest);
    assert.notEqual(s.status, 'ERROR', s.error?.messageVi);
    assert.notEqual(r.status, 'ERROR', r.error?.messageVi);
  };
  const states = () => {
    const st = adapter.getStatus();
    return [st.schedulesIntegration?.connectionState, st.pricesIntegration?.connectionState];
  };

  await verify();
  assert.deepEqual(states(), ['LIVE_VERIFIED', 'LIVE_VERIFIED']);

  // Re-applying identical config (the server does this on every request) keeps state
  adapter.configureRuntime({ pricesClientId: 'PRICES-ID', schedulesClientId: 'SCHED-ID' });
  assert.deepEqual(states(), ['LIVE_VERIFIED', 'LIVE_VERIFIED']);

  // Prices credential change -> only Prices drops
  adapter.configureRuntime({ pricesClientSecret: 'ROTATED-SECRET' });
  assert.deepEqual(states(), ['LIVE_VERIFIED', 'CONFIGURED_UNVERIFIED']);
  assert.equal(adapter.getStatus().pricesIntegration?.lastVerifiedAt, undefined);

  // Schedules base URL change -> Schedules drops too
  adapter.configureRuntime({ schedulesBaseUrl: 'https://mock.api-portal.hlag.com/v1' });
  assert.deepEqual(states(), ['CONFIGURED_UNVERIFIED', 'CONFIGURED_UNVERIFIED']);

  // Re-verify, then a mode round-trip on Schedules must not keep the old verification
  await verify();
  assert.deepEqual(states(), ['LIVE_VERIFIED', 'LIVE_VERIFIED']);
  adapter.setSchedulesMode('MOCK');
  adapter.setSchedulesMode('LIVE');
  assert.deepEqual(states(), ['CONFIGURED_UNVERIFIED', 'LIVE_VERIFIED']);

  // Prices change also forgets offers verified under the old credentials
  const offerId = (await adapter.searchRates(liveRateRequest)).items[0]?.id;
  assert.ok(offerId);
  assert.ok(adapter.getVerifiedOffer(offerId, 'LIVE'));
  adapter.configureRuntime({ pricesBaseUrl: 'https://example.invalid/prices' });
  assert.equal(adapter.getVerifiedOffer(offerId, 'LIVE'), undefined);
});

test('S3. Mixed valid + malformed Offers are shown but never claim full contract verification', async () => {
  const body = validOfferBody();
  const validCount = body.offers.length;
  assert.ok(validCount > 0);
  const mixed = { ...body, offers: [...body.offers, { foo: 'bar' }] };

  const adapter = liveAdapter(async () => jsonResponse(mixed));
  const res = await adapter.searchRates(liveRateRequest);

  assert.equal(res.status, 'SUCCESS');
  assert.equal(res.contractVerification, 'PARTIAL');
  assert.ok(res.items.length > 0);
  assert.ok(res.items.length <= validCount);
  assert.match(res.warnings?.[0] || '', /hợp lệ một phần/);

  const prices = adapter.getStatus().pricesIntegration;
  assert.notEqual(prices?.connectionState, 'LIVE_VERIFIED');
  assert.equal(prices?.liveVerifiedRuntime, false);
  assert.equal(prices?.connectionState, 'AUTHORIZED');
  assert.match(prices?.lastErrorMessageVi || '', /một phần/);

  // A fully valid response afterwards does verify, and is labelled FULL
  adapter.configureRuntime({ fetchImpl: async () => jsonResponse(body) });
  const ok = await adapter.searchRates({ ...liveRateRequest, quantity: 2 });
  assert.equal(ok.contractVerification, 'FULL');
  assert.equal(adapter.getStatus().pricesIntegration?.connectionState, 'LIVE_VERIFIED');
});

test('S4b. LiveRequestGuard reports the 60 s cooldown separately from the daily allowance', async () => {
  let now = 5_000_000;
  const guard = new LiveRequestGuard('TEST', () => now);
  guard.configure({ dailyLimit: 40, minIntervalMs: 60_000, cacheTtlMs: 0 });
  assert.equal(guard.getUsage().cooldownUntil, undefined);
  await guard.run('A', async () => 1);
  let usage = guard.getUsage();
  assert.equal(usage.remainingLast24h, 39);
  assert.equal(usage.cooldownUntil, new Date(now + 60_000).toISOString());
  assert.equal(usage.nextAllowedAt, usage.cooldownUntil);
  // Carrier narrow windows (1/s = 0 right after the call) never refuse; only the widest window can.
  guard.observeCarrierRateLimit([
    { name: 'rate-limit-1', limit: 1, remaining: 0 },
    { name: 'rate-limit-2', limit: 10, remaining: 9 },
    { name: 'rate-limit-3', limit: 40, remaining: 38 },
  ], now);
  now += 60_000;
  usage = guard.getUsage();
  assert.equal(usage.cooldownUntil, undefined);
  assert.equal(usage.nextAllowedAt, undefined);
  assert.equal(usage.carrierReported?.binding.name, 'rate-limit-3');
  assert.equal(usage.carrierReported?.remainingNow, 38);
  assert.ok((await guard.run('B', async () => 2)).ok);
  assert.equal(guard.getUsage().remainingLast24h, 38);
});

test('S4. LiveRequestGuard: min interval, rolling daily budget, dedup, cache-only, limits change', async () => {
  let now = 1_000_000;
  const guard = new LiveRequestGuard('TEST', () => now);
  guard.configure({ dailyLimit: 3, minIntervalMs: 60_000, cacheTtlMs: 30_000 });
  let upstream = 0;
  const call = async () => {
    upstream += 1;
    return { ok: true as const, n: upstream };
  };
  const cacheUntil = (_v: unknown, at: number) => guard.defaultExpiry(at);

  // CACHE_ONLY never spends quota
  const miss = await guard.run('A', call, { policy: 'CACHE_ONLY', cacheUntil });
  assert.equal(miss.ok, false);
  if (!miss.ok) assert.equal(miss.reason, 'NOT_CACHED');
  assert.equal(upstream, 0);

  const a = await guard.run('A', call, { cacheUntil });
  assert.ok(a.ok && a.origin === 'NETWORK');

  // Identical request: cache hit, no quota; CACHE_ONLY now succeeds too
  now += 10_000;
  const a2 = await guard.run('A', call, { policy: 'CACHE_ONLY', cacheUntil });
  assert.ok(a2.ok && a2.origin === 'CACHE');
  assert.equal(upstream, 1);

  // Different request within a minute: refused locally
  const b = await guard.run('B', call, { cacheUntil });
  assert.equal(b.ok, false);
  if (!b.ok) assert.equal(b.reason, 'MIN_INTERVAL');

  // Cache expires after TTL
  now += 25_000;
  const a3 = await guard.run('A', call, { policy: 'CACHE_ONLY', cacheUntil });
  assert.equal(a3.ok, false);

  // Concurrent identical requests share one upstream call
  now += 60_000;
  const [c1, c2] = await Promise.all([
    guard.run('C', call, { cacheUntil }),
    guard.run('C', call, { cacheUntil }),
  ]);
  assert.ok(c1.ok && c2.ok);
  assert.equal(upstream, 2);

  now += 60_000;
  await guard.run('D', call, { cacheUntil });
  now += 60_000;
  const e = await guard.run('E', call, { cacheUntil });
  assert.equal(e.ok, false);
  if (!e.ok) assert.equal(e.reason, 'DAILY_LIMIT');
  assert.equal(guard.getUsage().remainingLast24h, 0);

  // Raising the limit keeps consumed requests (3 used of 5)
  guard.configure({ dailyLimit: 5, minIntervalMs: 60_000, cacheTtlMs: 30_000 });
  assert.equal(guard.getUsage().usedLast24h, 3);
  assert.equal(guard.getUsage().remainingLast24h, 2);
  assert.ok((await guard.run('E', call, { cacheUntil })).ok);

  // Lowering it below usage blocks until old calls age out (rolling 24h)
  guard.configure({ dailyLimit: 2, minIntervalMs: 0, cacheTtlMs: 0 });
  const f = await guard.run('F', call, {});
  assert.equal(f.ok, false);
  now += 24 * 60 * 60 * 1000;
  assert.ok((await guard.run('F', call, {})).ok);
});

test('S5. Quota usage persists across backend restarts (file store)', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'gfl-quota-'));
  try {
    const file = join(dir, 'live-quota.json');
    let now = Date.now();
    const settings = { dailyLimit: 40, minIntervalMs: 60_000, cacheTtlMs: 0 };

    const first = new LiveRequestGuard('SCHEDULES', () => now);
    first.configure(settings);
    first.useStore(new FileUsageStore(file));
    const prices = new LiveRequestGuard('PRICES', () => now);
    prices.configure(settings);
    prices.useStore(new FileUsageStore(file));
    await first.run('x', async () => ({ ok: true }), {});
    now += 61_000;
    await first.run('y', async () => ({ ok: true }), {});
    await prices.run('p', async () => ({ ok: true }), {});

    // "Restart": brand-new guards reading the same file
    const restarted = new LiveRequestGuard('SCHEDULES', () => now);
    restarted.configure({ ...settings, dailyLimit: 100 }); // limit raised at the same time
    restarted.useStore(new FileUsageStore(file));
    assert.equal(restarted.getUsage().usedLast24h, 2);
    assert.equal(restarted.getUsage().remainingLast24h, 98);
    // Min interval also survives the restart
    const tooSoon = await restarted.run('z', async () => ({ ok: true }), {});
    assert.equal(tooSoon.ok, false);

    const restartedPrices = new LiveRequestGuard('PRICES', () => now);
    restartedPrices.configure(settings);
    restartedPrices.useStore(new FileUsageStore(file));
    assert.equal(restartedPrices.getUsage().usedLast24h, 1); // independent per API
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function quotaAdapter(fetchImpl: typeof fetch) {
  const adapter = liveAdapter(fetchImpl);
  adapter.configureRuntime({
    liveQuota: {
      schedules: { dailyLimit: 40, minIntervalMs: 60_000, cacheTtlMs: 6 * 3600_000 },
      prices: { dailyLimit: 40, minIntervalMs: 60_000, cacheTtlMs: 30 * 60_000 },
    },
  });
  return adapter;
}

const schedQuery = {
  placeOfReceipt: 'VNHPH',
  placeOfDelivery: 'DEHAM',
  departureStartDate: dates.etdFrom,
  departureEndDate: dates.etdTo,
};

test('S8. Explicit LIVE search: CACHE_ONLY spends nothing; independent quotas; local refusals send nothing', async () => {
  const seen: string[] = [];
  const adapter = quotaAdapter(async (input) => {
    const url = String(input);
    seen.push(url.includes('/point-to-point-routes') ? 'SCHED' : 'PRICES');
    return url.includes('/point-to-point-routes')
      ? jsonResponse(validScheduleBody())
      : jsonResponse(validOfferBody());
  });

  // Automatic load (filter edit, tab switch, other screen): nothing requested yet
  const auto = await adapter.searchSchedules(schedQuery, { livePolicy: 'CACHE_ONLY' });
  assert.equal(auto.status, 'NOT_REQUESTED');
  assert.equal(auto.freshness?.origin, 'NOT_REQUESTED');
  assert.equal(seen.length, 0);

  // Explicit search
  const first = await adapter.searchSchedules(schedQuery, { livePolicy: 'CACHE_FIRST' });
  assert.equal(first.freshness?.origin, 'NETWORK');
  await adapter.searchRates(liveRateRequest); // Prices has its own budget
  assert.deepEqual(seen, ['SCHED', 'PRICES']);

  // Reuse across screens / repeated searches: served from cache
  const again = await adapter.searchSchedules(schedQuery, { livePolicy: 'CACHE_ONLY' });
  assert.equal(again.freshness?.origin, 'CACHE');
  assert.equal(again.items.length, first.items.length);
  assert.ok(again.freshness?.expiresAt);

  // REFRESH within the minute: refused locally but keeps showing the cached result
  const refresh = await adapter.searchSchedules(schedQuery, { livePolicy: 'REFRESH' });
  assert.equal(refresh.status, 'SUCCESS');
  assert.equal(refresh.freshness?.origin, 'CACHE');
  assert.match(refresh.warnings?.[0] || '', /Chưa làm mới được/);
  // A different query with no cache: refused locally, nothing sent
  const other = await adapter.searchSchedules({ ...schedQuery, maxTranshipment: 0 });
  assert.equal(other.status, 'ERROR');
  assert.equal(other.error?.code, 'SCHEDULES_LOCAL_MIN_INTERVAL_GUARD');
  assert.equal(adapter.getStatus().schedulesIntegration?.connectionState, 'LIVE_VERIFIED');
  assert.deepEqual(seen, ['SCHED', 'PRICES']);

  const usage = adapter.getLiveQuotaUsage();
  assert.equal(usage.schedules.usedLast24h, 1);
  assert.equal(usage.prices.usedLast24h, 1);
  assert.equal(usage.schedules.dailyLimit, 40);
  assert.ok(usage.schedules.nextAllowedAt);
});

test('S9. Credential / URL / mode change drops LIVE cache and in-flight results; never restores LIVE_VERIFIED', async () => {
  const adapter = quotaAdapter(async () => jsonResponse(validScheduleBody()));
  adapter.configureRuntime({
    liveQuota: { schedules: { dailyLimit: 40, minIntervalMs: 0, cacheTtlMs: 3600_000 } },
  });
  await adapter.searchSchedules(schedQuery);
  assert.equal(adapter.getStatus().schedulesIntegration?.connectionState, 'LIVE_VERIFIED');

  // Rotate the credential: cache from the old credential must be gone
  adapter.configureRuntime({ schedulesClientSecret: 'ROTATED' });
  const cacheOnly = await adapter.searchSchedules(schedQuery, { livePolicy: 'CACHE_ONLY' });
  assert.equal(cacheOnly.status, 'NOT_REQUESTED');
  assert.equal(adapter.getStatus().schedulesIntegration?.connectionState, 'CONFIGURED_UNVERIFIED');

  // In-flight call started under the old config must not verify the new one
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  adapter.configureRuntime({
    fetchImpl: async () => {
      await gate;
      return jsonResponse(validScheduleBody());
    },
  });
  const pending = adapter.searchSchedules(schedQuery);
  await new Promise((r) => setTimeout(r, 5));
  adapter.configureRuntime({ schedulesBaseUrl: 'https://mock.api-portal.hlag.com/v1' });
  release();
  const stale = await pending;
  assert.equal(stale.status, 'ERROR');
  assert.equal(stale.error?.code, 'SCHEDULES_CONFIG_CHANGED_DURING_REQUEST');
  assert.equal(adapter.getStatus().schedulesIntegration?.connectionState, 'CONFIGURED_UNVERIFIED');
  const after = await adapter.searchSchedules(schedQuery, { livePolicy: 'CACHE_ONLY' });
  assert.equal(after.status, 'NOT_REQUESTED', 'stale response must not be cached');

  // Usage is NOT reset by a config change
  assert.ok(adapter.getLiveQuotaUsage().schedules.usedLast24h >= 2);
});

test('S10. Prices cache never outlives offerValidTo; expired LIVE offers are never shown', async () => {
  const soon = new Date(Date.now() + 200).toISOString();
  const body = validOfferBody() as { offers: Array<Record<string, unknown>> };
  const shortLived = { ...body, offers: body.offers.map((o) => ({ ...o, offerValidTo: soon })) };
  let calls = 0;
  const adapter = quotaAdapter(async () => {
    calls += 1;
    return jsonResponse(shortLived);
  });
  adapter.configureRuntime({
    liveQuota: { prices: { dailyLimit: 40, minIntervalMs: 0, cacheTtlMs: 3600_000 } },
  });
  const r1 = await adapter.searchRates(liveRateRequest);
  assert.equal(r1.status, 'SUCCESS');
  assert.equal(r1.freshness?.expiresAt, new Date(Date.parse(soon)).toISOString());
  await new Promise((r) => setTimeout(r, 250));
  const cached = await adapter.searchRates(liveRateRequest, { livePolicy: 'CACHE_ONLY' });
  assert.equal(cached.status, 'NOT_REQUESTED', 'expired offers must not be served from cache');

  // A fresh response containing already-expired offers: they are dropped with a warning
  const r2 = await adapter.searchRates(liveRateRequest);
  assert.equal(r2.items.length, 0);
  assert.match(r2.warnings?.[0] || '', /quá hạn offerValidTo/);
  assert.equal(calls, 2);

  // Quotation creation refuses an expired verified offer and is never cached
  adapter.configureRuntime({ enableLiveQuotations: true });
  const offerId = r1.items[0].id;
  const q = await adapter.createQuotationFromOffer({
    offerId,
    userConfirmed: true,
  });
  assert.equal(q.error?.code, 'QUOTATION_OFFER_EXPIRED');
  assert.equal(calls, 2, 'no POST /quotations may be sent for an expired offer');
});

test('S6. Prices date rules from the OpenAPI spec: 42-day arrival window and +4 day lead time', () => {
  // DEMO preset ETA (2026-12-05) is 46 days after ETD (2026-10-20): Prices gets the 42-day maximum
  const demo = buildInitialPlannerSearchFilters('MOCK');
  const { scheduleQuery, rateRequest } = mapPlannerFiltersToCarrierRequests(demo);
  // The demo window follows the MOCK demo timeline; the 42-day rule is unchanged.
  const shift = demoShiftDaysFor();
  assert.equal(rateRequest.latestArrivalDate, shiftDateText('2026-12-01', shift));
  assert.equal(scheduleQuery.arrivalEndDate, shiftDateText('2026-12-05', shift)); // schedule filter unchanged
  assert.equal(buildAndValidateHapagOfferRequest(rateRequest).valid, true);

  // A shorter user deadline is kept as is
  const short = mapPlannerFiltersToCarrierRequests({ ...demo, latestEta: '2026-11-20' }).rateRequest;
  assert.equal(short.latestArrivalDate, '2026-11-20');

  // LIVE initial departure respects the +4 day lead time
  const live = buildInitialPlannerSearchFilters('LIVE', new Date('2026-11-05T09:00:00Z'));
  assert.equal(live.etdFrom, '2026-11-09');

  // Strict LIVE rejects a departure inside the 4-day window instead of letting HL substitute it
  const tooSoon = buildAndValidateHapagOfferRequest(
    { ...liveRateRequest, earliestDepartureDate: '2026-11-07', customerIdentifier: 'fixture-contact-07@example.test' },
    { strictLiveMode: true, referenceToday: '2026-11-05' }
  );
  assert.equal(tooSoon.valid, false);
  if (!tooSoon.valid) assert.equal(tooSoon.error.code, 'PRICES_DEPARTURE_TOO_SOON');
  const ok = buildAndValidateHapagOfferRequest(
    { ...liveRateRequest, earliestDepartureDate: '2026-11-09', customerIdentifier: 'fixture-contact-07@example.test' },
    { strictLiveMode: true, referenceToday: '2026-11-05' }
  );
  assert.equal(ok.valid, true);
});

test('S7. Architecture boundaries: frontend never imports backend; shared imports nothing app-specific', async () => {
  const { readdirSync, readFileSync, statSync } = await import('node:fs');
  const { join } = await import('node:path');
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const p = join(dir, name);
      return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(p) ? [p] : [];
    });
  const imports = (file: string) =>
    [...readFileSync(file, 'utf8').matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]);

  for (const file of walk('frontend/src')) {
    for (const spec of imports(file)) {
      assert.ok(!spec.includes('backend/'), `${file} imports ${spec}`);
    }
  }
  for (const file of walk('shared')) {
    for (const spec of imports(file)) {
      assert.ok(spec.startsWith('./'), `${file} must only import shared modules, got ${spec}`);
    }
  }
});

test('S11. New Prices fields survive normalization; missing fields are never invented', async () => {
  const body = validOfferBody() as { offers: Array<Record<string, unknown>>; carrierPriceRequestReference?: string };
  const withFlags = {
    ...body,
    offers: body.offers.map((o, i) =>
      i === 0 ? { ...o, isOriginLocationExchangedWithTwinCity: true } : { ...o, offerValidTo: undefined }
    ),
  };
  const adapter = liveAdapter(async () => jsonResponse(withFlags));
  const res = await adapter.searchRates(liveRateRequest);
  assert.equal(res.status, 'SUCCESS');
  const [first, ...rest] = res.items;
  assert.equal(first.isOriginLocationExchangedWithTwinCity, true);
  assert.equal(first.isDestinationLocationExchangedWithTwinCity, undefined);
  assert.equal(first.carrierPriceRequestReference, body.carrierPriceRequestReference);
  assert.ok(getOfferRiskFlags(first).some((f) => f.code === 'TWIN_CITY_ORIGIN'));
  for (const o of rest) {
    assert.equal(o.offerValidTo, undefined);
    assert.equal(getOfferValidity(o).state, 'UNKNOWN');
  }

  // DEMO spot SEA rates carry subjectToGri -> GRI flag; Quick Quotes do not
  const demo = await new HapagLloydCarrierAdapter('MOCK').searchRates({ ...liveRateRequest, earliestDepartureDate: '2026-10-20' });
  const spot = demo.items.find((o) => o.productType === 'QUICK_QUOTES_SPOT');
  const qq = demo.items.find((o) => o.productType === 'QUICK_QUOTES');
  if (spot) assert.ok(getOfferRiskFlags(spot).some((f) => f.code === 'GRI_RISK'));
  if (qq) assert.ok(!getOfferRiskFlags(qq).some((f) => f.code === 'GRI_RISK'));
});

test('S12. Shared insights: validity, deadline timeline, error guidance, dummy vessel, data source label', () => {
  const now = Date.parse('2026-11-05T00:00:00Z');
  assert.equal(getOfferValidity({ offerValidTo: '2026-11-04T23:00:00Z', sourceMode: 'LIVE' }, now).state, 'EXPIRED');
  assert.equal(getOfferValidity({ offerValidTo: '2026-11-05T10:00:00Z', sourceMode: 'LIVE' }, now).state, 'EXPIRING_SOON');
  assert.equal(getOfferValidity({ offerValidTo: '2026-11-09T00:00:00Z', sourceMode: 'LIVE' }, now).state, 'VALID');

  const schedule = getNormalizedDemoSchedules()[0];
  const offer = {
    ...getNormalizedDemoRateOffers()[0],
    cutOffDateTime: '2026-11-07T10:00:00Z',
    verifiedGrossMassDateTime: '2026-11-06T10:00:00Z',
  };
  const timeline = buildDeadlineTimeline(schedule, offer, now);
  const times = timeline.map((e) => Date.parse(e.at.includes('T') ? e.at : e.at.replace(' ', 'T')));
  assert.deepEqual(times, [...times].sort((a, b) => a - b), 'timeline is chronological');
  assert.ok(timeline.some((e) => e.key === 'VGM' && e.sources.includes('Báo giá')));
  assert.ok(timeline.some((e) => e.kind === 'DEPARTURE'));

  // Guidance fixes only edit filters
  const filters = buildInitialPlannerSearchFilters('LIVE', new Date(now));
  // Prices-only lead rule: the fix sets the Prices date, never the user's Schedules date.
  const g = getErrorGuidance('PRICES_DEPARTURE_TOO_SOON', now);
  // The carrier's per-departure DEPARTURE_DATE_TO_EARLY is not the local +4 rule.
  assert.equal(getErrorGuidance('DEPARTURE_DATE_TO_EARLY', now)?.fix, undefined);
  assert.equal(g?.fix?.kind, 'SET_PRICES_DEPARTURE');
  assert.equal(g?.fixLabelVi, 'Dùng 09/11 cho giá');
  const early = { ...filters, etdFrom: '2026-11-06' };
  const fixed = applyGuidanceFix(early, g!.fix!, now);
  assert.equal(fixed.etdFrom, '2026-11-06');
  assert.equal(fixed.pricesEarliestDeparture, '2026-11-09');
  assert.equal(getErrorGuidance('PRICES_HISTORICAL_OR_DEMO_DATE_IN_LIVE')?.fix?.kind, 'SET_DEPARTURE_FROM_TODAY');
  assert.equal(applyGuidanceFix(filters, getErrorGuidance('CAPACITY')!.fix!, now).etdFrom, '2026-11-16');
  assert.equal(applyGuidanceFix(filters, getErrorGuidance('SOC_PROHIBITED_FOR_SPOT')!.fix!).quoteProductFilter, 'QUICK_QUOTES');
  assert.equal(getErrorGuidance('SCHEDULES_LOCAL_MIN_INTERVAL_GUARD')?.fix, undefined);
  assert.equal(getErrorGuidance('SOMETHING_UNKNOWN'), undefined);

  assert.equal(getDummyVesselFlag(true)?.code, 'DUMMY_VESSEL');
  assert.equal(getDummyVesselFlag(false), null);

  // Carrier ISO timestamps keep provider wall-clock time and zone
  assert.equal(formatViDateTime('2026-11-12T23:59:59.000Z'), '12/11/2026 · 23:59 UTC');
  assert.equal(formatViDateTime('2026-11-07T10:00:00+07:00'), '07/11/2026 · 10:00 +07:00');
  assert.equal(formatViDateTime('2026-10-25 14:30'), '25/10/2026 · 14:30');

  assert.equal(describeDataSource('MOCK').labelVi, 'DEMO');
  assert.match(describeDataSource('LIVE', { origin: 'CACHE', fetchedAt: '2026-11-04T22:00:00Z' }, now).labelVi, /đã lưu 2 giờ trước/);
  assert.match(describeDataSource('LIVE', { origin: 'NOT_REQUESTED' }).labelVi, /chưa tra cứu/);
});

test('S13. P2 shared logic: AI-extracted cargo confirmation, recommendation and customer quote draft', () => {
  // Email parsing (previously the "2x40HC (2 containers)" quantity was always lost)
  assert.equal(parseExtractedQuantity('2x40HC (2 containers)'), 2);
  assert.equal(parseExtractedQuantity('3'), 3);
  assert.equal(parseExtractedQuantity('Not provided'), undefined);
  assert.equal(parseEmailCargoWeightKg('Gross weight 18,500 kg per box'), 18500);
  assert.equal(parseEmailCargoWeightKg('khoảng 12.5 tấn'), 12500);
  assert.equal(parseEmailCargoWeightKg('2x40HC, no weight given'), undefined);

  // AI-extracted values reuse the confirmation mechanism: shown, never sent to LIVE until confirmed
  const base = buildInitialPlannerSearchFilters('LIVE');
  const ai = markUnconfirmedCargo(
    { ...base, containerQuantity: 3, cargoGrossWeightKg: 12500 },
    ['containerQuantity', 'cargoGrossWeightKg'],
    'AI_EMAIL'
  );
  const strictAi = mapPlannerFiltersToCarrierRequests(ai, { strictLivePrices: true }).rateRequest;
  assert.equal(strictAi.quantity, undefined);
  assert.equal(strictAi.cargoGrossWeight, undefined);
  // LIVE switch strips DEMO presets but keeps AI values for confirmation
  const mixed = markUnconfirmedCargo(ai, ['containerQuantity'], 'DEMO_PRESET');
  assert.equal(stripUnconfirmedDemoCargo(mixed).containerQuantity, undefined);
  assert.equal(stripUnconfirmedDemoCargo(ai).cargoGrossWeightKg, 12500);
  const confirmed = confirmPlannerCargoField(ai, 'containerQuantity', 3);
  assert.equal(mapPlannerFiltersToCarrierRequests(confirmed, { strictLivePrices: true }).rateRequest.quantity, 3);

  // Recommendation: numbers come only from computed data
  const demoFilters = buildInitialPlannerSearchFilters('MOCK');
  const schedules = getNormalizedDemoSchedules().filter(
    (s) => s.pol.unlocode === 'VNHPH' && s.pod.unlocode === 'DEHAM'
  );
  const offers = getNormalizedDemoRateOffers();
  const intel = computeRouteIntelligence(schedules, demoFilters, offers);
  const match = (s: ScheduleOption) =>
    matchApplicableRateForSchedule(s, { equipmentType: '40HC', containerQuantity: 2 }, offers);
  const rec = buildRouteRecommendation(intel, match);
  assert.ok(rec);
  if (rec?.rate) {
    assert.ok(rec.headlineVi.includes(rec.rate.unitPrice.toLocaleString('en-US')));
    assert.ok(rec.headlineVi.includes(String(rec.schedule.transitDays)));
  }

  // Customer quote: sell = carrier + markup; DEMO / GRI warnings; both languages
  const withRate = schedules.map((s) => ({ s, r: match(s) })).find((x) => x.r);
  assert.ok(withRate?.r);
  const vi = buildCustomerQuoteDraft({
    schedule: withRate!.s,
    rate: withRate!.r!,
    markupPerContainer: 75,
    lang: 'vi',
    customerName: 'Example Shipper 06',
    formatDate: (v) => v,
  });
  assert.equal(vi.sellUnitPrice, withRate!.r!.unitPrice + 75);
  assert.equal(vi.sellTotal, (withRate!.r!.unitPrice + 75) * withRate!.r!.quantity);
  assert.match(vi.body, /Kính gửi Example Shipper 06/);
  assert.ok(vi.warningsVi.some((w) => /DEMO/.test(w)));
  const en = buildCustomerQuoteDraft({
    schedule: withRate!.s,
    rate: withRate!.r!,
    markupPerContainer: -10,
    lang: 'en',
    formatDate: (v) => v,
  });
  assert.equal(en.sellUnitPrice, withRate!.r!.unitPrice, 'negative markup is ignored');
  assert.match(en.body, /^Dear Customer,/);
});
