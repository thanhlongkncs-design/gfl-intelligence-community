/** Priority 2 — quota allocation, grouped schedule monitoring, Next-Page-Cursor pagination. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileUsageStore, LiveRequestGuard } from '../backend/carriers/liveRequestGuard.ts';
import { getNormalizedDemoSchedules, HapagLloydCarrierAdapter } from './fixtures/carriers.ts';
import { buildMockDcsaVesselScheduleFixtures } from './fixtures/schedules.ts';
import { normalizeHapagVesselScheduleResponse } from '../backend/carriers/hapagLloydScheduleAdapter.ts';
import { detectScheduleChange, getMotherServiceCode, groupByServiceCode } from '../shared/scheduleMonitoring.ts';

test('M1. Quota allocation: monitoring share, manual share, reserve only for explicit refresh; persisted per purpose', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gfl-alloc-'));
  try {
    let now = 1_000_000;
    const file = join(dir, 'q.json');
    const g = new LiveRequestGuard('SCHEDULES', () => now);
    g.configure({ dailyLimit: 5, minIntervalMs: 0, cacheTtlMs: 0, allocation: { monitoring: 2, reserve: 1 } });
    g.useStore(new FileUsageStore(file));
    const call = async () => ({ ok: true });
    const tick = () => (now += 1000);

    assert.ok((await g.run('m1', call, { purpose: 'MONITORING' })).ok); tick();
    assert.ok((await g.run('m2', call, { purpose: 'MONITORING' })).ok); tick();
    const m3 = await g.run('m3', call, { purpose: 'MONITORING' });
    assert.equal(m3.ok, false);
    if (!m3.ok) assert.equal(m3.reason, 'ALLOCATION');

    // manual share = 5 - 2 - 1 = 2
    assert.ok((await g.run('a', call, {})).ok); tick();
    assert.ok((await g.run('b', call, {})).ok); tick();
    const c = await g.run('c', call, {});
    assert.equal(c.ok, false);
    if (!c.ok) assert.equal(c.reason, 'ALLOCATION');
    // explicit refresh may use the reserve
    assert.ok((await g.run('c', call, { policy: 'REFRESH' })).ok); tick();
    // now the whole daily limit is used
    const d = await g.run('d', call, { policy: 'REFRESH' });
    assert.equal(d.ok, false);
    if (!d.ok) assert.equal(d.reason, 'DAILY_LIMIT');

    const usage = g.getUsage();
    assert.deepEqual(usage.usedByPurpose, { manual: 3, monitoring: 2 });
    assert.deepEqual(usage.allocation, { manual: 2, monitoring: 2, reserve: 1 });

    // Restart: counters per purpose survive; raising limits keeps them
    const g2 = new LiveRequestGuard('SCHEDULES', () => now);
    g2.configure({ dailyLimit: 40, minIntervalMs: 0, cacheTtlMs: 0, allocation: { monitoring: 10, reserve: 5 } });
    g2.useStore(new FileUsageStore(file));
    assert.deepEqual(g2.getUsage().usedByPurpose, { manual: 3, monitoring: 2 });
    assert.equal(g2.getUsage().remainingLast24h, 35);
    // Without allocation everything shares the limit
    g2.configure({ dailyLimit: 40, minIntervalMs: 0, cacheTtlMs: 0 });
    assert.equal(g2.getUsage().allocation, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M2. Monitoring groups by carrierServiceCode and detects provider-published changes only', () => {
  const demo = getNormalizedDemoSchedules();
  const madrid = demo.find((s) => s.motherVessel === 'EXAMPLE VOYAGER AK')!;
  assert.equal(getMotherServiceCode(madrid), 'FE3');

  const items = [
    { recordId: 'R1', carrierCode: 'HLCU', carrierServiceCode: 'FE3', vesselName: 'EXAMPLE VOYAGER AK', polCode: 'VNHPH', podCode: 'DEHAM', baselineEta: '2026-11-25 15:00' },
    { recordId: 'R2', carrierCode: 'HLCU', carrierServiceCode: 'fe3', vesselName: 'EXAMPLE VOYAGER AJ', polCode: 'VNHPH', podCode: 'DEHAM', baselineEta: '2026-12-04 15:00' },
    { recordId: 'R3', carrierCode: 'HLCU', carrierServiceCode: 'FE3', vesselName: 'EXAMPLE VOYAGER AH', polCode: 'VNSGN', podCode: 'NLRTM', baselineEta: '2026-11-26 10:00' },
    { recordId: 'R4', carrierCode: 'MAEU', vesselName: 'X', polCode: 'VNHPH', podCode: 'DEHAM' },
    { recordId: 'R5', carrierCode: 'HLCU', vesselName: 'Y', polCode: 'VNHPH', podCode: 'DEHAM' },
  ];
  const { groups, unsupported } = groupByServiceCode(items);
  assert.equal(groups.size, 1, 'one API call covers every FE3 itinerary');
  assert.equal(groups.get('HLCU|FE3')?.length, 3);
  assert.deepEqual(unsupported.map((u) => u.item.recordId), ['R4', 'R5']);

  const { vesselSchedules } = normalizeHapagVesselScheduleResponse(buildMockDcsaVesselScheduleFixtures(), 'MOCK');
  const [r1, r2, r3] = groups.get('HLCU|FE3')!.map((it) => detectScheduleChange(it, vesselSchedules));
  // Fixture time is PLN (planned): a schedule revision, not a delay alert
  assert.equal(r1.status, 'SCHEDULE_CHANGED');
  assert.equal(r1.etaShiftHours, 48);
  assert.match(r1.summaryVi, /muộn hơn 2 ngày/);
  assert.equal(r2.status, 'NOT_IN_SERVICE_SCHEDULE');
  assert.equal(r3.status, 'ON_SCHEDULE'); // within the 6 h tolerance
  for (const r of [r1, r2, r3]) assert.doesNotMatch(r.summaryVi, /container/i, 'never implies container tracking');
});

test('M3. LIVE vessel schedules expose Next-Page-Cursor; the next page is a separate, quota-counted request', async () => {
  const urls: string[] = [];
  const page = (cursor: string | null) =>
    new Response(JSON.stringify(buildMockDcsaVesselScheduleFixtures()), {
      status: 200,
      headers: { 'Content-Type': 'application/json', ...(cursor ? { 'Next-Page-Cursor': cursor } : {}) },
    });
  const adapter = new HapagLloydCarrierAdapter({
    schedulesMode: 'LIVE',
    pricesMode: 'MOCK',
    clientId: 'ID',
    clientSecret: 'SECRET',
    fetchImpl: (async (input: string | URL) => {
      urls.push(String(input));
      return page(String(input).includes('cursor=') ? null : 'PAGE2');
    }) as typeof fetch,
    liveQuota: { schedules: { dailyLimit: 40, minIntervalMs: 0, cacheTtlMs: 3600_000 } },
  });
  const first = await adapter.searchVesselSchedules({ carrierServiceCode: 'FE3' });
  assert.equal(first.nextPageCursor, 'PAGE2');
  const second = await adapter.searchVesselSchedules({ carrierServiceCode: 'FE3', cursor: 'PAGE2' });
  assert.equal(second.nextPageCursor, undefined);
  assert.equal(urls.length, 2);
  assert.match(urls[1], /cursor=PAGE2/);
  assert.equal(adapter.getLiveQuotaUsage().schedules.usedLast24h, 2);

  // Monitoring purpose is counted separately
  await adapter.searchVesselSchedules({ carrierServiceCode: 'AFN' }, { purpose: 'MONITORING' });
  assert.deepEqual(adapter.getLiveQuotaUsage().schedules.usedByPurpose, { manual: 2, monitoring: 1 });
});
