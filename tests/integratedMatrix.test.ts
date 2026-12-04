/**
 * Consolidated final acceptance — one positive/negative regression matrix:
 *  A role-aware commercial fact verification (field + meaning, not "number appears")
 *  B complete pricing-context integrity (every price-determining condition)
 *  C monitoring without a usable baseline / with several rotations
 *  D nonintrusive verification UX (no missing-document warning for grounded prices)
 * Mocked carrier data and a stubbed AI provider only.
 */
import test, { afterEach, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  assessAnswer,
  buildGroundingPayload,
  pricingConditionsForFilters,
  validateGrounding,
} from '../shared/aiGrounding.ts';
import { buildInitialPlannerSearchFilters, markUnconfirmedCargo } from './fixtures/core.ts';
import { matchApplicableRateForSchedule } from './fixtures/oceanDomain.ts';
import { getNormalizedDemoRateOffers, getNormalizedDemoSchedules } from './fixtures/carriers.ts';
import { ProvenanceRegistry, type ProvenanceContext } from '../backend/provenance.ts';
import { configureCopilotRuntime, handleCopilotChat } from '../backend/copilot.ts';
import { detectScheduleChange, type MonitoredItinerary } from '../shared/scheduleMonitoring.ts';
import type { NormalizedVesselSchedule, PlannerSearchFilters, ScheduleOption } from '../shared/types.ts';

// These legacy commercial fixtures expire on fixed November 2026 dates.
// Freeze only Date so positive price controls stay deterministic as CI advances.
const FIXTURE_NOW = Date.parse('2026-11-10T00:00:00Z');
beforeEach(() => mock.timers.enable({ apis: ['Date'], now: FIXTURE_NOW }));
afterEach(() => mock.timers.reset());

const route = (): ScheduleOption[] =>
  getNormalizedDemoSchedules().filter((s) => s.pol.unlocode === 'VNHPH' && s.pod.unlocode === 'DEHAM');
const DEMO = buildInitialPlannerSearchFilters('MOCK', new Date(FIXTURE_NOW));

function record(filters: PlannerSearchFilters = DEMO, extra: Partial<ProvenanceContext> = {}) {
  const registry = new ProvenanceRegistry();
  const id = registry.recordSearch(route(), getNormalizedDemoRateOffers(), {
    configFingerprint: 'cfg',
    pol: filters.polCode,
    pod: filters.podCode,
    customerIdentifier: filters.customerIdentifier || undefined,
    equipmentType: filters.equipmentType,
    containerQuantity: filters.containerQuantity,
    pricing: pricingConditionsForFilters(filters),
    ...extra,
  });
  return { registry, id, resolver: registry.resolve(id, 'cfg').resolver! };
}

function screen(id: string, filters: PlannerSearchFilters = DEMO, prices: 'MOCK' | 'LIVE' = 'MOCK') {
  const offers = getNormalizedDemoRateOffers();
  const crit = { equipmentType: filters.equipmentType, containerQuantity: filters.containerQuantity, quoteProductFilter: filters.quoteProductFilter };
  return buildGroundingPayload({
    filters,
    schedules: route(),
    matchRate: (s) => matchApplicableRateForSchedule(s, crit, offers),
    dataMode: { schedules: 'MOCK', prices },
    provenanceId: id,
  });
}

function verifiedBase() {
  const { id, resolver } = record();
  const { optionFacts } = validateGrounding(screen(id), Date.now(), resolver);
  return { optionFacts, approvedCitedTexts: [] as string[], draftCitedTexts: [] as string[], userSources: [] as string[] };
}

// --- A. Role-aware commercial fact verification --------------------------------------

test('A. Valid paraphrases and multi-option comparisons stay VERIFIED', () => {
  const base = verifiedBase();
  // EXAMPLE VOYAGER AK (HL OPT-A): 3840 USD/40HC, total 7680 for 2, ETD 2026-10-25, ETA 2026-11-27, 33 days, valid to 2026-11-15
  for (const reply of [
    'EXAMPLE VOYAGER AK giá 3840 USD/40HC, transit 33 ngày.',
    'EXAMPLE VOYAGER AK tổng 7680 USD cho 2 cont.',
    'EXAMPLE VOYAGER AK 3.840 USD mỗi cont, tổng 7.680 USD.',
    'EXAMPLE VOYAGER AK ETD 2026-10-25, ETA 2026-11-27.',
    'Giá EXAMPLE VOYAGER AK là 3840 USD/40HC và ETA 27/11/2026.',
    'EXAMPLE VOYAGER AK hiệu lực đến 2026-11-15.',
    'EXAMPLE VOYAGER AK đến sớm nhất.',
    'EXAMPLE VOYAGER AK (33 ngày) nhanh hơn EXAMPLE VOYAGER AF (35 ngày).',
    'EXAMPLE VOYAGER AJ của Hapag-Lloyd 3490 USD/40HC rẻ hơn EXAMPLE VOYAGER AK 3840 USD/40HC.',
  ]) {
    const a = assessAnswer({ ...base, reply });
    assert.equal(a.status, 'VERIFIED', reply);
    assert.deepEqual(a.notesVi, [], reply);
  }
});

test('A. A figure must match the field it is stated as (negative matrix)', () => {
  const base = verifiedBase();
  const cases: Array<[string, 'UNVERIFIED' | 'PARTIAL', RegExp?]> = [
    ['EXAMPLE VOYAGER AK giá 3840 EUR/40HC.', 'UNVERIFIED', /sai tiền tệ/], // wrong currency
    ['EXAMPLE VOYAGER AK tổng 3840 USD.', 'UNVERIFIED', /không phải tổng/], // unit stated as total
    ['EXAMPLE VOYAGER AK 7680 USD/cont.', 'UNVERIFIED', /không phải đơn giá/], // total stated as unit
    ['EXAMPLE VOYAGER AK ETA 2026-10-25.', 'UNVERIFIED', /không phải ETA/], // ETD stated as ETA
    ['EXAMPLE VOYAGER AK ETA 2025-11-27.', 'UNVERIFIED'], // different year
    ['EXAMPLE VOYAGER AK hiệu lực đến 2026-10-25.', 'UNVERIFIED', /hết hiệu lực/], // ETD stated as validity
    ['EXAMPLE VOYAGER AK 33 cont.', 'UNVERIFIED', /số lượng/], // transit days stated as quantity
    ['EXAMPLE VOYAGER AK 2 ngày transit.', 'UNVERIFIED', /transit/], // quantity stated as transit
    ['EXAMPLE VOYAGER AK đi thẳng, 33 ngày.', 'UNVERIFIED', /đi thẳng/],
    ['EXAMPLE VOYAGER AK giá Spot 3840 USD/40HC.', 'UNVERIFIED', /Spot/], // quotation product
    ['EXAMPLE VOYAGER AK giá 3490 USD/40HC.', 'UNVERIFIED'], // another option's price (association)
    ['EXAMPLE VOYAGER AK 3840 USD/40HC rẻ hơn EXAMPLE VOYAGER AJ của Hapag-Lloyd 3490 USD/40HC.', 'UNVERIFIED', /So sánh sai/],
    ['EXAMPLE VOYAGER AF nhanh hơn EXAMPLE VOYAGER AK.', 'UNVERIFIED', /So sánh sai/],
    ['EXAMPLE VOYAGER AF rẻ nhất.', 'UNVERIFIED', /chưa có giá/],
    ['EXAMPLE VOYAGER AJ của Hapag-Lloyd đến sớm nhất.', 'UNVERIFIED', /sớm nhất/],
    // Ambiguous: another currency is quoted, so "cheapest" cannot be decided
    ['EXAMPLE VOYAGER AK 3840 USD/40HC rẻ nhất.', 'PARTIAL', /khác tiền tệ/],
    ['EXAMPLE VOYAGER AJ giá 3490 USD/40HC.', 'PARTIAL', /nhiều phương án/], // two ships share the name
  ];
  for (const [reply, status, note] of cases) {
    const a = assessAnswer({ ...base, reply });
    assert.equal(a.status, status, reply);
    if (note) assert.ok(a.notesVi.some((n) => note.test(n)), `${reply} → ${a.notesVi.join(' | ')}`);
  }
  // Wrong-currency / wrong-role money is hidden, the correct figure elsewhere is kept.
  const hidden = assessAnswer({ ...base, reply: 'EXAMPLE VOYAGER AK giá 3840 EUR/40HC.' });
  assert.doesNotMatch(hidden.reply, /3840 EUR/);
  assert.match(hidden.reply, /\[số tiền chưa xác minh\]/);
});

test('A. Ordinary conversation is not verified and carries no warnings', () => {
  const base = verifiedBase();
  for (const reply of ['Chào bạn!', 'Bạn muốn ưu tiên giá hay thời gian?', 'Mình sẽ giúp bạn so sánh giá các phương án.', 'EXAMPLE VOYAGER AK là một lựa chọn tốt.']) {
    const a = assessAnswer({ ...base, reply });
    assert.equal(a.status, 'PARTIAL', reply);
    assert.deepEqual(a.notesVi, [], reply);
    assert.equal(a.ungroundedClaims, 0, reply);
  }
});

// --- B. Pricing-context integrity ---------------------------------------------------

const pricedCount = (v: ReturnType<typeof validateGrounding>) => v.optionFacts.filter((o) => o.option.rate).length;
const recommendation = (v: ReturnType<typeof validateGrounding>) => v.factsVi.find((f) => f.startsWith('Khuyến nghị')) || '';

test('B. Any changed price-determining condition removes verified prices and price ranking', () => {
  const { id, resolver } = record();
  const same = validateGrounding(screen(id), Date.now(), resolver);
  assert.ok(pricedCount(same) > 0, 'positive control: DEMO preset conditions are legitimate in DEMO');
  assert.match(recommendation(same), /theo 2 × 40HC đã tra cứu/);

  const changes: Array<[Partial<PlannerSearchFilters>, RegExp]> = [
    [{ cargoGrossWeightKg: 26000 }, /trọng lượng hàng/],
    [{ commodityTypeGroup: 'GDSM' }, /nhóm hàng/],
    [{ isHazardous: true, imoClass: '3', unNumber: '1203' }, /hàng nguy hiểm/],
    [{ shippersOwnedContainer: true }, /cont SOC/],
    [{ serviceMode: 'SD/CY' }, /phương thức nhận\/giao/],
    [{ etdFrom: '2026-11-20' }, /ngày khởi hành/],
    [{ quoteProductFilter: 'QUICK_QUOTES_SPOT' }, /loại báo giá/],
  ];
  for (const [change, label] of changes) {
    const v = validateGrounding(screen(id, { ...DEMO, ...change }), Date.now(), resolver);
    assert.equal(pricedCount(v), 0, JSON.stringify(change));
    assert.ok(v.rejectedVi.some((r) => /điều kiện tính giá đã đổi/.test(r) && label.test(r)), JSON.stringify(change));
    assert.match(recommendation(v), /không xếp hạng theo giá/);
    assert.ok(v.factsVi.every((f) => !/\d+ USD\/40HC/.test(f)), 'no certified price text');
  }
  // Changing the customer is rejected as another search altogether.
  const otherCustomer = validateGrounding(screen(id, { ...DEMO, customerIdentifier: 'buyer-x' }), Date.now(), resolver);
  assert.equal(otherCustomer.optionFacts.length, 0);
});

test('B. Unconfirmed conditions, strict LIVE assumptions and missing records fail closed', () => {
  // AI-extracted weight not yet confirmed: DEMO search, but price not verified.
  const fromEmail = markUnconfirmedCargo(DEMO, ['cargoGrossWeightKg'], 'AI_EMAIL');
  const a = record(fromEmail);
  const v = validateGrounding(screen(a.id, fromEmail), Date.now(), a.resolver);
  assert.equal(pricedCount(v), 0);
  assert.ok(v.rejectedVi.some((r) => /chưa được xác nhận \(cargoGrossWeightKg/.test(r)));

  // Screen in LIVE prices mode still holding unconfirmed DEMO preset cargo.
  const b = record();
  const live = validateGrounding(screen(b.id, DEMO, 'LIVE'), Date.now(), b.resolver);
  assert.equal(pricedCount(live), 0);

  // A search recorded without its pricing conditions certifies no price.
  const c = record(DEMO, { pricing: undefined });
  const legacy = validateGrounding(screen(c.id), Date.now(), c.resolver);
  assert.equal(pricedCount(legacy), 0);
  assert.ok(legacy.rejectedVi.some((r) => /không ghi nhận/.test(r)));

  // A browser payload without pricing conditions (old/forged client) certifies no price.
  const d = record();
  const noPricing = { ...screen(d.id), pricing: undefined };
  assert.equal(pricedCount(validateGrounding(noPricing, Date.now(), d.resolver)), 0);
});

test('B. The recorded quotation product is applied to server-side rate matching', () => {
  const spotOnly = { ...DEMO, quoteProductFilter: 'QUICK_QUOTES_SPOT' as const };
  const { id, resolver } = record(spotOnly);
  const v = validateGrounding(screen(id, spotOnly), Date.now(), resolver);
  const priced = v.optionFacts.filter((o) => o.option.rate);
  assert.ok(priced.length > 0);
  assert.ok(priced.every((o) => o.option.rate!.productType === 'QUICK_QUOTES_SPOT'));
});

// --- C. Monitoring --------------------------------------------------------------------

const call = (unlocode: string, voyage: string, arr?: string, dep?: string, tz = 'UTC+1') => ({
  transportCallReference: `${unlocode}-${voyage}-${arr || dep}`,
  unlocode,
  locationName: unlocode,
  carrierImportVoyageNumber: voyage,
  carrierExportVoyageNumber: voyage,
  arrivalDateTime: arr,
  arrivalTimezone: arr ? tz : undefined,
  arrivalClassifierCode: 'EST',
  departureDateTime: dep,
  departureTimezone: dep ? tz : undefined,
  departureClassifierCode: 'EST',
  cutOffs: [],
});
const vessel = (calls: ReturnType<typeof call>[]): NormalizedVesselSchedule =>
  ({
    carrierCode: 'HLCU',
    carrierName: 'Hapag-Lloyd',
    sourceMode: 'LIVE',
    sourceLabelVi: '',
    carrierServiceCode: 'FE3',
    carrierServiceName: 'FE3',
    isDummyVessel: false,
    vesselName: 'EXAMPLE VOYAGER AK',
    vesselIMONumber: '9801016',
    transportCalls: calls,
  }) as unknown as NormalizedVesselSchedule;
const item = (over: Partial<MonitoredItinerary> = {}): MonitoredItinerary => ({
  recordId: 'R',
  carrierCode: 'HLCU',
  carrierServiceCode: 'FE3',
  vesselName: 'EXAMPLE VOYAGER AK',
  polCode: 'VNHPH',
  podCode: 'DEHAM',
  baselineEtd: '2026-10-25 14:30',
  baselineEtdTimezone: 'UTC+7',
  baselineEta: '2026-11-27 15:00',
  baselineEtaTimezone: 'UTC+1',
  ...over,
});

test('C. Missing or unparsable baselines never yield ON_SCHEDULE; rotations are chosen correctly', () => {
  const one = vessel([call('DEHAM', '414X', '2026-11-27 15:00')]);
  assert.equal(detectScheduleChange(item(), [one]).status, 'ON_SCHEDULE', 'positive control');

  const missing = detectScheduleChange(item({ baselineEta: undefined }), [one]);
  assert.equal(missing.status, 'CHECK_REQUIRED');
  assert.equal(missing.newEta, '2026-11-27 15:00', 'published ETA still shown');
  assert.equal(detectScheduleChange(item({ baselineEta: '27/11/2026' }), [one]).status, 'CHECK_REQUIRED');

  const two = vessel([call('DEHAM', '414X', '2026-11-27 15:00'), call('DEHAM', '414X', '2027-02-20 15:00')]);
  const noBaselineTwo = detectScheduleChange(item({ baselineEta: '' }), [two]);
  assert.equal(noBaselineTwo.status, 'CHECK_REQUIRED');
  assert.match(noBaselineTwo.summaryVi, /2 điểm ghé/);

  // An unparsable published time never wins candidate selection.
  const withGarbage = vessel([call('DEHAM', '414X', 'TBA'), call('DEHAM', '414X', '2026-11-29 15:00')]);
  const g = detectScheduleChange(item(), [withGarbage]);
  assert.equal(g.status, 'DELAYED');
  assert.equal(g.etaShiftHours, 48);
  assert.equal(detectScheduleChange(item(), [vessel([call('DEHAM', '414X', 'TBA')])]).status, 'CHECK_REQUIRED');

  // POL departure of the same rotation (latest one before the POD arrival), not the first listed.
  const rotations = vessel([
    call('VNHPH', '414X', undefined, '2026-08-25 14:30', 'UTC+7'),
    call('VNHPH', '414X', undefined, '2026-10-25 14:30', 'UTC+7'),
    call('DEHAM', '414X', '2026-11-27 15:00'),
    call('VNHPH', '414X', undefined, '2026-12-25 14:30', 'UTC+7'),
  ]);
  const r = detectScheduleChange(item(), [rotations]);
  assert.equal(r.etdShiftHours, 0);
  assert.equal(r.newEtd, '2026-10-25 14:30');
});

// --- D. Nonintrusive verification UX (Copilot end-to-end, stubbed AI) ------------------

async function copilotWithAi(query: string, replyText: string, grounding?: unknown) {
  const saved = { ...process.env };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ replyText, uiActionType: 'NONE' }) } }] }), {
      status: 200,
    })) as typeof fetch;
  try {
    for (const k of ['GEMINI_API_KEY', 'ANTHROPIC_API_KEY', 'AI_SELECTION_MODE']) delete process.env[k];
    process.env.OPENAI_API_KEY = 'test-key';
    process.env.AI_DEFAULT_PROVIDER = 'openai';
    process.env.OPENAI_BASE_URL = 'http://127.0.0.1/v1';
    let json: any;
    const res = { status() { return this; }, json(d: unknown) { json = d; return this; } };
    await handleCopilotChat({ body: { query, aiProvider: 'openai', grounding } } as any, res as any);
    return json;
  } finally {
    globalThis.fetch = realFetch;
    process.env = saved;
  }
}

const MISSING_DOC = /Không tìm thấy tài liệu đã duyệt|Tài liệu đã duyệt không có nội dung/;

test('D. Model replies remain raw and unassessed independently of retrieved evidence', async () => {
  const { registry, id } = record();
  configureCopilotRuntime({ resolve: (pid) => registry.resolve(pid, 'cfg'), isDemoMode: () => false });

  const grounded = await copilotWithAi('EXAMPLE VOYAGER AK bao nhiêu?', 'EXAMPLE VOYAGER AK giá 3840 USD/40HC, transit 33 ngày.', screen(id));
  assert.equal(grounded.grounding.verificationStatus, 'UNVERIFIED');
  assert.equal(grounded.replyText, 'EXAMPLE VOYAGER AK giá 3840 USD/40HC, transit 33 ngày.');
  assert.ok(grounded.grounding.uncertainty.every((u: string) => !MISSING_DOC.test(u)), grounded.grounding.uncertainty.join(' | '));

  const wrongRole = await copilotWithAi('EXAMPLE VOYAGER AK bao nhiêu?', 'EXAMPLE VOYAGER AK tổng 3840 USD cho cả lô.', screen(id));
  assert.equal(wrongRole.grounding.verificationStatus, 'UNVERIFIED');
  assert.equal(wrongRole.replyText, 'EXAMPLE VOYAGER AK tổng 3840 USD cho cả lô.');

  const rule = await copilotWithAi('Hạn nộp VGM?', 'Theo quy định, VGM phải nộp trước 48 giờ.', screen(id));
  assert.notEqual(rule.grounding.verificationStatus, 'VERIFIED');
  assert.equal(rule.replyText, 'Theo quy định, VGM phải nộp trước 48 giờ.');

  const term = await copilotWithAi('EXAMPLE VOYAGER AK?', 'EXAMPLE VOYAGER AK giá 3840 USD/40HC đã bao gồm THC.', screen(id));
  assert.equal(term.grounding.verificationStatus, 'UNVERIFIED');
  assert.equal(term.replyText, 'EXAMPLE VOYAGER AK giá 3840 USD/40HC đã bao gồm THC.');

  const chat = await copilotWithAi('Xin chào', 'Chào bạn! Bạn muốn ưu tiên giá hay thời gian?', screen(id));
  assert.ok(chat.grounding.uncertainty.every((u: string) => !MISSING_DOC.test(u)));
});

test('D. Deterministic (no AI key) answer from verified facts shows no missing-document warning', async () => {
  const { registry, id } = record();
  configureCopilotRuntime({ resolve: (pid) => registry.resolve(pid, 'cfg'), isDemoMode: () => false });
  const saved = { ...process.env };
  for (const k of ['GEMINI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY']) delete process.env[k];
  try {
    let json: any;
    const res = { status() { return this; }, json(d: unknown) { json = d; return this; } };
    await handleCopilotChat({ body: { query: 'Xin chào', grounding: screen(id) } } as any, res as any);
    assert.ok(json.grounding.verifiedFacts.length > 0);
    assert.ok(json.grounding.uncertainty.every((u: string) => !MISSING_DOC.test(u)), json.grounding.uncertainty.join(' | '));
    // Without any verified data the missing-document note is still shown.
    await handleCopilotChat({ body: { query: 'Xin chào' } } as any, res as any);
    assert.ok(json.grounding.uncertainty.some((u: string) => MISSING_DOC.test(u)));
  } finally {
    process.env = saved;
  }
});
