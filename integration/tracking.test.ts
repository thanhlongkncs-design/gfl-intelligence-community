import { carrierIntegrationSettings } from '../backend/carrierSettings.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, cp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import express from 'express';
import bcrypt from 'bcryptjs';
import { openDatabase, migrate } from '../backend/db.ts';
import { authentication } from '../backend/auth.ts';
import {
  trackingRouter,
  refreshShipmentTracking,
  readShipmentTracking,
} from '../backend/tracking.ts';
import { createShipment } from '../backend/shipping.ts';
import { HapagLloydTrackingAdapter } from '../backend/carriers/hapagLloydTrackingAdapter.ts';
import { HapagLloydCarrierAdapter } from '../backend/carriers/hapagLloydCarrierAdapter.ts';
import {
  normalizeTrackingEvents,
  trackingMovements,
} from '../shared/tracking.ts';
import { PostgresQuotaStore } from '../backend/carriers/postgresQuota.ts';
import { ApiError } from '../backend/operations.ts';
import { resolveOperationalContext } from '../backend/operationalCopilot.ts';
import { resetTestData, seedTestData } from '../backend/dbCommand.ts';

const raw = JSON.parse(
  await readFile(
    new URL(
      '../tests/fixtures/synthetic-carrier/track-trace-booking.json',
      import.meta.url,
    ),
    'utf8',
  ),
);
const ref = {
  carrierCode: 'HLCU',
  kind: 'BOOKING',
  value: '97000003',
} as const;

test('B4a PostgreSQL tracking: migration, append-only evidence, manual routes, source and quota boundaries', async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  assert.ok(url && new URL(url).pathname.endsWith('_test'));
  Object.assign(process.env, {
    GFL_DATA_MODE: 'TEST',
    NODE_ENV: 'test',
    SESSION_SECRET: 'tracking-synthetic-session-secret-not-for-deployment',
    APP_ORIGIN: 'http://127.0.0.1:3133',
    HAPAG_LLOYD_TRACKING_MODE: 'MOCK',
  });
  const pool = openDatabase(url);
  t.after(() => pool.end());
  await pool.query('DROP SCHEMA public CASCADE;CREATE SCHEMA public');
  const dir = await mkdtemp(path.join(tmpdir(), 'gfl-tracking-migrations-'));
  try {
    for (const f of await readdir('backend/migrations'))
      if (f < '009')
        await cp(path.join('backend/migrations', f), path.join(dir, f));
    await migrate(pool, pathToFileURL(dir + '/'));
    assert.equal(
      (
        await pool.query(
          "SELECT count(*) FROM information_schema.tables WHERE table_name='gfl_tracking_events'",
        )
      ).rows[0].count,
      '0',
    );
    // Exercise 009 -> 010 against existing immutable evidence, including a
    // legacy ambiguous 404 that used to erase full membership.
    await cp(
      'backend/migrations/009_tracking_events.sql',
      path.join(dir, '009_tracking_events.sql'),
    );
    await migrate(pool, pathToFileURL(dir + '/'));
    const legacyCustomer = randomUUID(),
      legacyShipment = randomUUID();
    const legacyRef = { ...ref, value: 'LEGACY-REVIEW' };
    const [legacyEvent] = await normalizeTrackingEvents(
      [
        {
          ...raw[2],
          documentReferences: [
            {
              documentReferenceType: 'BKG',
              documentReferenceValue: legacyRef.value,
            },
          ],
        },
      ],
      'MOCK',
      '2026-11-12T00:00:00Z',
    );
    await pool.query(
      "INSERT INTO gfl_customers(id,name,data_kind) VALUES($1,'Legacy tracking review','TEST')",
      [legacyCustomer],
    );
    await pool.query(
      "INSERT INTO gfl_shipments(id,customer_id,reference,pol_code,pod_code,data_kind,tracking_references) VALUES($1,$2,'Legacy review','VNHPH','SAJED','TEST',$3)",
      [legacyShipment, legacyCustomer, JSON.stringify([legacyRef])],
    );
    await pool.query(
      "INSERT INTO gfl_tracking_events(shipment_id,data_kind,source_mode,carrier_code,identity_key,provider_event_id,content_hash,milestone_key,classifier,event_time,event_offset,event_created_at,received_at,normalized,raw_payload) VALUES($1,'TEST','MOCK','HLCU',$2,$3,$4,$5,'ACT',$6,$7,$8,$9,$10,$11)",
      [
        legacyShipment,
        legacyEvent.identity,
        legacyEvent.providerEventId,
        legacyEvent.contentHash,
        legacyEvent.milestoneKey,
        legacyEvent.eventTime,
        legacyEvent.offset,
        legacyEvent.createdAt,
        legacyEvent.receivedAt,
        legacyEvent,
        legacyEvent.raw,
      ],
    );
    for (const [status, events, time] of [
      [200, [legacyEvent], '2026-11-12T00:00:00Z'],
      [404, [], '2026-11-12T01:00:00Z'],
    ] as const)
      await pool.query(
        "INSERT INTO gfl_tracking_refreshes(shipment_id,data_kind,source_mode,reference,full_refresh,received_at,http_status,config_fingerprint,current_events) VALUES($1,'TEST','MOCK',$2,true,$3,$4,'legacy-review',$5)",
        [legacyShipment, legacyRef, time, status, JSON.stringify(events)],
      );
    await migrate(pool);
    await migrate(pool);
    const legacy = await readShipmentTracking(pool, legacyShipment, 'MOCK');
    assert.equal(legacy.currentEvents.length, 1);
    assert.equal(legacy.referenceEvidence[0].outcome, 'NO_NEW_DATA');
    assert.equal(
      legacy.referenceEvidence[0].observedAt,
      '2026-11-12T00:00:00.000Z',
    );
    await assert.rejects(
      pool.query(
        'UPDATE gfl_tracking_events SET raw_payload=$1 WHERE shipment_id=$2',
        [{}, legacyShipment],
      ),
      /immutable/,
    );
    process.env.GFL_ALLOW_TEST_RESET = 'true';
    await resetTestData(pool);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const staffId = randomUUID(),
    customerId = randomUUID();
  await pool.query(
    'INSERT INTO gfl_users(id,email,password_hash) VALUES($1,$2,$3)',
    [
      staffId,
      'tracking@gfl.test',
      await bcrypt.hash('synthetic-tracking-password', 10),
    ],
  );
  await pool.query(
    "INSERT INTO gfl_customers(id,name,data_kind) VALUES($1,'Tracking synthetic customer','TEST')",
    [customerId],
  );
  const shipment = await createShipment(
    pool,
    {
      customerId,
      reference: 'Synthetic tracking acceptance',
      bookingReference: ref.value,
      quoteRevisionId: null,
      polCode: 'VNHPH',
      podCode: 'SAJED',
      cargo: '',
    },
    staffId,
  );
  let fixture = structuredClone(raw),
    calls = 0;
  let overriddenAdapter: HapagLloydTrackingAdapter | undefined;
  const mock = () =>
    overriddenAdapter ||
    new HapagLloydTrackingAdapter({ mode: 'MOCK', mockEvents: fixture });
  const app = express();
  app.use(express.json());
  const auth = authentication(pool);
  app.use('/api', auth.middleware);
  app.use('/api/auth', auth.router);
  app.use('/api', auth.requireStaff, auth.protectWrites);
  app.use('/api', trackingRouter(pool, mock));
  app.use((err: any, _req: any, res: any, _next: any) =>
    res
      .status(
        err instanceof ApiError
          ? err.status
          : err.name === 'ZodError'
            ? 422
            : 500,
      )
      .json({ error: err.message }),
  );
  const server = createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await auth.close();
  });
  const base = `http://127.0.0.1:${(server.address() as any).port}/api`;
  let cookie = '',
    csrf = '';
  const request = async (
    p: string,
    method = 'GET',
    body?: unknown,
    protect = true,
  ) => {
    const r = await fetch(base + p, {
      method,
      headers: {
        Cookie: cookie,
        Origin: process.env.APP_ORIGIN!,
        'Content-Type': 'application/json',
        ...(protect ? { 'X-CSRF-Token': csrf } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (r.headers.get('set-cookie'))
      cookie = r.headers.get('set-cookie')!.split(';')[0];
    const data = await r.json();
    if (data.csrfToken) csrf = data.csrfToken;
    return { status: r.status, data };
  };
  const route = `/shipments/${shipment.id}/tracking`;
  assert.equal((await request(route)).status, 401);
  await request('/auth/session');
  assert.equal(
    (
      await request('/auth/login', 'POST', {
        email: 'tracking@gfl.test',
        password: 'synthetic-tracking-password',
      })
    ).status,
    200,
  );
  assert.equal(
    (await request(route + '/refresh', 'POST', {}, false)).status,
    403,
  );
  assert.equal((await request(route + '/refresh', 'POST', {})).status, 422);
  assert.equal(
    (
      await request(route + '/references', 'PUT', {
        version: 1,
        references: [
          ref,
          { carrierCode: 'HLCU', kind: 'EQUIPMENT', value: 'EXREF000013' },
        ],
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await request(route + '/references', 'PUT', {
        version: 1,
        references: [ref],
      })
    ).status,
    409,
  );
  assert.equal(
    (await request(route)).data.situation.evidenceLevel,
    'PIC_ENTERED',
  );
  const first = await request(route + '/refresh', 'POST', { full: true });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.history.length, 13);
  assert.equal(first.data.situation.evidenceLevel, 'CARRIER_HAS_DATA');
  assert.equal(first.data.cost.tracking, 0);
  // B4b list summaries: the same server situation, read-only, data-kind scoped.
  {
    const refreshCount = async () =>
      Number((await pool.query('SELECT count(*) FROM gfl_tracking_refreshes')).rows[0].count);
    const before = await refreshCount();
    const liveCustomer = randomUUID();
    await pool.query("INSERT INTO gfl_customers(id,name,data_kind) VALUES($1,'LIVE isolated','LIVE')", [liveCustomer]);
    const liveShipment = randomUUID();
    await pool.query(
      "INSERT INTO gfl_shipments(id,customer_id,reference,pol_code,pod_code,data_kind) VALUES($1,$2,'LIVE isolated','VNHPH','DEHAM','LIVE')",
      [liveShipment, liveCustomer],
    );
    const list = await request(`/shipments/tracking/situations?ids=${shipment.id}`);
    assert.equal(list.status, 200);
    assert.deepEqual(Object.keys(list.data), [shipment.id], 'exactly the requested ids');
    assert.equal(
      (await request(`/shipments/tracking/situations?ids=${shipment.id},${liveShipment}`)).status,
      404,
      'an id of another data kind is never readable, even beside a valid one',
    );
    const detail = (await request(route)).data.situation;
    const summary = list.data[shipment.id].situation;
    for (const key of ['evidenceLevel', 'currentLocation', 'bestEta', 'exceptions', 'freshness', 'currentLeg'])
      assert.deepEqual(summary[key], detail[key], key);
    assert.equal(await refreshCount(), before, 'listing never refreshes or calls a carrier');
    await pool.query('DELETE FROM gfl_shipments WHERE id=$1', [liveShipment]);
  }
  // B4b: a failed refresh stores its outcome; detail and list show the same
  // uncertainty, earlier evidence is kept, and a later success clears it.
  {
    const eventsBefore = (await request(route)).data.currentEvents.length;
    overriddenAdapter = new HapagLloydTrackingAdapter({ mode: 'MOCK', mockEvents: [{ malformed: true }] });
    const failed = await request(route + '/refresh', 'POST', {});
    overriddenAdapter = undefined;
    assert.equal(failed.status, 502);
    assert.match(failed.data.error, /không hợp lệ/);
    assert.ok(failed.data.situation.exceptions.includes('TRACKING_REFRESH_UNCERTAIN'));
    const detail = (await request(route)).data;
    assert.equal(detail.currentEvents.length, eventsBefore, 'evidence kept after failure');
    assert.equal(detail.refreshes[0].outcome, 'FAILED');
    const listed = (await request(`/shipments/tracking/situations?ids=${shipment.id}`)).data[shipment.id].situation;
    assert.deepEqual(listed.exceptions, detail.situation.exceptions);
    assert.ok(listed.exceptions.includes('TRACKING_REFRESH_UNCERTAIN'));
    const recovered = await request(route + '/refresh', 'POST', { full: true });
    assert.equal(recovered.status, 200);
    assert.ok(!recovered.data.situation.exceptions.includes('TRACKING_REFRESH_UNCERTAIN'));
    assert.ok(
      !(await request(`/shipments/tracking/situations?ids=${shipment.id}`)).data[shipment.id].situation.exceptions.includes(
        'TRACKING_REFRESH_UNCERTAIN',
      ),
    );
  }
  // B4b evidence utilization: routine reads carry refresh metadata, not every
  // attempt's full event set. Reproducible before/after numbers are printed.
  {
    const before = (await request(route)).data;
    for (let i = 0; i < 8; i++) assert.equal((await request(route + '/refresh', 'POST', {})).status, 200);
    const after = (await request(route)).data;
    const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
    const stored = Number(
      (
        await pool.query(
          'SELECT sum(octet_length(row_to_json(r)::text)) n FROM gfl_tracking_refreshes r WHERE shipment_id=$1',
          [shipment.id],
        )
      ).rows[0].n,
    );
    const perRefresh = (bytes(after.refreshes) - bytes(before.refreshes)) / 8;
    t.diagnostic(
      `tracking GET: ${bytes(after)} B total; refreshes ${after.refreshes.length} rows = ${bytes(after.refreshes)} B as metadata vs ${stored} B as full stored rows (previous response shape); +${Math.round(perRefresh)} B per refresh`,
    );
    for (const r of after.refreshes) {
      assert.equal('current_events' in r, false);
      assert.equal('schedule_estimates' in r, false);
      assert.ok(r.outcome && r.received_at && r.reference);
      assert.equal(typeof r.id, 'string', 'bigint id is a string for the UI type');
    }
    assert.ok(perRefresh < 1024, `metadata only grows by ~${perRefresh} B per refresh`);
    assert.ok(bytes(after.refreshes) * 10 < stored, 'response no longer embeds stored event sets');
    assert.equal('milestones' in after, false);
    // Replay of immutable rows and history access are unchanged.
    assert.deepEqual(
      after.currentEvents.map((e: any) => e.contentHash).sort(),
      before.currentEvents.map((e: any) => e.contentHash).sort(),
    );
    assert.deepEqual(after.situation.exceptions, before.situation.exceptions);
    assert.equal(after.history.length, before.history.length);
    assert.ok(after.history.length >= 13);
    const listed = (await request(`/shipments/tracking/situations?ids=${shipment.id}`)).data[shipment.id];
    assert.deepEqual(listed.situation.legs, after.situation.legs);
    assert.deepEqual(listed.situation.destinationEvents, after.situation.destinationEvents);
    assert.equal('history' in listed, false);
  }
  const version = (
    await pool.query('SELECT version FROM gfl_shipments WHERE id=$1', [
      shipment.id,
    ])
  ).rows[0].version;
  const equipment = {
    carrierCode: 'HLCU',
    kind: 'EQUIPMENT',
    value: 'EXREF000013',
  };
  assert.equal(
    (
      await request(route + '/references', 'PUT', {
        version,
        references: [ref, equipment],
      })
    ).status,
    200,
  );
  const byContainer = await request(route + '/refresh', 'POST', {
    reference: equipment,
  });
  assert.equal(byContainer.status, 200, JSON.stringify(byContainer.data));
  assert.equal(byContainer.data.situation.evidenceLevel, 'CARRIER_HAS_DATA');

  assert.equal(
    (
      await pool.query('SELECT status FROM gfl_shipments WHERE id=$1', [
        shipment.id,
      ])
    ).rows[0].status,
    'IN_TRANSIT',
  );
  assert.equal(
    (
      await pool.query(
        "SELECT source FROM gfl_shipment_events WHERE shipment_id=$1 AND action='TRACKING_STATUS' ORDER BY version DESC LIMIT 1",
        [shipment.id],
      )
    ).rows[0].source,
    'CARRIER_TNT',
  );
  await request(route + '/refresh', 'POST', {});
  assert.equal(
    (await pool.query('SELECT count(*) FROM gfl_tracking_events')).rows[0]
      .count,
    '13',
  );
  assert.equal(
    (
      await pool.query(
        'SELECT incremental_since IS NOT NULL has_since FROM gfl_tracking_refreshes ORDER BY id DESC LIMIT 1',
      )
    ).rows[0].has_since,
    true,
  );
  await assert.rejects(
    pool.query('UPDATE gfl_tracking_events SET raw_payload=$1', [{}]),
    /immutable/,
  );
  await assert.rejects(
    pool.query('DELETE FROM gfl_tracking_refreshes'),
    /immutable/,
  );
  await assert.rejects(
    pool.query('UPDATE gfl_shipments SET tracking_baseline=$2 WHERE id=$1', [
      shipment.id,
      {},
    ]),
    /immutable/,
  );
  fixture = fixture.filter(
    (e: any) =>
      !['LOAD', 'DEPA'].includes(
        e.equipmentEventTypeCode || e.transportEventTypeCode,
      ) || e.eventClassifierCode !== 'ACT',
  );
  const removed = await request(route + '/refresh', 'POST', { full: true });
  assert.equal(removed.status, 200, JSON.stringify(removed.data));
  assert.equal(removed.data.history.length, 13);
  assert.ok(removed.data.situation.exceptions.includes('CARRIER_DATA_CHANGED'));
  assert.ok(
    removed.data.alerts.some(
      (a: any) => a.result.summaryVi === 'dữ liệu hãng thay đổi — cần kiểm tra',
    ),
  );
  assert.equal(
    (
      await pool.query('SELECT status FROM gfl_shipments WHERE id=$1', [
        shipment.id,
      ])
    ).rows[0].status,
    'IN_TRANSIT',
  );
  const context = await resolveOperationalContext(
    pool,
    { shipmentId: shipment.id },
    '',
  );
  assert.ok(context.factsVi.some((f) => f.includes('MOCK · T&T')));
  // The Copilot panel presents the same server situation (B4b), source-labelled.
  const panel = JSON.stringify(context.presentation?.sections || []);
  assert.match(panel, /T&T \(TEST\/MOCK\)/);
  assert.match(panel, /Booking: Hãng có dữ liệu cho mã booking này/);
  fixture = structuredClone(raw);
  fixture[2].eventDateTime = '2026-11-10T08:00:00+07:00';
  fixture[2].eventCreatedDateTime = '2026-11-13T00:00:00Z';
  await request(route + '/refresh', 'POST', { full: true });
  assert.equal(
    (await pool.query('SELECT count(*) FROM gfl_tracking_events')).rows[0]
      .count,
    '14',
  );
  const other = await createShipment(
    pool,
    {
      customerId,
      reference: 'Synthetic other shipment',
      bookingReference: '',
      quoteRevisionId: null,
      polCode: 'VNHPH',
      podCode: 'SAJED',
      cargo: '',
    },
    staffId,
  );
  assert.equal(
    (
      await request(`/shipments/${other.id}/tracking/references`, 'PUT', {
        version: 1,
        references: [ref],
      })
    ).status,
    409,
  );
  for (const status of ['CANCELLED', 'COMPLETED']) {
    await pool.query('UPDATE gfl_shipments SET status=$2 WHERE id=$1', [
      shipment.id,
      status,
    ]);
    assert.equal((await request(route + '/refresh', 'POST', {})).status, 409);
  }
  // Canonical lifecycle keeps DELIVERED non-terminal until staff completes it.
  // A manual full refresh can therefore discover a corrected/removed delivery.
  await pool.query("UPDATE gfl_shipments SET status='DELIVERED' WHERE id=$1", [
    shipment.id,
  ]);
  fixture = [];
  const delivered = await request(route + '/refresh', 'POST', { full: true });
  assert.equal(delivered.status, 200, JSON.stringify(delivered.data));
  assert.ok(
    delivered.data.situation.exceptions.includes('CARRIER_DATA_CHANGED'),
  );
  assert.equal(
    (
      await pool.query('SELECT status FROM gfl_shipments WHERE id=$1', [
        shipment.id,
      ])
    ).rows[0].status,
    'DELIVERED',
  );
  fixture = structuredClone(raw);
  await pool.query("UPDATE gfl_shipments SET status='BOOKED' WHERE id=$1", [
    shipment.id,
  ]);
  const forbidden = new HapagLloydTrackingAdapter({
    mode: 'LIVE',
    clientId: 'synthetic',
    clientSecret: 'synthetic',
    fetchImpl: async () => {
      calls++;
      throw new Error('forbidden');
    },
  });
  await assert.rejects(
    refreshShipmentTracking(pool, shipment.id, staffId, forbidden),
    /TEST/,
  );
  assert.equal(calls, 0);
  await t.test(
    'saved baseline stays immutable; optional Schedules EST is explicit and failure preserves TNT',
    async () => {
      const plannedShipment = await createShipment(
        pool,
        {
          customerId,
          reference: 'Synthetic planned itinerary',
          bookingReference: '',
          quoteRevisionId: null,
          polCode: 'VNHPH',
          podCode: 'SAJED',
          cargo: '',
        },
        staffId,
      );
      const reference = { ...ref, value: '90000002' };
      const evidence = structuredClone(raw);
      for (const e of evidence)
        for (const d of e.documentReferences || [])
          if (d.documentReferenceType === 'BKG')
            d.documentReferenceValue = reference.value;
      const normalized = await normalizeTrackingEvents(
        evidence,
        'MOCK',
        '2026-11-12T00:00:00Z',
      );
      const movements = trackingMovements(normalized);
      const schedule = {
        carrierCode: 'HLCU',
        sourceMode: 'MOCK',
        legs: movements.map((m, index) => ({
          legSequence: index + 1,
          vesselName: m.vesselName,
          imoNumber: m.vesselImo,
          voyageNumber: m.exportVoyage,
          polCode: m.pol,
          podCode: m.pod,
          etd: m.etd,
          eta: m.eta,
          modeOfTransport: 'VESSEL',
        })),
        cutOffs: [{ code: 'FCL', timestamp: '2026-11-06T00:00:00+07:00' }],
      };
      await pool.query('DELETE FROM gfl_watch_subscriptions WHERE monitor_id IN (SELECT id FROM gfl_monitors WHERE shipment_id=$1)', [
        plannedShipment.id,
      ]);
      await pool.query('DELETE FROM gfl_monitors WHERE shipment_id=$1', [
        plannedShipment.id,
      ]);
      await pool.query(
        "INSERT INTO gfl_monitors(id,shipment_id,baseline,legacy_snapshot,data_kind,source,target_kind,customer_id) VALUES($1,$2,$3,$4,'TEST','SAVED_EVIDENCE','SHIPMENT',$5)",
        [randomUUID(), plannedShipment.id, {}, { schedule }, customerId],
      );
      await pool.query(
        'UPDATE gfl_shipments SET tracking_references=$2 WHERE id=$1',
        [
          plannedShipment.id,
          JSON.stringify([
            reference,
            { carrierCode: 'HLCU', kind: 'EQUIPMENT', value: 'EXREF000013' },
          ]),
        ],
      );
      const tracking = new HapagLloydTrackingAdapter({
        mode: 'MOCK',
        mockEvents: evidence,
      });
      const schedules = new HapagLloydCarrierAdapter();
      let scheduleCalls = 0;
      schedules.searchVesselSchedules = async (query, options) => {
        scheduleCalls++;
        assert.equal(query.vesselIMONumber, movements[0].vesselImo);
        assert.equal(query.carrierVoyageNumber, movements[0].exportVoyage);
        assert.equal(options?.livePolicy, 'REFRESH');
        return {
          carrierCode: 'HLCU',
          carrierName: 'Hapag-Lloyd',
          sourceProvider: 'SYNTHETIC_STUB',
          sourceMode: 'MOCK',
          sourceLabelVi: 'MOCK',
          status: 'SUCCESS',
          durationMs: 0,
          items: [
            {
              id: 'synthetic-vessel',
              carrierCode: 'HLCU',
              carrierName: 'Hapag-Lloyd',
              sourceMode: 'MOCK',
              sourceLabelVi: 'MOCK',
              carrierServiceCode: '',
              carrierServiceName: '',
              isDummyVessel: false,
              vesselName: movements[0].vesselName!,
              vesselIMONumber: movements[0].vesselImo,
              transportCalls: [
                {
                  transportCallReference: 'synthetic-departure',
                  unlocode: 'VNHPH',
                  locationName: '',
                  carrierImportVoyageNumber: '',
                  carrierExportVoyageNumber: movements[0].exportVoyage,
                  departureDateTime: movements[0].etd,
                  departureClassifierCode: 'ACT',
                  cutOffs: [],
                },
                {
                  transportCallReference: 'synthetic-arrival',
                  unlocode: 'MYTPP',
                  locationName: '',
                  carrierImportVoyageNumber: movements[0].exportVoyage!,
                  arrivalDateTime: '2026-11-15T13:00:00+08:00',
                  arrivalClassifierCode: 'EST',
                  cutOffs: [],
                },
              ],
            },
          ],
        };
      };
      const initial = await refreshShipmentTracking(
        pool,
        plannedShipment.id,
        staffId,
        tracking,
        {},
        schedules,
      );
      assert.equal(scheduleCalls, 0);
      assert.equal(initial.baseline.legs.length, 2);
      const enhanced = await refreshShipmentTracking(
        pool,
        plannedShipment.id,
        staffId,
        tracking,
        { includeScheduleEstimates: true },
        schedules,
      );
      assert.equal(scheduleCalls, 1);
      assert.equal(enhanced.situation.legs[0].eta?.source, 'SCHEDULES_EST');
      assert.equal(enhanced.situation.legs[0].eta?.deltaHours, 24);
      const preserved = await refreshShipmentTracking(
        pool,
        plannedShipment.id,
        staffId,
        tracking,
        {},
        schedules,
      );
      assert.equal(scheduleCalls, 1);
      assert.equal(preserved.situation.legs[0].eta?.source, 'SCHEDULES_EST');
      schedules.searchVesselSchedules = async () => {
        throw new Error('synthetic failure');
      };
      const failed = await refreshShipmentTracking(
        pool,
        plannedShipment.id,
        staffId,
        tracking,
        { includeScheduleEstimates: true },
        schedules,
      );
      assert.equal(failed.history.length, 13);
      assert.ok(failed.warnings.length);
      assert.equal(failed.situation.legs[0].eta?.source, 'SCHEDULES_EST');
      await pool.query(
        "UPDATE gfl_shipments SET status='ARRIVED' WHERE id=$1",
        [plannedShipment.id],
      );
      await pool.query(
        "UPDATE gfl_monitors SET state='PAUSED' WHERE shipment_id=$1",
        [plannedShipment.id],
      );
      const gateIn = evidence.findIndex(
        (e: any) =>
          e.equipmentEventTypeCode === 'GTIN' &&
          e.eventClassifierCode === 'ACT',
      );
      evidence.splice(gateIn, 1);
      const safety = await refreshShipmentTracking(
        pool,
        plannedShipment.id,
        staffId,
        tracking,
        { full: true },
      );
      assert.ok(
        safety.alerts.some(
          (a) =>
            a.result.exceptions.includes('CARRIER_DATA_CHANGED') &&
            a.result.exceptions.includes('CUTOFF_UNVERIFIED:FCL'),
        ),
      );
      assert.equal(
        (
          await pool.query('SELECT status FROM gfl_shipments WHERE id=$1', [
            plannedShipment.id,
          ])
        ).rows[0].status,
        'ARRIVED',
      );

      await assert.rejects(
        pool.query(
          'UPDATE gfl_shipments SET tracking_baseline=$2 WHERE id=$1',
          [plannedShipment.id, {}],
        ),
        /immutable/,
      );
    },
  );
  process.env.GFL_DATA_MODE = 'LIVE';
  assert.equal((await request(route)).status, 404);
  const liveCustomer = randomUUID();
  await pool.query(
    "INSERT INTO gfl_customers(id,name,data_kind) VALUES($1,'Synthetic LIVE boundary','LIVE')",
    [liveCustomer],
  );
  const live = await createShipment(
    pool,
    {
      customerId: liveCustomer,
      reference: 'Synthetic LIVE boundaries',
      bookingReference: '',
      quoteRevisionId: null,
      polCode: 'VNHPH',
      podCode: 'SAJED',
      cargo: '',
    },
    staffId,
  );
  await pool.query(
    'UPDATE gfl_shipments SET tracking_references=$2 WHERE id=$1',
    [
      live.id,
      JSON.stringify([
        ref,
        { carrierCode: 'HLCU', kind: 'EQUIPMENT', value: 'EXREF000013' },
      ]),
    ],
  );
  const liveRoute = `/shipments/${live.id}/tracking`;
  await request(liveRoute + '/refresh', 'POST', { full: true });
  assert.equal(
    (
      await pool.query('SELECT status FROM gfl_shipments WHERE id=$1', [
        live.id,
      ])
    ).rows[0].status,
    'BOOKED',
    'MOCK cannot advance LIVE shipment',
  );
  const store = new PostgresQuotaStore(pool);
  await store.refresh();
  let requested = '';
  const liveAdapter = new HapagLloydTrackingAdapter({
    mode: 'LIVE',
    clientId: 'synthetic',
    clientSecret: 'synthetic',
    store,
    fetchImpl: async (u) => {
      calls++;
      requested = String(u);
      return new Response(JSON.stringify(raw));
    },
  });
  const settingsAdapter = new HapagLloydCarrierAdapter('MOCK');
  const settingsActor = { id: staffId, email: 'tracking@gfl.test' };
  const beforeStatus = await carrierIntegrationSettings(pool, settingsActor, 'LIVE', settingsAdapter, liveAdapter);
  assert.equal(beforeStatus.products.find(product => product.id === 'TRACKING')!.state, 'UNVERIFIED');
  assert.equal(calls, 0, 'reading Settings is local and never probes Track & Trace');
  const refreshed = await refreshShipmentTracking(
    pool,
    live.id,
    staffId,
    liveAdapter,
    { full: true },
  );
  const verifiedStatus = await carrierIntegrationSettings(pool, settingsActor, 'LIVE', settingsAdapter, liveAdapter);
  assert.equal(verifiedStatus.products.find(product => product.id === 'TRACKING')!.state, 'VERIFIED');
  assert.ok(verifiedStatus.products.find(product => product.id === 'TRACKING')!.lastVerifiedAt);
  const rotated = new HapagLloydTrackingAdapter({ mode: 'LIVE', clientId: 'synthetic', clientSecret: 'rotated-synthetic' });
  assert.equal((await carrierIntegrationSettings(pool, settingsActor, 'LIVE', settingsAdapter, rotated)).products.find(product => product.id === 'TRACKING')!.state, 'UNVERIFIED');
  assert.equal((await carrierIntegrationSettings(pool, settingsActor, 'TEST', settingsAdapter, liveAdapter)).products.find(product => product.id === 'TRACKING')!.state, 'UNVERIFIED');
  assert.equal(calls, 1, 'source status never transfers another carrier request');

  assert.equal(refreshed.cost.tracking, 1);
  assert.equal(calls, 1);
  assert.equal(
    new URL(requested).searchParams.has('eventCreatedDateTime:gte'),
    false,
  );
  assert.equal(
    (await readShipmentTracking(pool, live.id, 'LIVE')).history.length,
    13,
  );
  assert.equal(
    (await readShipmentTracking(pool, live.id, 'MOCK')).history.length,
    13,
  );
  await assert.rejects(
    refreshShipmentTracking(pool, live.id, staffId, liveAdapter),
    /giới hạn tần suất/,
  );
  assert.equal(calls, 1);
  assert.equal(
    (
      await pool.query(
        "SELECT count(*) FROM gfl_quota_calls WHERE api='TRACKING'",
      )
    ).rows[0].count,
    '1',
  );
  // Move only the synthetic quota reservation back; do not sleep or relax limits.
  await pool.query(
    "UPDATE gfl_quota_calls SET at_ms=at_ms-60001 WHERE api='TRACKING'",
  );
  await refreshShipmentTracking(pool, live.id, staffId, liveAdapter);
  assert.equal(calls, 2);
  assert.ok(new URL(requested).searchParams.get('eventCreatedDateTime:gte'));
  assert.equal(
    (
      await pool.query(
        "SELECT count(*) FROM gfl_tracking_events WHERE shipment_id=$1 AND source_mode='LIVE'",
        [live.id],
      )
    ).rows[0].count,
    '13',
  );
  await pool.query(
    "UPDATE gfl_quota_calls SET at_ms=at_ms-60001 WHERE api='TRACKING'",
  );
  const ambiguousAdapter = new HapagLloydTrackingAdapter({
    mode: 'LIVE',
    clientId: 'synthetic',
    clientSecret: 'synthetic',
    store,
    fetchImpl: async () => new Response('{}', { status: 500 }),
  });
  await assert.rejects(
    refreshShipmentTracking(pool, live.id, staffId, ambiguousAdapter, {
      full: true,
    }),
    /không rõ ràng/,
  );
  assert.equal(
    (
      await pool.query(
        "SELECT count(*) FROM gfl_quota_calls WHERE api='TRACKING'",
      )
    ).rows[0].count,
    '3',
  );
  assert.equal(
    (await readShipmentTracking(pool, live.id, 'LIVE')).history.length,
    13,
  );
  await t.test(
    'review C1: only complete full 200 replaces membership; uncertain and failed attempts retain proof',
    async () => {
      const before = await readShipmentTracking(pool, live.id, 'LIVE');
      const hashes = before.currentEvents.map((e) => e.contentHash).sort();
      const observedAt = before.referenceEvidence[0].observedAt;
      const alertCount = async () =>
        Number(
          (
            await pool.query(
              'SELECT count(*) FROM gfl_alerts a JOIN gfl_monitors m ON m.id=a.monitor_id WHERE m.shipment_id=$1',
              [live.id],
            )
          ).rows[0].count,
        );
      const alertsBefore = await alertCount();
      for (const [status, body, headers] of [
        [404, [], {}],
        [204, null, {}],
        [500, {}, {}],
        [200, raw, { 'next-page-cursor': 'more' }],
        [200, { invalid: true }, {}],
      ] as const) {
        await pool.query(
          "UPDATE gfl_quota_calls SET at_ms=at_ms-60001 WHERE api='TRACKING'",
        );
        overriddenAdapter = new HapagLloydTrackingAdapter({
          mode: 'LIVE',
          clientId: 'synthetic',
          clientSecret: 'synthetic',
          store,
          fetchImpl: async () =>
            new Response(status === 204 ? null : JSON.stringify(body), {
              status,
              headers,
            }),
        });
        const answer = await request(liveRoute + '/refresh', 'POST', {
          full: true,
        });
        assert.equal(
          answer.status,
          [204, 404].includes(status) ? 200 : 502,
          JSON.stringify(answer.data),
        );
        assert.equal(
          answer.data.refresh.outcome,
          status === 200
            ? 'PARTIAL'
            : status === 500
              ? 'FAILED'
              : 'NO_NEW_DATA',
        );
        assert.equal(answer.data.refresh.httpStatus, status);
        assert.equal(answer.data.cost.tracking, 1);
        assert.deepEqual(
          answer.data.currentEvents.map((e: any) => e.contentHash).sort(),
          hashes,
        );
        assert.equal(answer.data.referenceEvidence[0].observedAt, observedAt);
        assert.ok(
          answer.data.situation.exceptions.includes(
            'TRACKING_REFRESH_UNCERTAIN',
          ),
        );
        assert.equal(await alertCount(), alertsBefore);
        const stored = (
          await pool.query(
            "SELECT * FROM gfl_tracking_refreshes WHERE shipment_id=$1 AND source_mode='LIVE' ORDER BY id DESC LIMIT 1",
            [live.id],
          )
        ).rows[0];
        assert.equal(stored.outcome, answer.data.refresh.outcome);
        assert.equal(stored.current_events.length, 13);
      }
      await pool.query(
        "UPDATE gfl_quota_calls SET at_ms=at_ms-60001 WHERE api='TRACKING'",
      );
      overriddenAdapter = new HapagLloydTrackingAdapter({
        mode: 'LIVE',
        clientId: 'synthetic',
        clientSecret: 'synthetic',
        store,
        fetchImpl: async () => new Response('[]'),
      });
      const empty = await request(liveRoute + '/refresh', 'POST', {
        full: true,
      });
      assert.equal(empty.status, 200);
      assert.equal(empty.data.refresh.outcome, 'COMPLETE');
      assert.equal(empty.data.currentEvents.length, 0);
      assert.equal(empty.data.history.length, 13);
      assert.ok(
        empty.data.situation.exceptions.includes('CARRIER_DATA_CHANGED'),
      );
      assert.ok((await alertCount()) > alertsBefore);
      assert.equal(
        (
          await pool.query('SELECT status FROM gfl_shipments WHERE id=$1', [
            live.id,
          ])
        ).rows[0].status,
        'IN_TRANSIT',
      );
    },
  );
  const publish = async (reference: any, body: unknown, status = 200) => {
    await pool.query(
      "UPDATE gfl_quota_calls SET at_ms=at_ms-60001 WHERE api='TRACKING'",
    );
    overriddenAdapter = new HapagLloydTrackingAdapter({
      mode: 'LIVE',
      clientId: 'synthetic',
      clientSecret: 'synthetic',
      store,
      fetchImpl: async () =>
        new Response(status === 204 ? null : JSON.stringify(body), { status }),
    });
    return request(liveRoute + '/refresh', 'POST', { full: true, reference });
  };
  const bill = { carrierCode: 'HLCU', kind: 'BL', value: 'SYN-BL' };
  const attach = async (references: any[]) => {
    const version = (
      await pool.query('SELECT version FROM gfl_shipments WHERE id=$1', [
        live.id,
      ])
    ).rows[0].version;
    const response = await request(liveRoute + '/references', 'PUT', {
      version,
      references,
    });
    assert.equal(response.status, 200, JSON.stringify(response.data));
  };
  await t.test(
    'review C2: one connected situation preserves booking confirmation, per-reference timestamps and conflicts',
    async () => {
      await attach([ref, bill, equipment]);
      const confirmed = {
        ...raw[12],
        eventID: 'review-confirm',
        shipmentEventTypeCode: 'CONF',
        documentTypeCode: 'BKG',
        documentReferences: [
          ...raw[12].documentReferences,
          { documentReferenceType: 'TRD', documentReferenceValue: bill.value },
        ],
      };
      assert.equal((await publish(ref, [...raw, confirmed])).status, 200);
      assert.equal((await publish(bill, [confirmed])).status, 200);
      const empty = await publish(equipment, []);
      assert.equal(empty.data.situation.evidenceLevel, 'CARRIER_CONFIRMED');
      assert.equal(empty.data.currentEvents.length, 14);
      assert.equal(empty.data.ambiguity, false);
      const proof = empty.data.evidence.find((e: any) =>
        e.identity.endsWith('id:review-confirm'),
      );
      assert.equal(proof.origins.length, 2);
      const unknown = await publish(equipment, [], 404);
      assert.equal(unknown.data.situation.evidenceLevel, 'CARRIER_CONFIRMED');
      assert.equal(unknown.data.currentEvents.length, 14);
      assert.equal(
        unknown.data.referenceEvidence.find(
          (e: any) => e.reference.kind === 'EQUIPMENT',
        ).outcome,
        'NO_NEW_DATA',
      );
      assert.equal(
        (await publish(equipment, [raw[2]])).data.currentEvents.length,
        14,
      );
      const justBill = await publish(ref, []);
      assert.equal(justBill.data.situation.evidenceLevel, 'CARRIER_CONFIRMED');
      assert.ok(
        justBill.data.currentEvents.some((e: any) => e.code === 'LOAD'),
      );
      await publish(ref, [...raw, confirmed]);
      await pool.query("UPDATE gfl_shipments SET status='BOOKED' WHERE id=$1", [
        live.id,
      ]);
      const conflicting = {
        ...confirmed,
        eventDateTime: '2026-11-11T12:00:00Z',
      };
      const conflict = await publish(bill, [conflicting]);
      assert.equal(conflict.status, 200);
      assert.equal(conflict.data.ambiguity, true);
      assert.equal(conflict.data.currentEvents.length, 0);
      assert.ok(
        conflict.data.referenceEvidence.some((r: any) =>
          r.events.some((e: any) => e.code === 'CONF'),
        ),
      );
      assert.equal(
        (
          await pool.query('SELECT status FROM gfl_shipments WHERE id=$1', [
            live.id,
          ])
        ).rows[0].status,
        'BOOKED',
      );
      await publish(bill, [confirmed]);
      const other = {
        ...raw[2],
        eventID: 'review-other-booking',
        documentReferences: [
          { documentReferenceType: 'BKG', documentReferenceValue: '90000002' },
        ],
      };
      const reused = await publish(equipment, [other]);
      assert.equal(reused.data.ambiguity, true);
      assert.equal(reused.data.currentEvents.length, 0);
    },
  );
  await t.test(
    'review C3: vessel arrival/rollover never substitutes for attached equipment DISC at POD',
    async () => {
      await attach([ref, equipment]);
      await publish(ref, raw);
      await publish(equipment, []);
      await pool.query("UPDATE gfl_shipments SET status='BOOKED' WHERE id=$1", [
        live.id,
      ]);
      const arrivedVessel = { ...raw[8], eventClassifierCode: 'ACT' };
      assert.equal((await publish(ref, [arrivedVessel])).status, 200);
      assert.equal(
        (
          await pool.query('SELECT status FROM gfl_shipments WHERE id=$1', [
            live.id,
          ])
        ).rows[0].status,
        'BOOKED',
      );
      const rolled = {
        ...raw[6],
        eventClassifierCode: 'ACT',
        eventID: 'review-rolled-load',
        eventDateTime: '2026-11-24T00:00:00Z',
        transportCall: {
          ...raw[6].transportCall,
          exportVoyageNumber: 'NEXT',
          vessel: {
            ...raw[6].transportCall.vessel,
            vesselIMONumber: '1234567',
          },
        },
      };
      const rollover = await publish(ref, [
        raw[2],
        { ...raw[6], eventClassifierCode: 'ACT' },
        rolled,
        arrivedVessel,
      ]);
      assert.equal(rollover.status, 200);
      assert.equal(
        (
          await pool.query('SELECT status FROM gfl_shipments WHERE id=$1', [
            live.id,
          ])
        ).rows[0].status,
        'IN_TRANSIT',
      );
      assert.equal(
        rollover.data.transportCorroboration.find((t: any) =>
          t.identity.endsWith(arrivedVessel.eventID),
        ).equipment.length,
        0,
      );
      const discharge = { ...raw[9], eventClassifierCode: 'ACT' };
      await attach([ref]);
      await pool.query("UPDATE gfl_shipments SET status='BOOKED' WHERE id=$1", [
        live.id,
      ]);
      await publish(ref, [discharge]);
      assert.equal(
        (
          await pool.query('SELECT status FROM gfl_shipments WHERE id=$1', [
            live.id,
          ])
        ).rows[0].status,
        'BOOKED',
      );
      await attach([ref, equipment]);
      const unscoped = await publish(ref, [discharge]);
      assert.equal(
        unscoped.data.situation.equipmentCoverage.expectedCount,
        null,
      );
      assert.equal(
        unscoped.data.situation.equipmentStates[0].status,
        'ARRIVED',
      );
      assert.equal(
        (
          await pool.query('SELECT status FROM gfl_shipments WHERE id=$1', [
            live.id,
          ])
        ).rows[0].status,
        'BOOKED',
      );
      await pool.query("UPDATE gfl_shipments SET status='BOOKED' WHERE id=$1", [
        live.id,
      ]);
      await publish(ref, [{ ...raw[5], eventClassifierCode: 'ACT' }]);
      assert.equal(
        (
          await pool.query('SELECT status FROM gfl_shipments WHERE id=$1', [
            live.id,
          ])
        ).rows[0].status,
        'BOOKED',
      );
    },
  );
  overriddenAdapter = undefined;
  const liveCountBeforeReset = Number(
    (
      await pool.query(
        "SELECT count(*) FROM gfl_tracking_events WHERE data_kind='LIVE'",
      )
    ).rows[0].count,
  );
  assert.ok(liveCountBeforeReset > 26);
  await assert.rejects(
    pool.query(
      "INSERT INTO gfl_tracking_events(shipment_id,data_kind,source_mode,carrier_code,identity_key,content_hash,milestone_key,classifier,event_time,event_offset,event_created_at,received_at,normalized,raw_payload) SELECT $1,'TEST','LIVE',carrier_code,identity_key,content_hash,milestone_key,classifier,event_time,event_offset,event_created_at,received_at,normalized,raw_payload FROM gfl_tracking_events LIMIT 1",
      [shipment.id],
    ),
  );
  process.env.GFL_DATA_MODE = 'TEST';
  process.env.GFL_ALLOW_TEST_RESET = 'true';
  await resetTestData(pool);
  assert.equal(
    (
      await pool.query(
        "SELECT count(*) FROM gfl_tracking_events WHERE data_kind='TEST'",
      )
    ).rows[0].count,
    '0',
  );
  assert.equal(
    (
      await pool.query(
        "SELECT count(*) FROM gfl_tracking_events WHERE data_kind='LIVE'",
      )
    ).rows[0].count,
    String(liveCountBeforeReset),
  );
  // The subsequent production-image smoke proof uses the canonical TEST RFQ.
  await seedTestData(pool);
});
