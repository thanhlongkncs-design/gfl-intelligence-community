import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  normalizeTrackingEvents,
  trackingHash,
  mergeTrackingEvents,
  trackingMilestones,
  bookingEvidence,
  trackingStatus,
  forwardTrackingStatus,
  changedActualEvidence,
  compareItinerary,
  trackingMovements,
  bestTrackingEta,
  evaluateTrackingCutoffs,
  shipmentSituation,
  type TrackingBaseline,
  aggregateTrackingReferences,
  trackingTransportCorroboration,
  type TrackingReferenceEvidence,
  trackingEquipmentCoverage,
  trackingEquipmentStates,
  expectedEquipment,
} from '../shared/tracking.ts';

test('expected container totals: explicit staff provenance, immutable issued precedence and disagreement',()=>{
  assert.equal(expectedEquipment({expected_equipment_count:2}).source,'UNKNOWN','an unlabelled number is not an attestation');
  const staff={expected_equipment_count:2,expected_equipment_source:'STAFF_INPUT'};
  assert.deepEqual(expectedEquipment(staff),{count:2,source:'STAFF_INPUT',staffCount:2,quoteCount:undefined,disagreement:false});
  const issued={...staff,quote_revision_id:'issued',quote_snapshot:{revision:{issued_at:'2026-11-15',calculation:{quantity:3}},evidence:{quantity:3}}};
  assert.deepEqual(expectedEquipment(issued),{count:3,source:'ISSUED_QUOTE',staffCount:2,quoteCount:3,disagreement:true});
  assert.equal(expectedEquipment({...issued,quote_snapshot:{...issued.quote_snapshot,evidence:{quantity:4}}}).count,undefined,'inconsistent issued evidence cannot silently fall back to a staff number');
});
import { matchTrackingMovement } from '../shared/sourceMatching.ts';
import { shipmentSituationFacts } from '../shared/aiGrounding.ts';
import {
  HapagLloydTrackingAdapter,
  validateTrackingReference,
  TrackingRefreshFailure,
} from '../backend/carriers/hapagLloydTrackingAdapter.ts';
import { validateEnvironment } from '../backend/runtime.ts';

const raw = JSON.parse(
  await readFile(
    new URL(
      './fixtures/synthetic-carrier/track-trace-booking.json',
      import.meta.url,
    ),
    'utf8',
  ),
);
const at = '2026-11-12T12:00:00Z';
const equipmentRef = {
  carrierCode: 'HLCU',
  kind: 'EQUIPMENT',
  value: 'EXREF000013',
} as const;
const ref = {
  carrierCode: 'HLCU',
  kind: 'BOOKING',
  value: '97000003',
} as const;
const events = await normalizeTrackingEvents(raw, 'MOCK', at);
const movements = trackingMovements(events);
const baseline: TrackingBaseline = {
  source: 'UNIT_SYNTHETIC_BASELINE',
  recordedAt: at,
  legs: movements.map((m, index) => ({
    index,
    carrierCode: m.carrierCode,
    sourceMode: m.sourceMode,
    pol: m.pol,
    pod: m.pod,
    vesselName: m.vesselName,
    vesselImo: m.vesselImo,
    exportVoyage: m.exportVoyage,
    etd: m.etd,
    eta: m.eta,
  })),
  cutoffs: [{ code: 'FCL', at: '2026-11-06T00:00:00+07:00', pol: 'VNHPH' }],
};

test('synthetic 13-event fixture retains offsets, vessel legs, documents and classifiers', () => {
  assert.equal(events.length, 13);
  assert.equal(movements.length, 2);
  assert.equal(events[0].offset, '+07:00');
  assert.equal(events[4].offset, '+08:00');
  assert.equal(events[8].offset, '+03:00');
  assert.equal(events[12].offset, 'Z');
  assert.equal(events[0].isoEquipmentCode, '45GP');
  assert.ok(events[0].references.length);
  assert.ok(events[0].transportCall);
  assert.equal(events[4].location, 'MYTPP');
  assert.equal(bookingEvidence(events, ref), 'CARRIER_HAS_DATA');
  assert.equal(
    trackingStatus(events, 'VNHPH', 'SAJED', [equipmentRef], 1),
    'IN_TRANSIT',
  );
  assert.equal(
    bookingEvidence(events, { ...ref, value: 'unrelated' }),
    'PIC_ENTERED',
  );
  assert.equal(compareItinerary(baseline, events)[1].status, 'ON_TIME');
});
test('canonical hash, carrier-scoped identity, milestones and retained corrections', async () => {
  assert.equal(
    await trackingHash({ a: 1, b: 2 }),
    await trackingHash({ b: 2, a: 1 }),
  );
  const original = raw[4],
    revised = {
      ...original,
      eventDateTime: '2026-11-15T13:00:00+08:00',
      eventCreatedDateTime: '2026-11-12T13:00:00Z',
      eventClassifierCode: 'EST',
    };
  const [newEvent] = await normalizeTrackingEvents([revised], 'MOCK', at);
  assert.equal(newEvent.identity, events[4].identity);
  assert.notEqual(newEvent.contentHash, events[4].contentHash);
  assert.equal(newEvent.milestoneKey, events[4].milestoneKey);
  assert.equal(trackingMilestones([events[4], newEvent]).length, 1);
  assert.equal(mergeTrackingEvents(events, [newEvent], false).length, 13);
  assert.equal(mergeTrackingEvents(events, [newEvent], true).length, 1);
  assert.equal(
    mergeTrackingEvents([newEvent], [events[4]], false)[0].contentHash,
    newEvent.contentHash,
  );
  const noId = { ...original };
  delete noId.eventID;
  const [fallback] = await normalizeTrackingEvents([noId], 'MOCK', at),
    [other] = await normalizeTrackingEvents([noId], 'MOCK', at, 'OTHER');
  assert.match(fallback.identity, /hash:/);
  assert.notEqual(fallback.identity, other.identity);
});
test('ACT only, forward-only, removals and corrections flagged; ISSU TRD is not CONF BKG', async () => {
  assert.equal(
    changedActualEvidence(
      events,
      events.filter((e) => e.code !== 'LOAD'),
    ),
    true,
  );
  assert.equal(
    changedActualEvidence(
      events,
      events.filter((e) => e.classifier === 'ACT'),
    ),
    false,
  );
  assert.equal(
    forwardTrackingStatus(
      'ARRIVED',
      events,
      'VNHPH',
      'SAJED',
      [equipmentRef],
      1,
    ),
    'ARRIVED',
  );
  assert.equal(
    forwardTrackingStatus(
      'CANCELLED',
      events,
      'VNHPH',
      'SAJED',
      [equipmentRef],
      1,
    ),
    'CANCELLED',
  );
  assert.equal(
    trackingStatus(
      events.filter((e) => e.classifier === 'PLN'),
      'VNHPH',
      'SAJED',
      [equipmentRef],
      1,
    ),
    'BOOKED',
  );
  const [confirmed] = await normalizeTrackingEvents(
    [{ ...raw[12], shipmentEventTypeCode: 'CONF', documentTypeCode: 'BKG' }],
    'MOCK',
    at,
  );
  assert.equal(bookingEvidence([confirmed], ref), 'CARRIER_CONFIRMED');
  assert.equal(bookingEvidence([], ref), 'PIC_ENTERED');
  const delivery = {
    ...events[10],
    classifier: 'ACT' as const,
    emptyIndicator: 'EMPTY',
  };
  assert.equal(
    trackingStatus([delivery], 'VNHPH', 'SAJED', [equipmentRef], 1),
    'BOOKED',
  );
  assert.equal(
    trackingStatus(
      [{ ...delivery, emptyIndicator: 'LADEN' }],
      'VNHPH',
      'SAJED',
      [equipmentRef],
      1,
    ),
    'DELIVERED',
  );
  assert.equal(
    trackingStatus(
      [{ ...events[8], classifier: 'ACT' }],
      'VNHPH',
      'SAJED',
      [equipmentRef],
      1,
    ),
    'BOOKED',
  );
});
test('itinerary delta, vessel change, rollover, changed port; uncertainty fails closed', async () => {
  const changed = async (fn: (r: any) => void) => {
    const r = structuredClone(raw);
    fn(r);
    return normalizeTrackingEvents(r, 'MOCK', at);
  };
  const delay = await changed((r) => {
    r[8].eventDateTime = '2026-12-07T00:30:00+03:00';
    r[9].eventDateTime = '2026-12-07T06:30:00+03:00';
  });
  assert.equal(compareItinerary(baseline, delay)[1].status, 'DELAYED');
  assert.equal(compareItinerary(baseline, delay)[1].eta?.deltaHours, 24);
  const earlier = await changed((r) => {
    r[8].eventDateTime = '2026-12-05T00:30:00+03:00';
    r[9].eventDateTime = '2026-12-05T06:30:00+03:00';
  });
  assert.equal(compareItinerary(baseline, earlier)[1].status, 'EARLIER');
  const vessel = await changed((r) => {
    for (const i of [6, 7, 8, 9])
      r[i].transportCall.vessel.vesselIMONumber = '1234567';
  });
  assert.equal(compareItinerary(baseline, vessel)[1].status, 'VESSEL_CHANGED');
  const rolled = await changed((r) => {
    for (const i of [6, 7]) {
      r[i].transportCall.exportVoyageNumber = '420X';
      r[i].eventClassifierCode = 'ACT';
    }
    for (const i of [8, 9]) r[i].transportCall.importVoyageNumber = '420X';
  });
  assert.equal(compareItinerary(baseline, rolled)[1].status, 'ROLLED_OVER');
  const port = await changed((r) => {
    for (const i of [4, 5, 6, 7]) {
      if (r[i].eventLocation) r[i].eventLocation.UNLocationCode = 'SGSIN';
      r[i].transportCall.UNLocationCode = 'SGSIN';
    }
  });
  assert.equal(
    compareItinerary(baseline, port)[1].status,
    'TRANSSHIPMENT_PORT_CHANGED',
  );
  assert.deepEqual(compareItinerary(null, events), []);
  const ambiguous = [
    ...events,
    ...vessel.filter(
      (e) =>
        ['LOAD', 'DEPA', 'ARRI', 'DISC'].includes(e.code) &&
        e.vesselImo === '1234567',
    ),
  ];
  assert.equal(
    compareItinerary(baseline, ambiguous)[1].status,
    'NOT_YET_KNOWN',
  );
  assert.equal(
    compareItinerary(
      baseline,
      events.map((e) => ({ ...e, sourceMode: 'LIVE' })),
    )[0].status,
    'NOT_YET_KNOWN',
  );
  const m = movements[0];
  assert.equal(
    matchTrackingMovement({ ...m, exportVoyage: 'IMPORT_ONLY' }, m).matched,
    false,
  );
  assert.equal(
    matchTrackingMovement({ ...m, vesselImo: '9801024' }, m).matched,
    false,
  );
  assert.equal(
    matchTrackingMovement({ ...m, etd: '2025-01-01T00:00:00Z' }, m).matched,
    false,
  );
});
test('best ETA precedence, cutoffs and grounded summary remain source explicit', () => {
  const leg = baseline.legs[1],
    movement = movements[1];
  const estimate = {
    legIndex: 1,
    eta: '2026-12-06T03:00:00Z',
    observedAt: at,
    movement,
  };
  for (const [classifier, source] of [
    ['ACT', 'TNT_ACT'],
    ['EST', 'TNT_EST'],
    ['PLN', 'SCHEDULES_EST'],
  ] as const)
    assert.equal(
      bestTrackingEta(
        leg,
        { ...movement, arrival: { ...movement.arrival, classifier } },
        estimate,
        at,
      )?.source,
      source,
    );
  assert.equal(
    bestTrackingEta(leg, movement, undefined, at)?.source,
    'TNT_PLN',
  );
  assert.equal(
    bestTrackingEta(leg, undefined, undefined, at)?.source,
    'BASELINE',
  );
  assert.equal(
    bestTrackingEta({ ...leg, eta: undefined }, undefined, undefined, at),
    null,
  );
  assert.equal(
    evaluateTrackingCutoffs(baseline, events, at, [equipmentRef], 1)[0].status,
    'SATISFIED',
  );
  assert.equal(
    evaluateTrackingCutoffs(
      baseline,
      events.filter((e) => e.code !== 'GTIN'),
      at,
      [equipmentRef],
      1,
    )[0].status,
    'UNKNOWN',
  );
  const situation = shipmentSituation(
    baseline,
    events,
    [ref, equipmentRef],
    'MOCK',
    at,
    at,
    [],
    { expectedCount: 1 },
  );
  assert.equal(situation.currentLocation, 'VNHPH');
  assert.equal(situation.currentLeg, 0);
  assert.equal(situation.evidenceLevel, 'CARRIER_HAS_DATA');
  assert.ok(shipmentSituationFacts(situation).every((f) => f.includes('MOCK')));
  assert.deepEqual(
    shipmentSituationFacts({
      ...situation,
      freshness: { ...situation.freshness, tracking: null },
    }),
    [],
  );
});
test('malformed events and timezone-free timestamps rejected', async () => {
  for (const value of [
    {},
    [{ ...raw[0], eventDateTime: '2026-11-12T12:00:00' }],
    [{ ...raw[0], eventClassifierCode: 'UNKNOWN' }],
  ])
    await assert.rejects(normalizeTrackingEvents(value, 'MOCK', at));
});
test('YAML length-based references accept non-ISO equipment; no control characters', () => {
  for (const [kind, max] of [
    ['BOOKING', 35],
    ['BL', 20],
    ['EQUIPMENT', 15],
  ] as const) {
    assert.equal(
      validateTrackingReference({ ...ref, kind, value: 'A'.repeat(max) }).value
        .length,
      max,
    );
    assert.throws(() =>
      validateTrackingReference({ ...ref, kind, value: 'A'.repeat(max + 1) }),
    );
  }
  assert.equal(
    validateTrackingReference({
      ...ref,
      kind: 'EQUIPMENT',
      value: 'SMDG-NONISO',
    }).value,
    'SMDG-NONISO',
  );
  for (const value of ['', 'a\nb'])
    assert.throws(() => validateTrackingReference({ ...ref, value }));
});
test('adapter HTTP no-data, errors, quota and incremental query; no caching/automatic retries', async () => {
  let now = Date.parse(at),
    calls = 0,
    url = '',
    headers: HeadersInit | undefined;
  const adapter = (
    status: number,
    body: unknown = raw,
    extra: Record<string, string> = {},
  ) =>
    new HapagLloydTrackingAdapter({
      mode: 'LIVE',
      clientId: 'synthetic',
      clientSecret: 'synthetic-secret',
      now: () => now,
      fetchImpl: async (u, init) => {
        calls++;
        url = String(u);
        headers = init?.headers;
        return new Response(
          [204].includes(status) ? null : JSON.stringify(body),
          { status, headers: extra },
        );
      },
    });
  for (const status of [204, 404]) {
    const r = await adapter(status).refresh(ref);
    assert.deepEqual(r.events, []);
    assert.equal(r.cost, 1);
  }
  for (const status of [400, 401, 403, 429, 500])
    await assert.rejects(
      adapter(status).refresh(ref),
      (e) => e instanceof Error && /theo dõi|không rõ ràng/.test(e.message),
    );
  const a = adapter(200);
  await a.refresh(ref, '2026-11-10T00:00:00Z');
  assert.equal(
    new URL(url).searchParams.get('eventCreatedDateTime:gte'),
    '2026-11-10T00:00:00Z',
  );
  assert.equal(
    (headers as Record<string, string>)['X-IBM-Client-Secret'],
    'synthetic-secret',
  );
  const before = calls;
  await assert.rejects(a.refresh(ref));
  assert.equal(calls, before);
  assert.equal(a.getUsage().usedLast24h, 1);
  now += 60000;
  await a.refresh(ref);
  assert.equal(calls, before + 1);
  assert.equal(a.getUsage().cachedResponses, 0);
  assert.equal(a.getUsage().carrierReported, undefined);
  await assert.rejects(
    adapter(200, raw, { 'next-page-cursor': 'more' }).refresh(ref),
  );
  await assert.rejects(
    adapter(200, [{ ...raw[0], documentReferences: [] }]).refresh(ref),
  );
  const mock = new HapagLloydTrackingAdapter({
    mode: 'MOCK',
    fetchImpl: async () => {
      throw new Error('network forbidden');
    },
  });
  assert.deepEqual((await mock.refresh(ref)).events, []);
  assert.equal(mock.getUsage().usedLast24h, 0);
});
test('TRACKING LIVE requires operational LIVE data and rejects malformed mode', () => {
  assert.throws(() =>
    validateEnvironment('web', {
      GFL_APP_MODE: 'operational',
      GFL_DATA_MODE: 'TEST',
      HAPAG_LLOYD_TRACKING_MODE: 'LIVE',
    }),
  );
  assert.throws(() =>
    validateEnvironment('web', { HAPAG_LLOYD_TRACKING_MODE: 'TYPO' }),
  );
});

test('cutoff cannot be closed by another source mode or carrier', () => {
  assert.equal(
    evaluateTrackingCutoffs(
      baseline,
      events.map((e) => ({ ...e, sourceMode: 'LIVE' })),
      at,
      [equipmentRef],
      1,
    )[0].status,
    'UNKNOWN',
  );
  assert.equal(
    evaluateTrackingCutoffs(
      baseline,
      events.map((e) => ({ ...e, carrierCode: 'OTHER' })),
      at,
      [equipmentRef],
      1,
    )[0].status,
    'UNKNOWN',
  );
});

test('container lookup links reference-anchored transport events, rejects another container', async () => {
  const reference = {
    ...ref,
    kind: 'EQUIPMENT' as const,
    value: 'EXREF000013',
  };
  const adapter = new HapagLloydTrackingAdapter({
    mode: 'MOCK',
    mockEvents: raw,
  });
  assert.equal((await adapter.refresh(reference)).events.length, 13);
  const unrelated = structuredClone(raw);
  unrelated[2].equipmentReference = 'OTHER000001';
  await assert.rejects(
    new HapagLloydTrackingAdapter({
      mode: 'MOCK',
      mockEvents: unrelated,
    }).refresh(reference),
    /không khớp/,
  );
  const noAnchor = raw.filter((e: any) => e.eventType === 'TRANSPORT');
  await assert.rejects(
    new HapagLloydTrackingAdapter({
      mode: 'MOCK',
      mockEvents: noAnchor,
    }).refresh(reference),
    /không khớp/,
  );
  const bl = {
    ...raw[12],
    documentID: 'SYNTHETIC-BL',
    documentTypeCode: 'TRD',
  };
  assert.equal(
    (
      await new HapagLloydTrackingAdapter({
        mode: 'MOCK',
        mockEvents: [bl],
      }).refresh({ ...ref, kind: 'BL', value: 'SYNTHETIC-BL' })
    ).events.length,
    1,
  );
});

test('a saved plan alone is not a current movement or carrier booking evidence', () => {
  const summary = shipmentSituation(baseline, [], ref, 'MOCK', null, at, [], {
    expectedCount: 1,
  });
  assert.equal(summary.currentLeg, null);
  assert.equal(summary.currentLocation, null);
  assert.equal(summary.evidenceLevel, 'PIC_ENTERED');
  assert.equal(summary.bestEta?.source, 'BASELINE');
});

test('missing ports, source or placeholder voyage never match a movement', () => {
  const m = movements[0];
  for (const fields of [
    { pol: '' },
    { pod: '' },
    { sourceMode: '' },
    { exportVoyage: 'TBA' },
  ])
    assert.equal(
      matchTrackingMovement({ ...m, ...fields }, { ...m, ...fields }).matched,
      false,
    );
});

test('conflicting same-ID, same-created-time response is ambiguous, never array-order authority', async () => {
  const changed = { ...raw[2], eventDateTime: '2026-11-10T09:00:00+07:00' };
  const adapter = new HapagLloydTrackingAdapter({
    mode: 'MOCK',
    mockEvents: [raw[2], changed],
  });
  await assert.rejects(adapter.refresh(ref), /nhiều phiên bản/);
});

test('a changed final destination is not relabelled as a changed transshipment port', async () => {
  const response = structuredClone(raw);
  for (const i of [8, 9]) {
    response[i].transportCall.UNLocationCode = 'SGSIN';
    if (response[i].eventLocation)
      response[i].eventLocation.UNLocationCode = 'SGSIN';
  }
  const changed = await normalizeTrackingEvents(response, 'MOCK', at);
  assert.equal(compareItinerary(baseline, changed)[1].status, 'NOT_YET_KNOWN');
});

test('SHIPMENT classifier follows YAML ACT-only; planned confirmation cannot upgrade evidence', async () => {
  await assert.rejects(
    normalizeTrackingEvents(
      [
        {
          ...raw[12],
          shipmentEventTypeCode: 'CONF',
          documentTypeCode: 'BKG',
          eventClassifierCode: 'PLN',
        },
      ],
      'MOCK',
      at,
    ),
  );
  assert.equal(
    bookingEvidence(
      [{ ...events[12], code: 'CONF', documentType: 'BKG', classifier: 'PLN' }],
      ref,
    ),
    'CARRIER_HAS_DATA',
  );
});

test('a reused container spanning multiple bookings is not linked to one shipment', async () => {
  const other = {
    ...raw[0],
    eventID: 'synthetic-other-booking',
    documentReferences: [
      { documentReferenceType: 'BKG', documentReferenceValue: '90000002' },
    ],
  };
  const adapter = new HapagLloydTrackingAdapter({
    mode: 'MOCK',
    mockEvents: [raw[0], other],
  });
  await assert.rejects(
    adapter.refresh({ ...ref, kind: 'EQUIPMENT', value: 'EXREF000013' }),
    /nhiều booking/,
  );
});

test('container/B-L responses can confirm only an explicitly attached matching booking', async () => {
  const confirmed = await normalizeTrackingEvents(
    [{ ...raw[12], shipmentEventTypeCode: 'CONF', documentTypeCode: 'BKG' }],
    'MOCK',
    at,
  );
  const equipment = {
    ...ref,
    kind: 'EQUIPMENT' as const,
    value: 'EXREF000013',
  };
  assert.equal(
    shipmentSituation(null, confirmed, [equipment, ref], 'MOCK', at, at, [], {
      expectedCount: 1,
    }).evidenceLevel,
    'CARRIER_CONFIRMED',
  );
  assert.equal(
    shipmentSituation(
      null,
      confirmed,
      [equipment, { ...ref, value: 'unrelated' }],
      'MOCK',
      at,
      at,
      [],
      { expectedCount: 1 },
    ).evidenceLevel,
    'PIC_ENTERED',
  );
  assert.equal(
    shipmentSituation(null, confirmed, equipment, 'MOCK', at, at, [], {
      expectedCount: 1,
    }).evidenceLevel,
    'PIC_ENTERED',
  );
});

test('review: vessel movement is not equipment status or location; rollover does not corroborate old voyage', async () => {
  const arrival = { ...events[8], classifier: 'ACT' as const };
  assert.equal(
    trackingStatus([arrival], 'VNHPH', 'SAJED', [equipmentRef], 1),
    'BOOKED',
  );
  assert.equal(
    trackingStatus([events[2], arrival], 'VNHPH', 'SAJED', [equipmentRef], 1),
    'IN_TRANSIT',
  );
  const loaded = { ...events[6], classifier: 'ACT' as const };
  assert.deepEqual(
    trackingTransportCorroboration([loaded, arrival], [equipmentRef])[0]
      .equipment,
    [equipmentRef.value],
  );
  assert.deepEqual(
    trackingTransportCorroboration(
      [loaded, { ...loaded, vesselImo: '1234567' }, arrival],
      [equipmentRef],
    )[0].equipment,
    [],
  );
  const rolled = {
    ...loaded,
    identity: 'rolled',
    eventTime: '2026-11-24T00:00:00Z',
    exportVoyage: 'NEXT',
    vesselImo: '1234567',
  };
  assert.deepEqual(
    trackingTransportCorroboration(
      [events[2], loaded, rolled, arrival],
      [equipmentRef],
    )[0].equipment,
    [],
  );
  assert.equal(
    trackingStatus(
      [events[2], loaded, rolled, arrival],
      'VNHPH',
      'SAJED',
      [equipmentRef],
      1,
    ),
    'IN_TRANSIT',
  );
  const summary = shipmentSituation(
    baseline,
    [events[2], loaded, rolled, arrival],
    [ref, equipmentRef],
    'MOCK',
    at,
    at,
    [],
    { expectedCount: 1 },
  );
  assert.equal(summary.currentLocation, 'MYTPP');
  assert.equal(trackingStatus([events[2]], 'VNHPH', 'SAJED', [], 1), 'BOOKED');
  assert.equal(
    shipmentSituation(
      null,
      [arrival],
      [ref, equipmentRef],
      'MOCK',
      at,
      at,
      [],
      { expectedCount: 1 },
    ).currentLocation,
    null,
  );
  assert.equal(
    trackingStatus(
      [{ ...events[9], classifier: 'ACT' }],
      'VNHPH',
      'SAJED',
      [equipmentRef],
      1,
    ),
    'ARRIVED',
  );
  assert.equal(
    trackingStatus(
      [{ ...events[5], classifier: 'ACT' }],
      'VNHPH',
      'SAJED',
      [equipmentRef],
      1,
    ),
    'BOOKED',
  );
  assert.equal(
    forwardTrackingStatus(
      'ARRIVED',
      [events[2]],
      'VNHPH',
      'SAJED',
      [equipmentRef],
      1,
    ),
    'ARRIVED',
  );
});

const snapshot = (
  reference: TrackingReferenceEvidence['reference'],
  data: typeof events,
  observedAt = at,
): TrackingReferenceEvidence => ({
  reference,
  events: data,
  observedAt,
  attemptedAt: observedAt,
  outcome: 'COMPLETE',
  estimates: [],
});
test('review: aggregate connected BOOKING/BL/EQUIPMENT evidence; empty/unknown lookup never clears another reference', async () => {
  const confirmed = await normalizeTrackingEvents(
    [
      {
        ...raw[12],
        eventID: 'review-confirmation',
        shipmentEventTypeCode: 'CONF',
        documentTypeCode: 'BKG',
        documentReferences: [
          ...raw[12].documentReferences,
          { documentReferenceType: 'TRD', documentReferenceValue: 'SYN-BL' },
        ],
      },
    ],
    'MOCK',
    at,
  );
  const booking = snapshot(ref, [...events, ...confirmed]);
  const bl = snapshot(
    { ...ref, kind: 'BL', value: 'SYN-BL' },
    confirmed,
    '2026-11-12T13:00:00Z',
  );
  const empty = {
    ...snapshot(equipmentRef, [], '2026-11-12T14:00:00Z'),
    outcome: 'NO_NEW_DATA' as const,
  };
  const aggregate = aggregateTrackingReferences([booking, bl, empty], 'MOCK');
  assert.equal(aggregate.ambiguous, false);
  assert.equal(aggregate.events.length, 14);
  assert.equal(
    shipmentSituation(
      null,
      aggregate.events,
      [ref, equipmentRef],
      'MOCK',
      aggregate.observedAt,
      at,
      [],
      { expectedCount: 1 },
    ).evidenceLevel,
    'CARRIER_CONFIRMED',
  );
  assert.equal(aggregate.observedAt, '2026-11-12T13:00:00Z');
  assert.equal(
    aggregate.evidence.find((e) => e.identity === confirmed[0].identity)
      ?.origins.length,
    2,
  );
  const withoutBooking = aggregateTrackingReferences(
    [{ ...booking, events: [] }, bl, empty],
    'MOCK',
  );
  assert.equal(withoutBooking.events.length, 1);
  assert.equal(withoutBooking.events[0].code, 'CONF');
});
test('review: unrelated bookings, disconnected/reused equipment and conflicting carrier records stay ambiguous', async () => {
  const other = await normalizeTrackingEvents(
    [
      {
        ...raw[2],
        eventID: 'other',
        documentReferences: [
          { documentReferenceType: 'BKG', documentReferenceValue: '90000002' },
        ],
      },
    ],
    'MOCK',
    at,
  );
  assert.equal(
    aggregateTrackingReferences(
      [snapshot(ref, events), snapshot(equipmentRef, other)],
      'MOCK',
    ).ambiguous,
    true,
  );
  const conflict = {
    ...events[2],
    contentHash: 'conflicting',
    eventTime: '2026-11-10T10:00:00+07:00',
  };
  const ambiguous = aggregateTrackingReferences(
    [snapshot(ref, events), snapshot(equipmentRef, [conflict])],
    'MOCK',
  );
  assert.equal(ambiguous.ambiguous, true);
  assert.deepEqual(ambiguous.events, []);
  assert.equal(
    aggregateTrackingReferences(
      [
        snapshot(ref, events),
        snapshot(equipmentRef, [{ ...events[2], documentReferences: [] }]),
      ],
      'MOCK',
    ).ambiguous,
    true,
  );
  assert.equal(
    aggregateTrackingReferences(
      [
        snapshot(
          ref,
          events.map((e) => ({ ...e, sourceMode: 'LIVE' })),
        ),
      ],
      'MOCK',
    ).ambiguous,
    true,
  );
  const revision = {
    ...events[2],
    createdAt: '2026-11-13T00:00:00Z',
    contentHash: 'newer',
  };
  const newer = aggregateTrackingReferences(
    [snapshot(ref, events), snapshot(equipmentRef, [revision])],
    'MOCK',
  );
  assert.equal(newer.ambiguous, false);
  assert.equal(
    newer.events.find((e) => e.identity === revision.identity)?.contentHash,
    'newer',
  );
});
test('review: adapter distinguishes complete 200-empty, uncertain 404/204 and failed/partial observations', async () => {
  for (const status of [200, 204, 404, 500]) {
    const adapter = new HapagLloydTrackingAdapter({
      mode: 'LIVE',
      clientId: 'synthetic',
      clientSecret: 'synthetic',
      fetchImpl: async () =>
        new Response(status === 204 ? null : JSON.stringify([]), { status }),
    });
    if (status === 500)
      await assert.rejects(
        adapter.refresh(ref),
        (e) =>
          e instanceof TrackingRefreshFailure &&
          e.observation.httpStatus === 500 &&
          e.observation.cost === 1 &&
          e.observation.outcome === 'FAILED',
      );
    else {
      const result = await adapter.refresh(ref);
      assert.equal(result.outcome, status === 200 ? 'COMPLETE' : 'NO_NEW_DATA');
      assert.equal(result.status, status);
    }
  }
  const partial = new HapagLloydTrackingAdapter({
    mode: 'LIVE',
    clientId: 'synthetic',
    clientSecret: 'synthetic',
    fetchImpl: async () =>
      new Response(JSON.stringify(raw), {
        headers: { 'next-page-cursor': 'next' },
      }),
  });
  await assert.rejects(
    partial.refresh(ref),
    (e) =>
      e instanceof TrackingRefreshFailure &&
      e.observation.httpStatus === 200 &&
      e.observation.outcome === 'PARTIAL',
  );
});

test('review: bare rel=next and HTTP 206 are incomplete memberships too', async () => {
  for (const [status, headers] of [
    [200, { Link: '<https://example.invalid/events?page=2>; rel=next' }],
    [206, {}],
  ] as const) {
    const adapter = new HapagLloydTrackingAdapter({
      mode: 'LIVE',
      clientId: 'synthetic',
      clientSecret: 'synthetic',
      fetchImpl: async () =>
        new Response(JSON.stringify(raw), { status, headers }),
    });
    await assert.rejects(
      adapter.refresh(ref),
      (e) =>
        e instanceof TrackingRefreshFailure &&
        e.observation.outcome === 'PARTIAL',
    );
  }
});

test('subsequent review: discharge ends LOAD corroboration for a later vessel ARRI', () => {
  const load = { ...events[6], classifier: 'ACT' as const };
  const disc = {
    ...events[9],
    classifier: 'ACT' as const,
    eventTime: '2026-12-06T06:30:00+03:00',
  };
  const later = {
    ...events[8],
    classifier: 'ACT' as const,
    eventTime: '2026-12-07T00:00:00+03:00',
  };
  assert.deepEqual(
    trackingTransportCorroboration([load, disc, later], [equipmentRef])[0]
      .equipment,
    [],
  );
});

test('subsequent review: whole-shipment arrival/delivery and location require all expected containers', () => {
  const second = { ...equipmentRef, value: 'SYNU0000002' };
  const refs = [equipmentRef, second];
  const loadA = events[2],
    loadB = { ...loadA, equipment: second.value, identity: 'load-B' };
  const discA = { ...events[9], classifier: 'ACT' as const };
  const outA = {
    ...events[10],
    classifier: 'ACT' as const,
    emptyIndicator: 'LADEN',
  };
  const partial = [loadA, loadB, discA, outA];
  assert.equal(
    trackingStatus(partial, 'VNHPH', 'SAJED', refs, 2),
    'IN_TRANSIT',
  );
  assert.equal(
    trackingStatus(
      [loadA, { ...loadA, sourceMode: 'LIVE' }],
      'VNHPH',
      'SAJED',
      [equipmentRef],
      1,
    ),
    'BOOKED',
  );
  const situation = shipmentSituation(
    baseline,
    partial,
    [ref, ...refs],
    'MOCK',
    at,
    at,
    [],
    { expectedCount: 2 },
  );
  assert.equal(situation.currentLocation, null);
  assert.equal(situation.currentLeg, null);
  assert.deepEqual(
    situation.equipmentStates.map((e) => e.status),
    ['DELIVERED', 'IN_TRANSIT'],
  );
  assert.deepEqual(
    situation.equipmentStates.map((e) => e.currentLocation),
    ['SAJED', 'VNHPH'],
  );
  assert.notEqual(situation.bestEta?.source, 'TNT_ACT');
  const discB = {
    ...discA,
    equipment: second.value,
    identity: 'disc-B',
    eventTime: '2026-12-07T06:30:00+03:00',
  };
  const arrived = [...partial, discB];
  assert.equal(trackingStatus(arrived, 'VNHPH', 'SAJED', refs, 2), 'ARRIVED');
  assert.equal(
    shipmentSituation(baseline, arrived, [ref, ...refs], 'MOCK', at, at, [], {
      expectedCount: 2,
    }).currentLocation,
    'SAJED',
  );
  const outB = {
    ...outA,
    equipment: second.value,
    identity: 'out-B',
    eventTime: '2026-12-08T06:30:00+03:00',
  };
  assert.equal(
    trackingStatus([...arrived, outB], 'VNHPH', 'SAJED', refs, 2),
    'DELIVERED',
  );
  assert.notEqual(
    trackingStatus([...arrived, outB], 'VNHPH', 'SAJED', refs),
    'DELIVERED',
  );
  assert.equal(
    shipmentSituation(baseline, partial, [ref, ...refs], 'MOCK', at, at)
      .currentLocation,
    null,
  );
  assert.equal(
    trackingEquipmentCoverage([equipmentRef], 2).reason,
    'MISSING_REFERENCES',
  );
  assert.equal(trackingEquipmentCoverage(refs, 1).reason, 'COUNT_MISMATCH');
  assert.equal(trackingEquipmentCoverage(refs).reason, 'UNKNOWN_TOTAL');
  assert.equal(
    trackingEquipmentCoverage([equipmentRef, equipmentRef], 2).complete,
    false,
  );
  assert.equal(
    forwardTrackingStatus('ARRIVED', partial, 'VNHPH', 'SAJED', refs, 2),
    'ARRIVED',
  );
});

test('subsequent review: cutoff closes only for every scoped container; missing coverage stays unknown', () => {
  const second = { ...equipmentRef, value: 'SYNU0000002' },
    refs = [equipmentRef, second];
  const gateA = events[1],
    gateB = { ...gateA, equipment: second.value, identity: 'gate-B' };
  const cutoff = (
    data: typeof events,
    attached = refs,
    total: number | undefined = 2,
    time = at,
  ) => evaluateTrackingCutoffs(baseline, data, time, attached, total)[0];
  assert.equal(cutoff([gateA]).status, 'UNKNOWN');
  assert.equal(cutoff([gateA]).missingEquipment[0].value, second.value);
  assert.equal(
    cutoff([gateA], refs, 2, '2026-11-05T00:00:00Z').status,
    'PENDING',
  );
  assert.equal(cutoff([gateA, gateB]).status, 'SATISFIED');
  assert.equal(
    cutoff([
      gateA,
      gateB,
      { ...gateA, equipment: 'SYNU0000003', identity: 'extra' },
    ]).status,
    'UNKNOWN',
  );
  assert.equal(cutoff([gateA, gateB], [equipmentRef], 2).status, 'UNKNOWN');
  assert.equal(
    evaluateTrackingCutoffs(baseline, [gateA, gateB], at, refs)[0].status,
    'UNKNOWN',
  );
  assert.equal(
    cutoff([gateA, { ...gateB, equipment: 'UNATTACHED' }]).status,
    'UNKNOWN',
  );
  for (const change of [
    { sourceMode: 'LIVE' as const },
    { classifier: 'PLN' as const },
    { location: 'MYTPP' },
    { emptyIndicator: 'EMPTY' },
    { carrierCode: 'OTHER' },
  ])
    assert.equal(cutoff([gateA, { ...gateB, ...change }]).status, 'UNKNOWN');
  assert.equal(
    cutoff([gateA, { ...gateB, eventTime: '2026-11-07T00:00:00+07:00' }])
      .status,
    'MISSED',
  );
  const missing = shipmentSituation(
    baseline,
    [gateA],
    [ref, ...refs],
    'MOCK',
    at,
    at,
    [],
    { expectedCount: 2 },
  );
  assert.ok(missing.exceptions.includes('CUTOFF_UNVERIFIED:FCL'));
  assert.ok(!missing.exceptions.includes('MISSED_CUTOFF:FCL'));
});

test('subsequent review: only a new LOAD after discharge can restore vessel corroboration', () => {
  const load = { ...events[6], classifier: 'ACT' as const };
  const disc = {
    ...events[9],
    classifier: 'ACT' as const,
    eventTime: '2026-12-06T06:30:00+03:00',
  };
  const later = {
    ...events[8],
    classifier: 'ACT' as const,
    eventTime: '2026-12-07T00:00:00+03:00',
  };
  const earlier = { ...later, eventTime: '2026-12-05T00:00:00+03:00' };
  assert.deepEqual(
    trackingTransportCorroboration([load, disc, earlier], [equipmentRef])[0]
      .equipment,
    [equipmentRef.value],
  );
  assert.deepEqual(
    trackingTransportCorroboration([load, disc, later], [equipmentRef])[0]
      .equipment,
    [],
  );
  const reload = {
    ...load,
    eventTime: '2026-12-06T12:00:00+03:00',
    identity: 'reload',
  };
  assert.deepEqual(
    trackingTransportCorroboration(
      [load, disc, reload, later],
      [equipmentRef],
    )[0].equipment,
    [equipmentRef.value],
  );
  assert.deepEqual(
    trackingTransportCorroboration(
      [load, { ...disc, code: 'GTOT' }, later],
      [equipmentRef],
    )[0].equipment,
    [],
  );
});
