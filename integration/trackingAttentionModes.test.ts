/**
 * Stored "needs attention" facts are kept per tracking mode, but references are shared by
 * every mode: changing them must re-derive the fact of each mode that holds evidence, not
 * only the mode of the adapter that handled the request. Stored evidence only; the
 * adapters here would fail the test if they were asked to reach a carrier.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import express from 'express';
import { createServer } from 'node:http';
import { openDatabase, migrate } from '../backend/db.ts';
import { backfillTrackingAttention, readShipmentTracking, refreshShipmentTracking, trackingRouter } from '../backend/tracking.ts';
import { listShipmentIndex } from '../backend/shipping.ts';
import { HapagLloydTrackingAdapter } from '../backend/carriers/hapagLloydTrackingAdapter.ts';
import { ApiError } from '../backend/operations.ts';
import { normalizeTrackingEvents, trackingMovements, type TrackingMode } from '../shared/tracking.ts';

const raw = JSON.parse(
  await readFile(new URL('../tests/fixtures/synthetic-carrier/track-trace-booking.json', import.meta.url), 'utf8'),
);

test('reference changes re-derive the stored attention fact of every mode that has evidence', async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  assert.ok(url && new URL(url).pathname.endsWith('_test'));
  Object.assign(process.env, { GFL_DATA_MODE: 'LIVE', NODE_ENV: 'test' });
  const pool = openDatabase(url);
  t.after(() => pool.end());
  await pool.query('DROP SCHEMA public CASCADE;CREATE SCHEMA public');
  await migrate(pool);
  const staffId = randomUUID();
  await pool.query("INSERT INTO gfl_users(id,email,password_hash) VALUES($1,'modes@gfl.test','x')", [staffId]);

  let carrierCalls = 0;
  const adapters: Record<TrackingMode, HapagLloydTrackingAdapter> = {
    MOCK: new HapagLloydTrackingAdapter({ mode: 'MOCK', mockEvents: [] }),
    LIVE: new HapagLloydTrackingAdapter({
      mode: 'LIVE',
      clientId: 'synthetic',
      clientSecret: 'synthetic',
      fetchImpl: async () => {
        carrierCalls++;
        throw new Error('no carrier call is allowed');
      },
    }),
  };
  let active: TrackingMode = 'MOCK';
  const app = express();
  app.use(express.json());
  app.use((_req, res, next) => ((res.locals.staff = { id: staffId }), next()));
  app.use('/api', trackingRouter(pool, () => adapters[active]));
  app.use((err: any, _req: any, res: any, _next: any) =>
    res.status(err instanceof ApiError ? err.status : err.name === 'ZodError' ? 422 : 500).json({ error: err.message }),
  );
  const server = createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const base = `http://127.0.0.1:${(server.address() as any).port}/api`;
  const putReferences = async (id: string, version: number, references: unknown[], mode: TrackingMode) => {
    active = mode;
    const r = await fetch(`${base}/shipments/${id}/tracking/references`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version, references }),
    });
    return { status: r.status, data: await r.json() };
  };

  const stamp = new Date().toISOString();
  const customer = { LIVE: randomUUID(), TEST: randomUUID() };
  await pool.query("INSERT INTO gfl_customers(id,name,data_kind) VALUES($1,'Live customer','LIVE'),($2,'Test customer','TEST')", [
    customer.LIVE,
    customer.TEST,
  ]);

  /** A shipment holding stored evidence in BOTH modes; only `planMode` evidence matches its saved plan. */
  const seed = async (kind: 'LIVE' | 'TEST', planMode: TrackingMode, modes: TrackingMode[]) => {
    const id = randomUUID();
    const reference = { carrierCode: 'HLCU', kind: 'BOOKING', value: `MODE${id.slice(0, 8).toUpperCase()}` };
    const eventsOf = async (mode: TrackingMode) =>
      (await normalizeTrackingEvents(raw, mode, stamp)).map((e) => ({
        ...e,
        documentReferences: e.documentReferences.map((d) =>
          d.documentReferenceType === 'BKG' ? { ...d, documentReferenceValue: reference.value } : d,
        ),
      }));
    const planEvents = await eventsOf(planMode);
    const baseline = {
      source: 'ISSUED_QUOTE_SNAPSHOT',
      recordedAt: stamp,
      legs: trackingMovements(planEvents).map((m, index) => ({
        index, carrierCode: m.carrierCode, sourceMode: m.sourceMode, pol: m.pol, pod: m.pod, vesselName: m.vesselName,
        vesselImo: m.vesselImo, exportVoyage: m.exportVoyage, etd: m.etd,
        // The planned arrival is 48 h earlier than the carrier's: DELAYED, derived from evidence only.
        eta: index === 1 ? new Date(Date.parse(m.eta!) - 48 * 3600e3).toISOString() : m.eta,
      })),
      cutoffs: [],
    };
    await pool.query(
      "INSERT INTO gfl_shipments(id,customer_id,reference,pol_code,pod_code,status,data_kind,tracking_references,tracking_baseline,tracking_baseline_captured) VALUES($1,$2,$3,'VNHPH','SAJED','BOOKED',$4,$5,$6,true)",
      [id, customer[kind], `MODES-${kind}-${planMode}`, kind, JSON.stringify([reference]), JSON.stringify(baseline)],
    );
    for (const mode of modes)
      await pool.query(
        "INSERT INTO gfl_tracking_refreshes(shipment_id,data_kind,source_mode,reference,full_refresh,received_at,http_status,config_fingerprint,current_events,schedule_estimates,outcome,evidence_observed_at) VALUES($1,$2,$3,$4,true,$5,200,'seed',$6,'[]','COMPLETE',$5)",
        [id, kind, mode, JSON.stringify(reference), stamp, JSON.stringify(await eventsOf(mode))],
      );
    return id;
  };
  const card = async (id: string, mode: TrackingMode, kind: 'LIVE' | 'TEST') =>
    (await readShipmentTracking(pool, id, mode, kind)).situation.exceptions as string[];
  const flagged = async (id: string, mode: TrackingMode) =>
    (await listShipmentIndex(pool, { attention: '1', q: 'MODES-', limit: '30' }, mode)).items.some((i) => i.id === id);
  const stored = async (id: string) =>
    (await pool.query('SELECT source_mode,exceptions FROM gfl_shipment_tracking_attention WHERE shipment_id=$1 ORDER BY source_mode', [id])).rows;
  const version = async (id: string) => (await pool.query('SELECT version FROM gfl_shipments WHERE id=$1', [id])).rows[0].version;

  // ---- LIVE-data shipments: the exception lives in one mode, the request is handled by the other ----
  for (const [planMode, handledBy] of [['LIVE', 'MOCK'], ['MOCK', 'LIVE']] as const) {
    const id = await seed('LIVE', planMode, ['MOCK', 'LIVE']);
    assert.ok(await backfillTrackingAttention(pool), 'catch-up derives both modes');
    assert.deepEqual((await stored(id)).map((r) => r.source_mode), ['LIVE', 'MOCK']);
    assert.ok((await card(id, planMode, 'LIVE')).includes('DELAYED:LEG_2'), `${planMode} card shows the delay`);
    assert.equal(await flagged(id, planMode), true);
    assert.equal(await flagged(id, handledBy), false, 'the other mode has no plan-matching evidence');

    // A refused write (stale version) changes nothing: attention facts stay with the old references.
    const before = await stored(id);
    assert.equal((await putReferences(id, (await version(id)) + 1, [], handledBy)).status, 409);
    assert.deepEqual(await stored(id), before, 'a rolled-back reference change leaves the stored facts alone');

    assert.equal((await putReferences(id, await version(id), [], handledBy)).status, 200);
    assert.deepEqual(await card(id, planMode, 'LIVE'), [], `${planMode} card clears once the evidence is unattached`);
    assert.equal(
      await flagged(id, planMode),
      false,
      `${planMode}-mode filter must follow: references changed while the ${handledBy} adapter handled the request`,
    );
    assert.deepEqual(
      (await stored(id)).map((r) => [r.source_mode, r.exceptions]),
      [['LIVE', []], ['MOCK', []]],
      'every mode that holds evidence was re-derived',
    );
  }
  assert.equal(carrierCalls, 0, 'reference changes only read stored evidence');

  // ---- TEST/LIVE isolation: a TEST shipment can only hold MOCK facts, whatever adapter mode is configured ----
  process.env.GFL_DATA_MODE = 'TEST';
  const testShipment = await seed('TEST', 'MOCK', ['MOCK']);
  await backfillTrackingAttention(pool);
  assert.deepEqual((await stored(testShipment)).map((r) => r.source_mode), ['MOCK']);
  const attached = await putReferences(testShipment, await version(testShipment), [], 'LIVE');
  assert.equal(attached.status, 200, JSON.stringify(attached.data));
  assert.deepEqual((await stored(testShipment)).map((r) => [r.source_mode, r.exceptions]), [['MOCK', []]]);
  assert.equal((await pool.query("SELECT count(*) FROM gfl_shipment_tracking_attention WHERE data_kind='TEST' AND source_mode='LIVE'")).rows[0].count, '0');
  // The data kind in force decides what a request can reach.
  process.env.GFL_DATA_MODE = 'LIVE';
  const hidden = await putReferences(testShipment, await version(testShipment), [], 'MOCK');
  assert.equal(hidden.status, 404);
  assert.equal(carrierCalls, 0);

  // ---- the saved plan is captured once, by the first accepted refresh of ANY mode ----
  // A mode that already holds stored facts (here: failed refresh history only) must be
  // re-derived when another mode's accepted refresh captures a plan with a past-due cutoff.
  process.env.GFL_DATA_MODE = 'LIVE';
  for (const failedFor of ['attached', 'detached'] as const) {
    const id = randomUUID();
    const reference = { carrierCode: 'HLCU', kind: 'BOOKING', value: `CAP${id.slice(0, 8).toUpperCase()}` };
    const earlier = { carrierCode: 'HLCU', kind: 'BOOKING', value: `OLD${id.slice(0, 8).toUpperCase()}` };
    const planEvents = await normalizeTrackingEvents(raw, 'MOCK', stamp);
    const plan = {
      carrierCode: 'HLCU',
      sourceMode: 'MOCK',
      legs: trackingMovements(planEvents).map((m) => ({
        polCode: m.pol, podCode: m.pod, vesselName: m.vesselName, imoNumber: m.vesselImo, voyageNumber: m.exportVoyage,
        etd: m.etd, eta: m.eta,
      })),
      // Past due, so it becomes CUTOFF_UNVERIFIED as soon as a plan is known.
      cutOffs: [{ code: 'FCL', timestamp: new Date(Date.now() - 48 * 3600e3).toISOString() }],
    };
    await pool.query(
      "INSERT INTO gfl_shipments(id,customer_id,reference,pol_code,pod_code,status,data_kind,tracking_references) VALUES($1,$2,$3,'VNHPH','SAJED','BOOKED','LIVE',$4)",
      [id, customer.LIVE, `MODES-CAPTURE-${failedFor}`, JSON.stringify([reference])],
    );
    await pool.query(
      "INSERT INTO gfl_monitors(id,shipment_id,baseline,data_kind,source,target_kind,customer_id,legacy_snapshot) VALUES($1,$2,'{}','LIVE','STAFF_INPUT','SHIPMENT',$3,$4)",
      [randomUUID(), id, customer.LIVE, JSON.stringify({ schedule: plan })],
    );
    // LIVE mode: failed refresh history only, no plan yet. (For "detached" the failed attempt was
    // for a reference that is no longer attached, so nothing else marks the shipment.)
    await pool.query(
      "INSERT INTO gfl_tracking_refreshes(shipment_id,data_kind,source_mode,reference,full_refresh,received_at,http_status,config_fingerprint,current_events,schedule_estimates,outcome,message) VALUES($1,'LIVE','LIVE',$2,true,$3,503,'seed','[]','[]','FAILED','seeded failure')",
      [id, JSON.stringify(failedFor === 'attached' ? reference : earlier), stamp],
    );
    await backfillTrackingAttention(pool);
    const liveFact = async () =>
      (await pool.query("SELECT exceptions FROM gfl_shipment_tracking_attention WHERE shipment_id=$1 AND source_mode='LIVE'", [id])).rows[0]
        ?.exceptions as string[];
    assert.deepEqual(await liveFact(), [], `${failedFor}: no plan yet, so no evidence-derived exception`);
    assert.ok(!(await card(id, 'LIVE', 'LIVE')).some((e) => e.startsWith('CUTOFF_UNVERIFIED')));

    // The first accepted refresh (MOCK adapter, stored MOCK events) captures the plan.
    const mockEvents = JSON.parse(JSON.stringify(raw).replaceAll('97000003', reference.value));
    await refreshShipmentTracking(pool, id, staffId, new HapagLloydTrackingAdapter({ mode: 'MOCK', mockEvents }));
    const captured = (await pool.query('SELECT tracking_baseline,tracking_baseline_captured FROM gfl_shipments WHERE id=$1', [id])).rows[0];
    assert.equal(captured.tracking_baseline_captured, true);
    assert.equal(captured.tracking_baseline.cutoffs.length, 1, 'the plan with its cutoff was captured by this refresh');

    const cardNow = await card(id, 'LIVE', 'LIVE');
    assert.ok(cardNow.includes('CUTOFF_UNVERIFIED:FCL'), `${failedFor}: the LIVE-mode card now shows the unverified cutoff`);
    assert.ok((await liveFact()).includes('CUTOFF_UNVERIFIED:FCL'), `${failedFor}: and the stored LIVE fact must follow the captured plan`);
    assert.equal(await flagged(id, 'LIVE'), true, `${failedFor}: LIVE-mode filter agrees with the card`);
    assert.equal(await flagged(id, 'MOCK'), true, 'MOCK mode (the refreshing mode) agrees as well');
    assert.deepEqual(
      (await stored(id)).map((r) => r.source_mode),
      ['LIVE', 'MOCK'],
    );
  }
  assert.equal(carrierCalls, 0);
});
