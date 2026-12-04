import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { openDatabase, migrate } from '../backend/db.ts';
import { createShipment } from '../backend/shipping.ts';
import {
  readShipmentTracking,
  refreshShipmentTracking,
} from '../backend/tracking.ts';
import { HapagLloydTrackingAdapter } from '../backend/carriers/hapagLloydTrackingAdapter.ts';
import {
  normalizeTrackingEvents,
  trackingMovements,
} from '../shared/tracking.ts';
import { seedTestData } from '../backend/dbCommand.ts';
import { resolveOperationalContext } from '../backend/operationalCopilot.ts';

const raw = JSON.parse(
  await readFile(
    new URL(
      '../tests/fixtures/synthetic-carrier/track-trace-booking.json',
      import.meta.url,
    ),
    'utf8',
  ),
);
const booking = {
  carrierCode: 'HLCU',
  kind: 'BOOKING',
  value: '97000003',
} as const;
const a = {
  carrierCode: 'HLCU',
  kind: 'EQUIPMENT',
  value: 'EXREF000013',
} as const;
const b = { ...a, value: 'SYNU0000002' };

test('subsequent review PostgreSQL: two-container coverage, cutoffs, discharge and immutable migrations', async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  assert.ok(url && new URL(url).pathname.endsWith('_test'));
  Object.assign(process.env, {
    GFL_DATA_MODE: 'TEST',
    NODE_ENV: 'test',
    HAPAG_LLOYD_TRACKING_MODE: 'MOCK',
  });
  const pool = openDatabase(url);
  t.after(() => pool.end());
  await pool.query('DROP SCHEMA public CASCADE;CREATE SCHEMA public');
  await migrate(pool);
  const staff = randomUUID(),
    customer = randomUUID();
  await pool.query(
    "INSERT INTO gfl_users(id,email,password_hash) VALUES($1,'multi-container@gfl.test','unused-test-hash')",
    [staff],
  );
  await pool.query(
    "INSERT INTO gfl_customers(id,name,data_kind) VALUES($1,'Two-container review','TEST')",
    [customer],
  );
  const normalized = await normalizeTrackingEvents(
    raw,
    'MOCK',
    '2026-11-12T00:00:00Z',
  );
  const movements = trackingMovements(normalized);
  const schedule = {
    id: 'review-two-container-plan',
    carrierCode: 'HLCU',
    sourceMode: 'MOCK',
    vesselName: 'EXAMPLE VOYAGER AM',
    motherVessel: 'EXAMPLE VOYAGER AM',
    motherVoyage: '417X',
    voyageNumber: '417X',
    pol: { unlocode: 'VNHPH' },
    pod: { unlocode: 'SAJED' },
    etd: raw[3].eventDateTime,
    eta: raw[8].eventDateTime,
    legs: movements.map((m, index) => ({
      legSequence: index + 1,
      role: index === 0 ? 'FEEDER' : 'MOTHER',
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
  const search = randomUUID(),
    quote = randomUUID(),
    revision = randomUUID();
  await pool.query(
    "INSERT INTO gfl_searches(id,filters,context,schedules,offers,data_kind,created_by) VALUES($1,'{}','{}',$2,'[]','TEST',$3)",
    [search, JSON.stringify([schedule]), staff],
  );
  await pool.query(
    "INSERT INTO gfl_quotes(id,customer_id,search_id,schedule_id,evidence,data_kind,created_by) VALUES($1,$2,$3,$4,$5,'TEST',$6)",
    [
      quote,
      customer,
      search,
      schedule.id,
      {
        schedule,
        offer: { id: 'synthetic-multi-offer' },
        quantity: 2,
        baseUnit: '100',
        currency: 'USD',
        sourceMode: 'MOCK',
      },
      staff,
    ],
  );
  await pool.query(
    'INSERT INTO gfl_quote_revisions(id,quote_id,revision,markup,calculation,issued_at,issued_by,created_by) VALUES($1,$2,1,0,$3,clock_timestamp(),$4,$4)',
    [
      revision,
      quote,
      {
        quantity: 2,
        baseUnit: '100',
        sellUnit: '100',
        markup: '0',
        currency: 'USD',
        total: '200',
      },
      staff,
    ],
  );
  const shipment = await createShipment(
    pool,
    {
      customerId: customer,
      reference: 'Two containers, independent actual states',
      bookingReference: booking.value,
      quoteRevisionId: revision,
      polCode: 'VNHPH',
      podCode: 'SAJED',
      cargo: '',
    },
    staff,
  );
  await pool.query(
    'UPDATE gfl_shipments SET tracking_references=$2 WHERE id=$1',
    [shipment.id, JSON.stringify([booking, a, b])],
  );
  const event = (
    index: number,
    equipment: string,
    code?: string,
    time?: string,
  ) => ({
    ...raw[index],
    eventID: randomUUID(),
    equipmentReference: equipment,
    eventClassifierCode: 'ACT',
    ...(code ? { equipmentEventTypeCode: code } : {}),
    ...(time ? { eventDateTime: time } : {}),
  });
  const gateA = event(1, a.value),
    gateB = event(1, b.value);
  const loadA = event(2, a.value),
    loadB = event(2, b.value);
  const discA = event(9, a.value),
    discB = event(9, b.value);
  const outA = {
    ...event(10, a.value),
    emptyIndicatorCode: 'LADEN',
    eventDateTime: '2026-12-07T00:00:00+03:00',
  };
  const outB = {
    ...event(10, b.value),
    emptyIndicatorCode: 'LADEN',
    eventDateTime: '2026-12-08T00:00:00+03:00',
  };
  const refresh = async (events: unknown[], refs?: unknown[]) => {
    if (refs)
      await pool.query(
        'UPDATE gfl_shipments SET tracking_references=$2 WHERE id=$1',
        [shipment.id, JSON.stringify(refs)],
      );
    return refreshShipmentTracking(
      pool,
      shipment.id,
      staff,
      new HapagLloydTrackingAdapter({ mode: 'MOCK', mockEvents: events }),
      { full: true },
    );
  };
  const status = async () =>
    (
      await pool.query('SELECT status FROM gfl_shipments WHERE id=$1', [
        shipment.id,
      ])
    ).rows[0].status;
  await t.test(
    'one arrived/delivered box does not complete or locate the two-container shipment',
    async () => {
      const partial = await refresh([gateA, loadA, loadB, discA, outA]);
      assert.equal(await status(), 'IN_TRANSIT');
      assert.equal(partial.situation.currentLocation, null);
      assert.equal(partial.situation.currentLeg, null);
      assert.equal(partial.situation.equipmentCoverage.expectedCount, 2);
      assert.equal(partial.situation.equipmentCoverage.complete, true);
      assert.deepEqual(
        partial.situation.equipmentStates.map((e) => e.status),
        ['DELIVERED', 'IN_TRANSIT'],
      );
      assert.deepEqual(
        partial.situation.equipmentStates.map((e) => e.currentLocation),
        ['SAJED', 'VNHPH'],
      );
      assert.notEqual(partial.situation.bestEta?.source, 'TNT_ACT');
      const context = await resolveOperationalContext(
        pool,
        { shipmentId: shipment.id },
        '',
      );
      assert.ok(
        !context.factsVi.some((f) => f.includes('vị trí ACT gần nhất')),
      );
      assert.ok(context.uncertainty.some((s) => s.includes('vị trí ACT')));
      const arrived = await refresh([
        gateA,
        gateB,
        loadA,
        loadB,
        discA,
        outA,
        discB,
      ]);
      assert.equal(await status(), 'ARRIVED');
      assert.equal(arrived.situation.currentLocation, 'SAJED');
      const delivered = await refresh([
        gateA,
        gateB,
        loadA,
        loadB,
        discA,
        outA,
        discB,
        outB,
      ]);
      assert.equal(await status(), 'DELIVERED');
      assert.ok(
        delivered.situation.equipmentStates.every(
          (e) => e.status === 'DELIVERED',
        ),
      );
      const corrected = await refresh([gateA, loadA, loadB, discA, outA]);
      assert.equal(await status(), 'DELIVERED');
      assert.equal(corrected.situation.currentLocation, null);
      assert.equal(corrected.situation.statusEvidence.requiresReview, true);
      assert.equal(
        corrected.situation.statusEvidence.supportedStage,
        'IN_TRANSIT',
      );
      assert.ok(
        corrected.situation.exceptions.includes('CARRIER_DATA_CHANGED'),
      );
    },
  );
  await t.test(
    'cutoff needs both scoped laden gate-ins and distinguishes uncertainty from known lateness',
    async () => {
      const incomplete = await refresh([gateA, loadA, loadB]);
      assert.equal(incomplete.situation.cutoffs[0].status, 'UNKNOWN');
      assert.equal(
        incomplete.situation.cutoffs[0].missingEquipment[0].value,
        b.value,
      );
      assert.ok(
        incomplete.situation.exceptions.includes('CUTOFF_UNVERIFIED:FCL'),
      );
      const unrelated = event(1, 'SYNU0000003');
      assert.equal(
        (await refresh([gateA, unrelated])).situation.cutoffs[0].status,
        'UNKNOWN',
      );
      assert.equal(
        (await refresh([gateA, gateB])).situation.cutoffs[0].status,
        'SATISFIED',
      );
      const extra = await refresh([gateA, gateB, unrelated]);
      assert.equal(extra.situation.cutoffs[0].status, 'UNKNOWN');
      assert.equal(
        extra.situation.equipmentCoverage.reason,
        'UNATTACHED_EQUIPMENT',
      );
      const missingRef = await refresh([gateA, gateB], [booking, a]);
      assert.equal(missingRef.situation.equipmentCoverage.complete, false);
      assert.equal(missingRef.situation.cutoffs[0].status, 'UNKNOWN');
      assert.equal(missingRef.situation.currentLocation, null);
      const late = {
        ...gateB,
        eventID: randomUUID(),
        eventDateTime: '2026-11-07T00:00:00+07:00',
      };
      const failed = await refresh([gateA, late], [booking, a, b]);
      assert.equal(failed.situation.cutoffs[0].status, 'MISSED');
      assert.ok(failed.situation.exceptions.includes('MISSED_CUTOFF:FCL'));
    },
  );
  await t.test(
    'LOAD then DISC invalidates a later vessel arrival until a new matching LOAD',
    async () => {
      const load = event(6, a.value),
        disc = event(9, a.value);
      const arrival = {
        ...raw[8],
        eventID: randomUUID(),
        eventClassifierCode: 'ACT',
        eventDateTime: '2026-12-07T00:00:00+03:00',
      };
      const unloaded = await refresh([load, disc, arrival]);
      assert.deepEqual(
        unloaded.transportCorroboration.find((e) =>
          e.identity.endsWith(arrival.eventID),
        )?.equipment,
        [],
      );
      const reloaded = {
        ...load,
        eventID: randomUUID(),
        eventDateTime: '2026-12-06T12:00:00+03:00',
      };
      const aboard = await refresh([load, disc, reloaded, arrival]);
      assert.deepEqual(
        aboard.transportCorroboration.find((e) =>
          e.identity.endsWith(arrival.eventID),
        )?.equipment,
        [a.value],
      );
      assert.equal(
        aboard.situation.currentLocation,
        null,
        'B still has no location evidence',
      );
    },
  );
  await t.test(
    'unknown shipment total stays unknown; attached references are not a quantity declaration',
    async () => {
      const standalone = await createShipment(
        pool,
        {
          customerId: customer,
          reference: 'No issued quantity evidence',
          bookingReference: '90000009',
          quoteRevisionId: null,
          polCode: 'VNHPH',
          podCode: 'SAJED',
          cargo: 'PIC text: 1 cont',
        },
        staff,
      );
      const standaloneRef = { ...booking, value: '90000009' };
      const standaloneEq = { ...a, value: 'SYNU0000009' };
      await pool.query(
        'UPDATE gfl_shipments SET tracking_references=$2 WHERE id=$1',
        [standalone.id, JSON.stringify([standaloneRef, standaloneEq])],
      );
      const events = [
        event(2, standaloneEq.value),
        event(9, standaloneEq.value),
        {
          ...outA,
          eventID: randomUUID(),
          equipmentReference: standaloneEq.value,
        },
      ].map((e) => ({
        ...e,
        documentReferences: [
          {
            documentReferenceType: 'BKG',
            documentReferenceValue: standaloneRef.value,
          },
        ],
      }));
      const result = await refreshShipmentTracking(
        pool,
        standalone.id,
        staff,
        new HapagLloydTrackingAdapter({ mode: 'MOCK', mockEvents: events }),
        { full: true },
      );
      assert.equal(result.situation.equipmentCoverage.expectedCount, null);
      assert.equal(result.situation.currentLocation, null);
      assert.equal(
        (
          await pool.query('SELECT status FROM gfl_shipments WHERE id=$1', [
            standalone.id,
          ])
        ).rows[0].status,
        'IN_TRANSIT',
      );
    },
  );
  await t.test(
    'applied 009/010 names and checksums remain unchanged',
    async () => {
      const before = (
        await pool.query(
          'SELECT name,checksum FROM gfl_migrations ORDER BY name',
        )
      ).rows;
      await migrate(pool);
      assert.deepEqual(
        (
          await pool.query(
            'SELECT name,checksum FROM gfl_migrations ORDER BY name',
          )
        ).rows,
        before,
      );
      const sql = await readFile(
        'backend/migrations/010_tracking_refresh_outcomes.sql',
        'utf8',
      );
      assert.equal(
        before.find((r) => r.name === '010_tracking_refresh_outcomes.sql')
          .checksum,
        createHash('sha256').update(sql).digest('hex'),
      );
      assert.equal(
        before.find((r) => r.name === '010_tracking_refresh_outcomes.sql')
          .checksum,
        'cd760a4549ad0db545a891c23c56317217b25bc7ebdaf7795e5103ab8c9e84d6',
      );
      await assert.rejects(
        pool.query(
          'UPDATE gfl_tracking_events SET raw_payload=$1 WHERE shipment_id=$2',
          [{}, shipment.id],
        ),
        /immutable/,
      );
      assert.ok(
        (await readShipmentTracking(pool, shipment.id, 'MOCK')).history.length >
          10,
      );
    },
  );
  // The next production-image gate expects the canonical TEST RFQ fixtures.
  await seedTestData(pool);
});
