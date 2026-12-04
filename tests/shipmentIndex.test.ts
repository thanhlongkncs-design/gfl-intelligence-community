/** Shipment Index: query serialization and list-row presentation (status, exception, attention). */
import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DEFAULT_SHIPMENT_INDEX_QUERY,
  SHIPMENT_INDEX_DEFAULT_LIMIT,
  SHIPMENT_INDEX_MAX_LIMIT,
  SHIPMENT_SUMMARY_MAX_IDS,
  shipmentIndexParams,
} from '../shared/shipmentIndex.ts';
import { evaluateTrackingCutoffs, shipmentSituation, trackingAttentionInstant } from '../shared/tracking.ts';
import { ShipmentSummary } from '../frontend/src/components/ShipmentSummary.tsx';

const shipment = {
  reference: 'SHP-1',
  customer_name: 'Alpha',
  pol_code: 'VNHPH',
  pod_code: 'DEHAM',
  status: 'IN_TRANSIT' as const,
  data_kind: 'TEST',
};
const now = Date.parse('2026-11-12T12:00:00Z');
const render = (props: Record<string, unknown>) =>
  renderToStaticMarkup(React.createElement(ShipmentSummary, { shipment, now, ...props } as never));

test('SI1. bounds and query serialization send only non-default values', () => {
  assert.ok(SHIPMENT_INDEX_DEFAULT_LIMIT <= SHIPMENT_INDEX_MAX_LIMIT && SHIPMENT_INDEX_MAX_LIMIT <= 30);
  assert.equal(SHIPMENT_SUMMARY_MAX_IDS, SHIPMENT_INDEX_MAX_LIMIT, 'a page of summaries is one request');
  assert.equal(shipmentIndexParams(DEFAULT_SHIPMENT_INDEX_QUERY), '');
  assert.equal(
    shipmentIndexParams(
      { q: '  alpha  hph ', lifecycle: 'ACTIVE', attention: true, pol: 'VNHPH', pod: '', sort: 'reference_asc' },
      { cursor: 'abc', limit: 25 },
    ),
    'q=alpha++hph&lifecycle=ACTIVE&attention=1&pol=VNHPH&sort=reference_asc&limit=25&cursor=abc',
  );
});

test('SI2. list rows keep the B4b status rule; the stored attention flag shows once and never duplicates an exception', () => {
  // Lifecycle appears on a list row only when it ends tracking.
  assert.doesNotMatch(render({}), /Đang vận chuyển/);
  assert.match(render({ shipment: { ...shipment, status: 'COMPLETED' } }), /Hoàn thành/);
  // The stored flag is visible even when T&T summaries are unavailable or not read yet.
  assert.match(render({ needsAttention: true }), /shipment-attention-line/);
  assert.match(render({ needsAttention: true, trackingUnavailable: true }), /shipment-attention-line/);
  assert.doesNotMatch(render({ needsAttention: false }), /shipment-attention-line/);
  // With a situation that carries no exception the flag still shows; with one, the exception line wins.
  const calm = shipmentSituation(null, [], [], 'MOCK', null, '2026-11-12T12:00:00Z', [], {} as never);
  assert.equal(calm.exceptions.length, 0);
  assert.match(render({ situation: calm, needsAttention: true }), /shipment-attention-line/);
  const withException = { ...calm, exceptions: ['ROLLED_OVER'] };
  const html = render({ situation: withException, needsAttention: true });
  assert.match(html, /shipment-exception-line/);
  assert.doesNotMatch(html, /shipment-attention-line/);
});

test('SI3. the stored attention instant is exactly when a pending cutoff becomes an exception', () => {
  const cutoff = { code: 'FCL', at: '2026-11-20T00:00:00+07:00', pol: 'VNHPH' };
  const baseline = { source: 'X', recordedAt: '2026-11-12T00:00:00Z', legs: [], cutoffs: [cutoff] };
  const evaluate = (now: string) => evaluateTrackingCutoffs(baseline, [], now);
  const before = evaluate('2026-11-19T00:00:00Z');
  assert.deepEqual(before.map((c) => c.status), ['UNKNOWN']);
  const instant = trackingAttentionInstant(before)!;
  assert.equal(instant, '2026-11-19T17:00:00.000Z');
  const unverified = (now: string) => evaluate(now).filter((c) => c.status === 'UNKNOWN' && c.pastDue).length;
  assert.equal(unverified(new Date(Date.parse(instant) - 1).toISOString()), 0);
  assert.equal(unverified(instant), 0, 'past due is strictly after the cutoff');
  assert.equal(unverified(new Date(Date.parse(instant) + 1).toISOString()), 1);
  // Already past due, or no cutoffs: nothing is pending, so nothing to schedule.
  assert.equal(trackingAttentionInstant(evaluate('2026-11-21T00:00:00Z')), null);
  assert.equal(trackingAttentionInstant([]), null);
  // The earliest pending cutoff wins; a cutoff that cannot change (MISSED/SATISFIED) is ignored.
  assert.equal(
    trackingAttentionInstant([
      { at: '2026-12-01T00:00:00Z', status: 'PENDING', pastDue: false },
      { at: '2026-11-25T00:00:00Z', status: 'UNKNOWN', pastDue: false },
      { at: '2026-11-22T00:00:00Z', status: 'MISSED', pastDue: false },
      { at: '2026-11-21T00:00:00Z', status: 'SATISFIED', pastDue: false },
    ]),
    '2026-11-25T00:00:00.000Z',
  );
});
