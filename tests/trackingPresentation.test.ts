/**
 * B4b — presentation of the server-authoritative ShipmentSituation: timeline
 * precedence, labels, freshness, exceptions and Copilot/Monitoring lines. The
 * presentation never adds evidence the situation does not carry.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  TRACKING_COVERAGE_UNCERTAINTY,
  normalizeTrackingEvents,
  shipmentSituation,
  trackingMovements,
  type TrackingBaseline,
  type TrackingEvent,
  type TrackingReference,
} from '../shared/tracking.ts';
import {
  buildShipmentTimeline,
  compactMilestoneKeys,
  formatTrackingTime,
  shipmentSituationLineText,
  shipmentSituationLines,
  summarizeShipmentSituation,
  trackingDeltaLabel,
  trackingExceptionView,
  trackingFreshness,
  trackingEventLabel,
} from '../shared/trackingPresentation.ts';
import { buildOperationalPresentation } from '../shared/operationalPresentation.ts';
import { shipmentSituationFacts } from '../shared/aiGrounding.ts';
import { ShipmentSituationCard, ShipmentTimeline } from '../frontend/src/components/ShipmentTimeline.tsx';
import { ShipmentSituationLine } from '../frontend/src/components/ShipmentSummary.tsx';
import { findActiveMonitor, monitorBaselineForUpdate } from '../frontend/src/api/operationsApi.ts';
import { quotaText, refreshErrorText, refreshFeedback } from '../frontend/src/components/ShipmentTrackingPanel.tsx';
import { OperationError } from '../frontend/src/api/operationsApi.ts';

const raw = JSON.parse(
  await readFile(new URL('./fixtures/synthetic-carrier/track-trace-booking.json', import.meta.url), 'utf8'),
);
const at = '2026-11-12T12:00:00Z';
const now = Date.parse(at);
test('staff-attested totals stay labelled and cannot invent carrier events, positions or booking confirmation',()=>{
  const equipmentExpectation={count:2,source:'STAFF_INPUT' as const,staffCount:2,quoteCount:undefined,disagreement:false};
  const situation=shipmentSituation(null,[],[],'MOCK',null,at,[],{expectedCount:2,equipmentExpectation});
  const view=summarizeShipmentSituation(situation,now);
  assert.match(view.containerCount,/0\/2.*PIC xác nhận · STAFF_INPUT/);
  assert.match(view.coverage,/STAFF_INPUT/);
  assert.equal(situation.currentLocation,null);assert.equal(situation.evidenceLevel,'PIC_ENTERED');
  assert.equal(situation.nextMilestone,null);assert.equal(situation.bestEta,null);
  const mismatch=shipmentSituation(null,[],[],'MOCK',null,at,[],{expectedCount:3,equipmentExpectation:{...equipmentExpectation,count:3,source:'ISSUED_QUOTE',quoteCount:3,disagreement:true}});
  const warning=summarizeShipmentSituation(mismatch,now).attention.find(a=>a.exception?.startsWith('EXPECTED_EQUIPMENT_COUNT_MISMATCH'));
  assert.match(warning?.label||'',/PIC 2.*STAFF_INPUT.*báo giá đã phát hành 3/);
});
const booking = { carrierCode: 'HLCU', kind: 'BOOKING', value: '97000003' } as const;
const container = { carrierCode: 'HLCU', kind: 'EQUIPMENT', value: 'EXREF000013' } as const;
const events = await normalizeTrackingEvents(raw, 'MOCK', at);
const movements = trackingMovements(events);
const baseline: TrackingBaseline = {
  source: 'ISSUED_QUOTE_SNAPSHOT',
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
  cutoffs: [],
};
const situationOf = (list: TrackingEvent[], refs: TrackingReference[] = [booking, container], observed: string | null = at, expectedCount = 1) =>
  shipmentSituation(baseline, list, refs, 'MOCK', observed, at, [], {
    expectedCount,
    pol: 'VNHPH',
    pod: 'SAJED',
    storedStatus: 'IN_TRANSIT',
  });

test('T1. timeline: one entry per milestone, ACT > EST > PLN, alternatives kept, carrier offsets kept', () => {
  const situation = situationOf(events);
  const t = buildShipmentTimeline({ baseline, situation, events, references: [booking, container], now });
  assert.equal(t.planLabel, 'Kế hoạch theo báo giá đã phát hành');
  assert.equal(t.legs.length, 2);
  assert.equal(t.milestones.length, new Set(events.map((e) => e.milestoneKey)).size);
  // Chronological, with the carrier's own wall-clock and offset.
  const times = t.milestones.map((m) => Date.parse(m.at));
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
  const load = t.milestones.find((m) => m.code === 'LOAD' && m.location === 'VNHPH')!;
  assert.equal(load.classifier, 'ACT');
  assert.equal(formatTrackingTime(load.at), '10/11/2026 07:38 (UTC+7)');
  assert.equal(load.label, 'Xếp lên tàu');
  assert.equal(load.unattachedEquipment, false);

  // Add EST and ACT revisions to a planned arrival: ACT wins, EST/PLN stay visible.
  const arri = events.find((e) => e.code === 'ARRI' && e.location === 'MYTPP')!;
  const est = { ...arri, identity: arri.identity + ':est', classifier: 'EST' as const, eventTime: '2026-11-14T18:00:00+08:00', createdAt: '2026-11-12T01:00:00Z' };
  const act = { ...arri, identity: arri.identity + ':act', classifier: 'ACT' as const, eventTime: '2026-11-14T20:00:00+08:00', createdAt: '2026-11-12T02:00:00Z' };
  const t2 = buildShipmentTimeline({ baseline, situation, events: [...events, est, act], references: [booking, container], now });
  const m = t2.milestones.find((x) => x.key === arri.milestoneKey)!;
  assert.equal(m.classifier, 'ACT');
  assert.equal(m.at, act.eventTime);
  assert.deepEqual(m.alternatives.map((a) => a.classifier), ['EST', 'PLN']);
  // EST beats PLN when there is no ACT.
  const t3 = buildShipmentTimeline({ baseline, situation, events: [...events, est], references: [], now });
  assert.equal(t3.milestones.find((x) => x.key === arri.milestoneKey)!.classifier, 'EST');
  // Equipment events for a container that is not attached are flagged, not hidden.
  assert.ok(t3.milestones.some((x) => x.code === 'LOAD' && x.unattachedEquipment));
});

test('T2. summary: evidenced location/ETA only; unknown and plan-only states are explicit', () => {
  const view = summarizeShipmentSituation(situationOf(events), now);
  assert.equal(view.location, 'VNHPH');
  assert.ok(view.eta);
  assert.equal(view.freshness.never, false);
  assert.match(view.evidence, /Hãng có dữ liệu|Hãng đã xác nhận|PIC nhập/);

  // No observation at all: no location, ETA is the saved plan and labelled as such.
  const none = summarizeShipmentSituation(situationOf([], [], null, 1), now);
  assert.equal(none.location, null);
  assert.equal(none.freshness.never, true);
  assert.equal(none.eta?.fromCarrier, false);
  assert.match(none.eta!.sourceLabel, /chưa có cập nhật từ hãng/);
  assert.equal(none.evidence, 'PIC nhập — chưa có xác nhận booking từ hãng');

  // Two containers with different ACT locations: no shipment-wide location.
  const other = events
    .filter((e) => e.equipment === 'EXREF000013' && e.classifier === 'ACT')
    .map((e) => ({ ...e, identity: e.identity + ':2', milestoneKey: e.milestoneKey + ':2', equipment: 'SYNU0000002', location: 'VNSGN' }));
  const two = situationOf(
    [...events, ...other.filter((e) => e.code !== 'LOAD')],
    [booking, container, { carrierCode: 'HLCU', kind: 'EQUIPMENT', value: 'SYNU0000002' }],
    at,
    2,
  );
  const twoView = summarizeShipmentSituation(two, now);
  assert.equal(twoView.location, null);
  assert.ok(twoView.uncertainty.length > 0);
  const line = renderToStaticMarkup(React.createElement(ShipmentSituationLine, { situation: two, now }));
  assert.doesNotMatch(line, /Tại /, 'no location without shipment-wide evidence');
  assert.match(line, /ETA cảng đích/);
});

test('T3. labels: exceptions, deltas, freshness and stale data', () => {
  assert.equal(trackingExceptionView('DELAYED:LEG_2').label, 'ETA chặng 2 muộn hơn kế hoạch');
  assert.equal(trackingExceptionView('DELAYED:LEG_2').tone, 'danger');
  assert.equal(trackingExceptionView('ROLLED_OVER').tone, 'danger');
  assert.match(trackingExceptionView('VESSEL_CHANGED').label, /Tàu khác/);
  assert.match(trackingExceptionView('TRACKING_REFERENCE_AMBIGUOUS').label, /mâu thuẫn/);
  assert.match(trackingExceptionView('MISSED_CUTOFF:FCL').label, /hạ bãi/);
  assert.match(trackingExceptionView('SOMETHING_NEW').label, /Cần đối chiếu \(SOMETHING_NEW\)/);
  assert.equal(trackingDeltaLabel(36), 'Muộn 1,5 ngày (36 giờ) so với kế hoạch');
  assert.equal(trackingDeltaLabel(-5), 'Sớm 5 giờ so với kế hoạch');
  assert.equal(trackingDeltaLabel(0.2), 'Đúng kế hoạch');
  assert.equal(trackingDeltaLabel(undefined), undefined);
  assert.equal(trackingFreshness(null, now).never, true);
  assert.equal(trackingFreshness('2026-11-12T10:00:00Z', now).stale, false);
  const stale = trackingFreshness('2026-11-10T10:00:00Z', now);
  assert.equal(stale.stale, true);
  assert.match(stale.label, /dữ liệu cũ/);
  assert.equal(formatTrackingTime('2026-11-10T10:11:36Z'), '10/11/2026 10:11 (UTC)');
  assert.equal(formatTrackingTime('2026-11-10T10:11:36.000Z'), '10/11/2026 10:11 (UTC)');
  assert.equal(formatTrackingTime('2026-12-06T00:30:00+05:30'), '06/12/2026 00:30 (UTC+5:30)');
  assert.equal(formatTrackingTime(undefined), 'Chưa rõ');
});

test('T4. delay / rollover / vessel change surface on legs and in the summary', () => {
  const later = events.map((e) =>
    e.code === 'ARRI' && e.location === 'SAJED'
      ? { ...e, classifier: 'EST' as const, eventTime: '2026-12-08T00:30:00+03:00' }
      : e,
  );
  const situation = situationOf(later);
  const t = buildShipmentTimeline({ baseline, situation, events: later, references: [booking, container], now });
  const leg2 = t.legs[1];
  assert.equal(leg2.status.label, 'Muộn hơn kế hoạch');
  assert.match(leg2.eta!.delta!, /^Muộn 2 ngày/);
  assert.ok(situation.exceptions.includes('DELAYED:LEG_2'));
  const view = summarizeShipmentSituation(situation, now);
  assert.ok(view.exceptions.some((e) => e.code === 'DELAYED:LEG_2' && e.tone === 'danger'));
  // Leg exception codes from the server keep a readable label and tone.
  assert.equal(
    buildShipmentTimeline({
      baseline,
      situation: { ...situation, legs: [{ ...situation.legs[0], status: 'ROLLED_OVER', exceptions: ['ROLLED_OVER'] }] },
      events: later,
      references: [],
      now,
    }).legs[0].status.label,
    'Có dấu hiệu rớt chuyến (đổi chuyến)',
  );
});

test('T5. Copilot and Monitoring read the same situation; no tracking claim without evidence', () => {
  const situation = situationOf(events);
  const p = buildOperationalPresentation({
    dataKind: 'TEST',
    shipment: { reference: 'S-1', status: 'IN_TRANSIT', pol_code: 'VNHPH', pod_code: 'SAJED', booking_reference: null },
    tracking: { situation, now },
  });
  const text = JSON.stringify(p.sections);
  assert.match(text, /T&T \(TEST\/MOCK\): vị trí thực tế gần nhất VNHPH/);
  assert.match(text, /ETA \(chặng 1\/2\) \d{2}\/\d{2}\/\d{4}/);
  assert.match(text, /ETA cảng đích \(chặng 2\/2\)/);
  assert.match(text, /Booking: /);
  // Identical inputs → identical lines (one rule set, no parallel inference).
  const panelFindings = p.sections.find((s) => s.heading === 'Điểm cần chú ý')!.items;
  for (const line of shipmentSituationLines(summarizeShipmentSituation(situation, now)).findings)
    assert.ok(panelFindings.includes(line), line);
  // A plan compared with itself is never presented as "on time".
  assert.doesNotMatch(
    JSON.stringify(buildOperationalPresentation({ dataKind: 'TEST', shipment: { reference: 'S-3', status: 'BOOKED', pol_code: 'VNHPH', pod_code: 'SAJED' }, tracking: { situation: situationOf([], [], null), now } }).sections),
    /Đúng kế hoạch/,
  );
  // Without any observation: no location/ETA-from-carrier assertion, explicit limit instead.
  const empty = buildOperationalPresentation({
    dataKind: 'TEST',
    shipment: { reference: 'S-2', status: 'BOOKED', pol_code: 'VNHPH', pod_code: 'SAJED' },
    tracking: { situation: situationOf([], [], null), now },
  });
  const emptyText = JSON.stringify(empty.sections);
  assert.doesNotMatch(emptyText, /vị trí thực tế/);
  assert.match(emptyText, /Chưa có quan sát Track & Trace/);
  assert.match(emptyText, /chưa có cập nhật từ hãng/);
  // Facts sent to the AI carry the same labels and keep the raw codes for traceability.
  const facts = shipmentSituationFacts({ ...situation, exceptions: ['DELAYED:LEG_2'] }).join('\n');
  assert.match(facts, /DELAYED:LEG_2 \(ETA chặng 2 muộn hơn kế hoạch\)/);
  assert.deepEqual(shipmentSituationFacts(situationOf([], [], null)), []);
});

test('T6. ShipmentTimeline renders accessible legs, legend and empty states', () => {
  const situation = situationOf(events);
  const html = renderToStaticMarkup(
    React.createElement(ShipmentTimeline, {
      timeline: buildShipmentTimeline({ baseline, situation, events, references: [booking, container], now }),
      sourceLabel: 'TEST/MOCK',
    }),
  );
  assert.match(html, /aria-current="step"/);
  // Progress is stated in words, not colour: done / next / upcoming steps and route.
  assert.match(html, /Đã có thực tế: /);
  assert.match(html, /Tiếp theo: /);
  assert.match(html, /Sắp tới: /);
  assert.match(html, /data-testid="route-progress"/);
  assert.match(html, /data-classifier="PLN"/);
  assert.match(html, /TIẾP THEO/);
  const empty = renderToStaticMarkup(
    React.createElement(ShipmentTimeline, {
      timeline: buildShipmentTimeline({ baseline: null, situation: null, events: [], references: [], now }),
      sourceLabel: 'TEST/MOCK',
    }),
  );
  assert.match(empty, /Chưa có kế hoạch hành trình đã lưu/);
  assert.match(empty, /Chưa có sự kiện T&amp;T/);
});

test('T7. manual refresh feedback: 200/204/404/partial and 429/502/503/network errors', () => {
  const base = {} as Parameters<typeof refreshFeedback>[0];
  const ok = refreshFeedback({ ...base, refresh: { httpStatus: 200, outcome: 'COMPLETE' }, cost: { tracking: 1, schedules: 0 } });
  assert.equal(ok.tone, 'success');
  assert.match(ok.text, /Đã cập nhật T&T.*Đã dùng 1 lượt T&T\./);
  assert.match(refreshFeedback({ ...base, refresh: { httpStatus: 204, outcome: 'NO_NEW_DATA' } }).text, /không có sự kiện mới.*\(204\).*giữ bằng chứng/);
  const notFound = refreshFeedback({ ...base, refresh: { httpStatus: 404, outcome: 'NO_NEW_DATA' }, cost: { tracking: 1, schedules: 0 } });
  assert.equal(notFound.tone, 'warning');
  assert.match(notFound.text, /không tìm thấy mã này \(404\).*bằng chứng cũ/);
  assert.match(refreshFeedback({ ...base, refresh: { httpStatus: 200, outcome: 'PARTIAL' }, warnings: ['Thiếu 1 sự kiện.'] }).text, /chưa đầy đủ.*Thiếu 1 sự kiện\./);
  assert.match(
    refreshFeedback({ ...base, refresh: { httpStatus: 200, outcome: 'COMPLETE' }, cost: { tracking: 1, schedules: 1 } }).text,
    /1 lượt T&T và 1 lượt lịch tàu/,
  );
  assert.match(refreshErrorText(new OperationError('x', 429, { error: 'Chờ 60 giây giữa hai lần gọi.' })), /giới hạn lượt gọi API: Chờ 60 giây.*Không tự thử lại/);
  assert.match(refreshErrorText(new OperationError('generic', 502, { error: 'Kết nối API theo dõi không thành công.' })), /Kết nối API theo dõi không thành công\..*có thể thử lại sau/);
  assert.match(refreshErrorText(new OperationError('generic', 503, { error: 'Chưa cấu hình thông tin truy cập API theo dõi.' })), /chưa sẵn sàng: Chưa cấu hình/);
  assert.equal(refreshErrorText(new OperationError('Lô hàng đã kết thúc.', 409)), 'Lô hàng đã kết thúc.');
  assert.match(refreshErrorText(new OperationError('Chưa kết nối được máy chủ.', 0)), /Chưa kết nối/);
});


// ---- Evidence utilization (real pilot events: EMPTY/LADEN × DEPO/POTE) ----
const byCode = (code: string, location: string, classifier = 'ACT') =>
  events.find((e) => e.code === code && e.location === location && e.classifier === classifier)!;

test('T8. factual labels from the carrier fields: EMPTY/LADEN and facility type, no invented actions', () => {
  const gateOutEmpty = byCode('GTOT', 'VNHPH'); // EMPTY @ PBGL (DEPO)
  const gateInLaden = byCode('GTIN', 'VNHPH'); // LADEN @ HHIT (POTE)
  const gateInEmptyPod = byCode('GTIN', 'SAJED', 'PLN'); // EMPTY @ OGTO (DEPO)
  assert.equal(trackingEventLabel(gateOutEmpty.code, gateOutEmpty.emptyIndicator, gateOutEmpty.facilityType), 'Container rỗng ra khỏi depot');
  assert.equal(trackingEventLabel(gateInLaden.code, gateInLaden.emptyIndicator, gateInLaden.facilityType), 'Container có hàng vào cảng');
  assert.equal(trackingEventLabel(gateInEmptyPod.code, gateInEmptyPod.emptyIndicator, gateInEmptyPod.facilityType), 'Container rỗng vào depot');
  assert.equal(trackingEventLabel('GTOT'), 'Container ra khỏi bãi');
  assert.equal(trackingEventLabel('LOAD', 'EMPTY'), 'Xếp lên tàu (container rỗng)');
  assert.equal(trackingEventLabel('XYZQ'), 'Sự kiện XYZQ');
  for (const label of events.map((e) => trackingEventLabel(e.code, e.emptyIndicator, e.facilityType)))
    assert.doesNotMatch(label, /lấy vỏ|trả vỏ|giao hàng|nhận hàng/i, label);
  const t = buildShipmentTimeline({ baseline, situation: situationOf(events), events, references: [booking, container], now });
  const load = t.milestones.find((m) => m.code === 'LOAD' && m.location === 'VNHPH')!;
  assert.deepEqual(
    { facility: load.details.facility, load: load.details.load, iso: load.details.isoEquipmentCode },
    { facility: 'HHIT · cảng · HAIPHONG', load: 'có hàng', iso: '45GP' },
  );
  assert.equal(t.milestones.find((m) => m.code === 'GTOT' && m.location === 'VNHPH')!.label, 'Container rỗng ra khỏi depot');
});

test('T9. next milestone keeps the B4a selection and states its source and scope', () => {
  const vessel = summarizeShipmentSituation(situationOf(events), now).next!;
  assert.equal(vessel.classifierLabel, 'Kế hoạch');
  assert.equal(vessel.scopeLabel, 'tàu EXAMPLE VOYAGER AQ');
  // Without transport events the earliest upcoming PLN is a container event; with only the
  // booking attached it belongs to a container that is not attached to the shipment.
  const equipmentOnly = events.filter((e) => e.type !== 'TRANSPORT');
  const unattached = summarizeShipmentSituation(situationOf(equipmentOnly, [booking]), now).next!;
  assert.equal(unattached.attached, false);
  assert.match(unattached.scopeLabel, /^container EXREF000013 — chưa gắn vào lô$/);
  assert.equal(summarizeShipmentSituation(situationOf(equipmentOnly), now).next!.scopeLabel, 'container EXREF000013');
});

test('T10. carrier PLN/EST at POD: only without a verified plan, same rows everywhere, none on conflict', () => {
  // No verified plan (baseline null): attributed carrier rows.
  const noPlan = (list: TrackingEvent[], refs: TrackingReference[] = [booking, container]) =>
    shipmentSituation(null, list, refs, 'MOCK', at, at, [], { pol: 'VNHPH', pod: 'SAJED', storedStatus: 'BOOKED' });
  const rows = noPlan(events).destinationEvents;
  assert.deepEqual(
    rows.map((r) => [r.code, r.scope, r.equipment ?? r.vesselName]),
    [['ARRI', 'VESSEL', 'EXAMPLE VOYAGER AM'], ['DISC', 'CONTAINER', 'EXREF000013'], ['GTOT', 'CONTAINER', 'EXREF000013']],
  );
  // With a verified plan the B4a leg ETAs are the authority: no POD rows for any consumer.
  const planned = situationOf(events);
  assert.deepEqual(planned.destinationEvents, []);
  const plannedView = summarizeShipmentSituation(planned, now);
  assert.deepEqual(plannedView.destination, []);
  assert.ok(!shipmentSituationLines(plannedView).findings.some((l) => l.startsWith('Hãng dự kiến')));
  assert.ok(!shipmentSituationFacts(planned).some((f) => /không phải ETA toàn lô/.test(f)));
  assert.doesNotMatch(renderToStaticMarkup(React.createElement(ShipmentSituationLine, { situation: planned, now })), /Hãng dự kiến/);
  // Unattached container → only the vessel row.
  assert.deepEqual(noPlan(events, [booking]).destinationEvents.map((r) => r.scope), ['VESSEL']);
  // An ACT for the same milestone removes the plan row.
  const disc = byCode('DISC', 'SAJED', 'PLN');
  const actual = { ...disc, identity: disc.identity + ':act', classifier: 'ACT' as const };
  assert.ok(!noPlan([...events, actual]).destinationEvents.some((r) => r.code === 'DISC'));
  // Two vessels/voyages arriving at POD, or two times for one milestone revision → no rows.
  const arri = byCode('ARRI', 'SAJED', 'PLN');
  const otherVoyage = { ...arri, identity: 'x', milestoneKey: arri.milestoneKey + ':v2', importVoyage: '999E' };
  assert.deepEqual(noPlan([...events, otherVoyage]).destinationEvents, []);
  const clash = { ...arri, identity: 'y', eventTime: '2026-12-09T00:30:00+03:00' };
  assert.deepEqual(noPlan([...events, clash]).destinationEvents, []);
  // Panel rows, Copilot lines, AI facts and the list/Monitoring line agree.
  const situation = noPlan(events);
  const view = summarizeShipmentSituation(situation, now);
  const lines = shipmentSituationLines(view).findings.filter((l) => l.startsWith('Hãng dự kiến'));
  assert.equal(lines.length, 3);
  for (const l of lines) assert.match(l, /không phải ETA toàn lô/);
  assert.equal(shipmentSituationFacts(situation).filter((f) => /không phải ETA toàn lô/.test(f)).length, 3);
  assert.equal(view.destination[0].label, 'Tàu đến cảng');
  assert.equal(view.destination[2].label, 'Container có hàng ra khỏi cảng');
  const line = renderToStaticMarkup(React.createElement(ShipmentSituationLine, { situation, now }));
  // Full sentence only in the tooltip; the visible headline is compact.
  assert.match(line, /title="Hãng dự kiến tại POD 06\/12\/2026 00:30 \(UTC\+3\) \(kế hoạch · tàu EXAMPLE VOYAGER AM · 417X; không phải ETA toàn lô\)"/);
  assert.match(line, />Hãng dự kiến tại POD 06\/12\/2026<\/span>/);
});

test('T11. containers: per-container ACT with original offset, ambiguity, unattached and cut-offs', () => {
  const two = { carrierCode: 'HLCU', kind: 'EQUIPMENT', value: 'SYNU0000002' } as const;
  const otherBox = events
    .filter((e) => e.equipment === 'EXREF000013' && e.classifier === 'ACT' && e.code === 'GTIN')
    .map((e) => ({
      ...e,
      identity: e.identity + ':2',
      milestoneKey: e.milestoneKey + ':2',
      equipment: 'SYNU0000002',
      eventTime: '2026-11-06T09:00:00+07:00', // after the cut-off below
    }));
  const cutBaseline = { ...baseline, cutoffs: [{ code: 'FCL', at: '2026-11-06T00:00:00+07:00', pol: 'VNHPH' }] };
  const situation = shipmentSituation(cutBaseline, [...events, ...otherBox], [booking, container, two], 'MOCK', at, at, [], {
    expectedCount: 2, pol: 'VNHPH', pod: 'SAJED', storedStatus: 'IN_TRANSIT',
  });
  const view = summarizeShipmentSituation(situation, now, [...events, ...otherBox]);
  const [one, second] = view.containers;
  assert.equal(one.status.label, 'Đã xếp lên tàu tại cảng đi');
  assert.equal(one.lastEventAt, '2026-11-10T07:38:00+07:00', 'carrier offset kept');
  assert.equal(one.latest?.facility, 'HHIT · cảng · HAIPHONG');
  assert.equal(one.cutoffs[0].status, 'Hạ bãi (có hàng) trước hạn');
  assert.equal(second.status.label, 'Chưa đủ bằng chứng');
  assert.equal(second.cutoffs[0].status, 'Hạ bãi (có hàng) sau hạn');
  assert.equal(view.location, 'VNHPH', 'both boxes at VNHPH and 2/2 attached → shipment-wide location');
  assert.equal(view.containerSummary, '2/2 container đã gắn có vị trí thực tế');
  assert.equal(view.containerCount, '2/2 container đã gắn · tổng đã cung cấp');
  assert.equal(view.cutoffs[0].status, 'Có container hạ bãi sau hạn');
  assert.deepEqual(view.cutoffs[0].late, ['SYNU0000002']);
  // An EMPTY gate-in never satisfies a cut-off.
  const emptyOnly = otherBox.map((e) => ({ ...e, emptyIndicator: 'EMPTY', eventTime: '2026-11-05T09:00:00+07:00' }));
  const emptySituation = shipmentSituation(cutBaseline, [...events, ...emptyOnly], [booking, container, two], 'MOCK', at, at, [], {
    expectedCount: 2, pol: 'VNHPH', pod: 'SAJED',
  });
  assert.equal(summarizeShipmentSituation(emptySituation, now).containers[1].cutoffs[0].status, 'Đã quá hạn — chưa có bằng chứng hạ bãi');
  // Two ACTs for one box at the same time in different places → ambiguous: no location,
  // no event details, and no shipment-wide location either.
  const elsewhere = otherBox.map((e) => ({ ...e, identity: e.identity + ':b', milestoneKey: e.milestoneKey + ':b', location: 'VNSGN' }));
  const amb = summarizeShipmentSituation(
    shipmentSituation(cutBaseline, [...events, ...otherBox, ...elsewhere], [booking, container, two], 'MOCK', at, at, [], { expectedCount: 2 }),
    now,
    [...events, ...otherBox, ...elsewhere],
  );
  const box2 = amb.containers.find((c) => c.equipment === 'SYNU0000002')!;
  assert.deepEqual([box2.ambiguous, box2.location, box2.status.label, box2.latest], [true, null, 'Dữ liệu hãng mâu thuẫn', undefined]);
  assert.equal(amb.location, null);
  // Booking only: the carrier's container is listed as unattached and not counted.
  const bookingOnly = summarizeShipmentSituation(situationOf(events, [booking]), now);
  assert.deepEqual(bookingOnly.unattached, ['EXREF000013']);
  assert.equal(bookingOnly.containers.length, 0);
  assert.equal(bookingOnly.containerSummary, null);
});

test('T12. revisions match the carrier event identity; stale data keeps original event times', () => {
  const load = byCode('LOAD', 'VNHPH');
  const older = { ...load, contentHash: 'older', eventTime: '2026-11-10T06:00:00+07:00', classifier: 'EST' as const, createdAt: '2026-11-09T00:00:00Z' };
  const unrelated = { ...older, identity: 'HLCU:id:other', contentHash: 'other' };
  const t = buildShipmentTimeline({
    baseline, situation: situationOf(events), events, references: [booking, container], now,
    history: [older, unrelated, load],
  });
  const m = t.milestones.find((x) => x.code === 'LOAD' && x.location === 'VNHPH')!;
  assert.deepEqual(m.details.revisions, [{ at: '2026-11-10T06:00:00+07:00', classifierLabel: 'Ước tính', createdAt: '2026-11-09T00:00:00Z' }]);
  assert.equal(m.details.createdAt, load.createdAt);
  const stale = summarizeShipmentSituation(situationOf(events, [booking, container], '2026-11-10T00:00:00Z'), now, events);
  assert.equal(stale.freshness.stale, true);
  assert.equal(stale.containers[0].lastEventAt, '2026-11-10T07:38:00+07:00');
  assert.match(shipmentSituationLines(stale).situation[0], /TEST\/MOCK/);
  const live = summarizeShipmentSituation({ ...situationOf(events), sourceMode: 'LIVE' }, now);
  assert.match(shipmentSituationLines(live).situation[0], /^T&T \(LIVE\)/);
});

test('T13. ACT wording, DELIVERED across facility types and cut-off states say exactly what is known', () => {
  const box = { carrierCode: 'HLCU', kind: 'EQUIPMENT', value: 'EXREF000013' } as const;
  const load = byCode('LOAD', 'VNHPH');
  // Conflicting ACT (same time, two places) is never described as "no ACT".
  const elsewhere = { ...load, identity: load.identity + ':x', milestoneKey: load.milestoneKey + ':x', location: 'VNSGN' };
  const conflict = summarizeShipmentSituation(situationOf([...events, elsewhere], [booking, box]), now, events);
  assert.equal(conflict.containers[0].actText, 'Sự kiện thực tế (ACT) của hãng mâu thuẫn — chưa xác định vị trí');
  assert.doesNotMatch(shipmentSituationLines(conflict).findings.join('\n'), /Chưa có sự kiện thực tế/);
  // An ACT without a location is reported with its time, not as "no ACT".
  const noLoc = events.map((e) => (e.identity === load.identity ? { ...e, location: undefined } : e));
  const later = noLoc.filter((e) => !(e.equipment === 'EXREF000013' && e.classifier === 'ACT' && e.code !== 'LOAD'));
  const noLocation = summarizeShipmentSituation(situationOf(later, [booking, box]), now, later);
  assert.equal(noLocation.containers[0].actText, 'Thực tế gần nhất lúc 10/11/2026 07:38 (UTC+7) — hãng không ghi vị trí');
  // DELIVERED = GTOT LADEN at POD (B4a); wording is facility-neutral, details stay factual.
  const gtot = byCode('GTOT', 'SAJED', 'PLN');
  for (const [facilityType, detail] of [
    ['POTE', 'Container có hàng ra khỏi cảng'],
    ['DEPO', 'Container có hàng ra khỏi depot'],
    [undefined, 'Container có hàng ra khỏi bãi'],
  ] as const) {
    const out = { ...gtot, identity: gtot.identity + facilityType, classifier: 'ACT' as const, facilityType };
    const list = [...events, out];
    const v = summarizeShipmentSituation(situationOf(list, [booking, box]), now, list);
    assert.equal(v.containers[0].status.label, 'Container có hàng đã ra khỏi bãi tại cảng đích', String(facilityType));
    assert.equal(v.containers[0].latest?.label, detail);
  }
  // Cut-off states.
  const cutAt = (cutoff: string, refs: TrackingReference[], expectedCount?: number) =>
    summarizeShipmentSituation(
      shipmentSituation({ ...baseline, cutoffs: [{ code: 'FCL', at: cutoff, pol: 'VNHPH' }] }, events, refs, 'MOCK', at, at, [], {
        expectedCount, pol: 'VNHPH', pod: 'SAJED',
      }),
      now,
    ).cutoffs[0];
  const noGateIn = events.filter((e) => e.code !== 'GTIN');
  const overdue = summarizeShipmentSituation(
    shipmentSituation({ ...baseline, cutoffs: [{ code: 'FCL', at: '2026-11-06T00:00:00+07:00', pol: 'VNHPH' }] }, noGateIn, [booking, box], 'MOCK', at, at, [], { expectedCount: 1 }),
    now,
  ).cutoffs[0];
  assert.equal(overdue.status, 'Đã quá hạn — còn container chưa có bằng chứng hạ bãi');
  assert.deepEqual(overdue.missing, ['EXREF000013']);
  const pending = summarizeShipmentSituation(
    shipmentSituation({ ...baseline, cutoffs: [{ code: 'FCL', at: '2026-12-01T00:00:00+07:00', pol: 'VNHPH' }] }, noGateIn, [booking, box], 'MOCK', at, at, [], { expectedCount: 1 }),
    now,
  );
  assert.equal(pending.cutoffs[0].status, 'Chưa đến hạn — còn container chưa có bằng chứng hạ bãi');
  assert.equal(pending.containers[0].cutoffs[0].status, 'Chưa đến hạn — chưa có bằng chứng hạ bãi');
  assert.equal(cutAt('2026-11-06T00:00:00+07:00', [booking, box]).status, 'Chưa xác định — chưa biết tổng số container; xác nhận tổng trong thông tin lô hàng · chưa xác nhận tổng');
  assert.match(shipmentSituationLines(summarizeShipmentSituation(
    shipmentSituation({ ...baseline, cutoffs: [{ code: 'FCL', at: '2026-11-06T00:00:00+07:00', pol: 'VNHPH' }] }, noGateIn, [booking, box], 'MOCK', at, at, [], { expectedCount: 1 }),
    now,
  )).findings.join('\n'), /chưa có bằng chứng: EXREF000013/);
});

test('T14. compact UX: attention never hidden, compact timeline keeps scope, every milestone reachable', () => {
  // Compact selection: latest movement ACT, next milestone, destination arrival — deduplicated.
  const situation = situationOf(events);
  const timeline = buildShipmentTimeline({ baseline, situation, events, references: [booking, container], now });
  const byKey = new Map(timeline.milestones.map((m) => [m.key, m]));
  const pick = (t: typeof timeline) => compactMilestoneKeys(t).map((k) => { const m = t.milestones.find((x) => x.key === k)!; return `${m.code} ${m.location}`; });
  assert.deepEqual(pick(timeline), ['DEPA VNHPH', 'ARRI MYTPP', 'ARRI SAJED'], 'document events (ISSU) are not "the latest ACT"');
  assert.equal(new Set(compactMilestoneKeys(timeline)).size, compactMilestoneKeys(timeline).length);
  assert.ok(compactMilestoneKeys(timeline).every((k) => byKey.has(k)));
  // The intermediate plans have passed. Destination arrival is also next and appears once.
  const destinationNext = buildShipmentTimeline({ baseline, situation, events, references: [booking, container], now: Date.parse('2026-11-24T00:00:00Z') });
  assert.deepEqual(pick(destinationNext), ['DEPA VNHPH', 'ARRI SAJED']);
  // Only past plans and no arrival: still one row (the latest), never an empty compact list.
  const plansOnly = buildShipmentTimeline({ baseline: null, situation: null, events: events.filter((e) => e.classifier === 'PLN' && e.code !== 'ARRI' && e.code !== 'DISC'), references: [], now: Date.parse('2027-01-01T00:00:00Z') });
  assert.deepEqual(compactMilestoneKeys(plansOnly), [plansOnly.milestones.at(-1)!.key]);

  // Compact render: 3 of 13 rows, a toggle naming the total, scope on every row.
  const html = renderToStaticMarkup(React.createElement(ShipmentTimeline, { timeline, sourceLabel: 'TEST/MOCK' }));
  assert.equal(html.match(/data-testid="timeline-milestone"/g)?.length, 3);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /Xem tất cả 13 mốc \(thêm 10\)/);
  assert.match(html, /tàu EXAMPLE VOYAGER AQ · 421X/);
  const full = renderToStaticMarkup(React.createElement(ShipmentTimeline, { timeline, sourceLabel: 'TEST/MOCK', defaultExpanded: true }));
  assert.equal(full.match(/data-testid="timeline-milestone"/g)?.length, 13);
  assert.match(full, /container EXREF000013/, 'a container event names its container, never the whole shipment');

  // Attention: exceptions by severity, then evidence limits, then unattached containers.
  const flagged = { ...situationOf(events, [booking], at, 2), exceptions: ['VESSEL_CHANGED', 'DELAYED:LEG_2'] };
  const view = summarizeShipmentSituation(flagged, now);
  assert.deepEqual(view.attention.slice(0, 2).map((a) => a.exception), ['DELAYED:LEG_2', 'VESSEL_CHANGED']);
  // Incomplete coverage: one specific row (not the generic server sentence as well).
  assert.ok(!view.attention.some((a) => a.label === TRACKING_COVERAGE_UNCERTAINTY));
  assert.equal(view.attention.filter((a) => a.key === 'coverage').length, 0, 'unattached row explains this case');
  const missingTotal = summarizeShipmentSituation(
    shipmentSituation(baseline, events, [booking, container], 'MOCK', at, at, [], { pol: 'VNHPH', pod: 'SAJED' }),
    now,
  );
  assert.match(missingTotal.attention.find((a) => a.key === 'coverage')!.label, /^Chưa xác nhận vị trí\/trạng thái toàn lô: chưa biết tổng số container/);
  assert.ok(missingTotal.uncertainty.includes(TRACKING_COVERAGE_UNCERTAINTY), 'Copilot keeps the server limit text');
  assert.deepEqual(view.attention.at(-1)?.equipment, ['EXREF000013']);
  assert.equal(view.containerCount, '0/2 container đã gắn · tổng đã cung cấp');
  // Without an issued quotation the attached count is never presented as the total.
  assert.equal(
    summarizeShipmentSituation(shipmentSituation(baseline, events, [booking, container], 'MOCK', at, at, [], {}), now).containerCount,
    '1 container đã gắn · chưa biết tổng số',
  );
  // The compact card (Monitoring) shows source, freshness and every attention row.
  const card = renderToStaticMarkup(React.createElement(ShipmentSituationCard, { view, variant: 'compact' }));
  assert.match(card, /TEST\/MOCK · không phải dữ liệu hãng thật/);
  assert.match(card, /T&amp;T quan sát/);
  assert.match(card, /ETA chặng 2 muộn hơn kế hoạch/);
  assert.match(card, /data-testid="unattached-containers"/);
  assert.doesNotMatch(card, /<details/, 'no critical row sits behind a disclosure');
  assert.doesNotMatch(card, /Trạng thái nhân viên ghi nhận/, 'compact omits staff fields');

  // No plan: the POD row is attributed and never worded as the shipment ETA (card and line agree).
  const noPlan = summarizeShipmentSituation(
    shipmentSituation(null, events, [booking, container], 'MOCK', at, at, [], { pol: 'VNHPH', pod: 'SAJED', storedStatus: 'BOOKED' }),
    now,
  );
  assert.equal(noPlan.eta, null);
  assert.match(noPlan.destinationNote!, /không phải ETA toàn lô/);
  assert.ok(shipmentSituationLineText(noPlan).includes(noPlan.destinationNote!));
  assert.match(renderToStaticMarkup(React.createElement(ShipmentSituationCard, { view: noPlan })), /Chưa có ETA.*Hãng dự kiến tại POD/s);
  assert.equal(summarizeShipmentSituation(situation, now).destinationNote, null, 'a verified plan has no POD rows');
  assert.equal(shipmentSituationLineText(summarizeShipmentSituation(situationOf([], [], null), now)), 'Chưa có T&T');
  // Multi-leg: list line and detail card show the SAME destination ETA (leg 2/2) and source,
  // never the next-leg ETA (leg 1/2); the leg ETA stays only where it is labelled (route/legs).
  const ml = summarizeShipmentSituation(situation, now);
  assert.notEqual(ml.eta!.at, ml.finalEta!.at);
  const mlLine = shipmentSituationLineText(ml);
  assert.ok(mlLine.includes(`ETA cảng đích ${formatTrackingTime(ml.finalEta!.at)} (PLN · T&T)`), mlLine);
  assert.ok(!mlLine.includes(formatTrackingTime(ml.eta!.at)), 'no leg-1 ETA in the list line');
  const mlCard = renderToStaticMarkup(React.createElement(ShipmentSituationCard, { view: ml }));
  const etaFact = mlCard.slice(mlCard.indexOf('ETA cảng đích'), mlCard.indexOf('Mốc tiếp theo'));
  assert.ok(etaFact.includes(formatTrackingTime(ml.finalEta!.at)));
  assert.ok(!etaFact.includes(formatTrackingTime(ml.eta!.at)), 'the ETA fact is the destination, not leg 1');
  assert.ok(etaFact.includes('Kế hoạch từ T&amp;T hãng (PLN)'));
  const mlRoute = renderToStaticMarkup(React.createElement(ShipmentTimeline, { timeline, sourceMode: 'MOCK' }));
  assert.match(mlRoute, new RegExp(`MYTPP.*ETA .*${formatTrackingTime(ml.eta!.at).replace(/[()+]/g, '\\$&')}`, 's'));
  // Final leg without an ETA: the leg-1 ETA is never promoted to "destination" (list, card,
  // Monitoring card all read destinationEta); it stays visible, labelled as the leg ETA.
  const noFinal = summarizeShipmentSituation(
    { ...situation, legs: situation.legs.map((l, i) => (i === situation.legs.length - 1 ? { ...l, eta: null } : l)) },
    now,
  );
  assert.equal(noFinal.destinationEta, null);
  assert.equal(noFinal.finalEta, null);
  assert.equal(noFinal.eta?.legLabel, 'chặng 1/2');
  assert.equal(
    shipmentSituationLineText(noFinal),
    `Tại VNHPH · Chưa có ETA cảng đích · ETA chặng 1/2 ${formatTrackingTime(noFinal.eta!.at)} (PLN · T&T)`,
  );
  for (const variant of ['detail', 'compact'] as const) {
    const html = renderToStaticMarkup(React.createElement(ShipmentSituationCard, { view: noFinal, variant }));
    const fact = html.slice(html.indexOf('ETA cảng đích'), html.indexOf('Mốc tiếp theo'));
    assert.match(fact, /Chưa có ETA/);
    assert.match(fact, new RegExp(`ETA chặng 1/2: .*${formatTrackingTime(noFinal.eta!.at).replace(/[()+]/g, '\\$&')}`));
  }
  assert.ok(!shipmentSituationLines(noFinal).findings.some((l) => l.startsWith('ETA cảng đích')), 'Copilot keeps the leg label too');
  // List exceptions: the most severe one on one line, a "+n" count, all labels in the tooltip.
  const flaggedLine = renderToStaticMarkup(
    React.createElement(ShipmentSituationLine, { situation: { ...situation, exceptions: ['VESSEL_CHANGED', 'DELAYED:LEG_2'] }, now }),
  );
  assert.match(flaggedLine, /data-testid="shipment-exception-line"[^>]*>.*ETA chặng 2 muộn hơn kế hoạch<\/span>.*\+1/s);
  assert.match(flaggedLine, /text-red-700/);
  assert.match(flaggedLine, /title="ETA chặng 2 muộn hơn kế hoạch\nTàu khác với kế hoạch"/);
  // Plan-only provenance is stated in the list as well.
  assert.match(shipmentSituationLineText(summarizeShipmentSituation(situationOf([], [], at), now)), /\(kế hoạch đã lưu\)/);
  // The card's primary ETA is the destination arrival, with exact provenance.
  const twoLegs = summarizeShipmentSituation(situation, now);
  assert.equal(twoLegs.destinationEta, twoLegs.finalEta);
  assert.equal(twoLegs.destinationEta?.legLabel, 'chặng 2/2');
  assert.equal(twoLegs.destinationEta?.sourceShort, 'PLN · T&T');
  assert.equal(summarizeShipmentSituation(situationOf([], [], null), now).destinationEta?.sourceShort, 'kế hoạch đã lưu');
  // Rows of the panel's own mode carry no repeated source; a different mode is labelled.
  const live = renderToStaticMarkup(React.createElement(ShipmentTimeline, { timeline, sourceMode: 'LIVE', defaultExpanded: true }));
  assert.match(live, /Thực tế · TEST\/MOCK/);
  const same = renderToStaticMarkup(React.createElement(ShipmentTimeline, { timeline, sourceMode: 'MOCK', defaultExpanded: true }));
  assert.doesNotMatch(same, /· TEST\/MOCK/);
});

test('T&T quota text: daily allowance and the 60 s cooldown are reported separately', () => {
  const now = Date.parse('2026-11-14T10:00:00Z');
  const usage = { dailyLimit: 40, minIntervalMs: 60_000, cacheTtlMs: 0, usedLast24h: 1, remainingLast24h: 39, cachedResponses: 0 };
  assert.equal(quotaText('MOCK', usage, now), 'MOCK: không dùng lượt API LIVE.');
  assert.equal(quotaText('LIVE', undefined, now), 'Chưa rõ lượt API còn lại.');
  assert.match(quotaText('LIVE', { ...usage, remainingLast24h: 40, usedLast24h: 0 }, now), /^Còn 40\/40 lượt T&T trong 24 giờ\./);
  const cooling = { ...usage, cooldownUntil: new Date(now + 45_000).toISOString(), nextAllowedAt: new Date(now + 45_000).toISOString() };
  const text = quotaText('LIVE', cooling, now);
  assert.match(text, /^Còn 39\/40 lượt T&T trong 24 giờ · chờ .* trước lần gọi tiếp theo\./);
  // The wait never lowers the daily count.
  assert.equal(quotaText('LIVE', { ...usage, cooldownUntil: new Date(now + 1).toISOString() }, now).startsWith('Còn 39/40'), true);
  // Daily exhaustion keeps its own wording with the time the oldest call ages out.
  const spent = { ...usage, usedLast24h: 40, remainingLast24h: 0, nextAllowedAt: new Date(now + 3 * 3600_000).toISOString() };
  assert.match(quotaText('LIVE', spent, now), /^Còn 0\/40 lượt T&T trong 24 giờ · lần gọi tiếp theo sau /);
});

test('saved itineraries: un-saving works across searches and never sends identity fields the strict PUT refuses', () => {
  const baseline = { polCode: 'VNHPH', podCode: 'SAJED', vesselName: 'MAJESTIC MAERSK', voyage: '425X', scheduleId: 'HL-1', recordId: 'r1' };
  assert.deepEqual(monitorBaselineForUpdate(baseline), { polCode: 'VNHPH', podCode: 'SAJED', vesselName: 'MAJESTIC MAERSK', voyage: '425X' });
  assert.equal(baseline.scheduleId, 'HL-1', 'the stored baseline object is not mutated');
  const rows = [
    { id: 'a', state: 'CLOSED', baseline: { scheduleId: 'HL-1' }, source_search_id: 's0' },
    { id: 'b', state: 'ACTIVE', baseline: { scheduleId: 'HL-1' }, source_search_id: 's1' },
    { id: 'c', state: 'ACTIVE', baseline: { scheduleId: 'HL-2' }, source_search_id: 's1' },
    { id: 'd', state: 'ACTIVE', baseline: { polCode: 'VNHPH' }, source_search_id: null },
  ];
  // Saved from an EARLIER search (s1) while the Planner shows a newer one: still found, so it toggles off.
  assert.equal(findActiveMonitor(rows, { scheduleId: 'HL-1' })?.id, 'b');
  assert.equal(findActiveMonitor(rows, { scheduleId: 'HL-9' }), undefined);
  assert.equal(findActiveMonitor(rows, { scheduleId: 'HL-1', monitorId: 'c' })?.id, 'c');
  assert.equal(findActiveMonitor(rows, { scheduleId: 'HL-1', monitorId: 'a' }), undefined, 'closed monitors are not removable again');
});
