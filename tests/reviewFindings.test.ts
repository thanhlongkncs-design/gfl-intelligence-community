/**
 * Negative regression tests for the regression case review findings:
 *  R1 client grounding never becomes server-verified LIVE data by format alone
 *  R2 unsupported AI commercial figures never appear as verified answers
 *  R3 explicit provider selection is honoured — no silent fallback
 *  R4 the draft SOP stays out of approved / LIVE knowledge
 *  R5 monitoring matches vessel, voyage and port calls with correct timezones
 * No real carrier or AI requests: providers are unconfigured or fetch is stubbed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  assessAnswer,
  buildGroundingPayload,
  citationSupportsAnswer,
  sanitizeUiAction,
  validateGrounding,
  pricingConditionsForFilters,
} from '../shared/aiGrounding.ts';
import { buildInitialPlannerSearchFilters } from './fixtures/core.ts';
import { matchApplicableRateForSchedule } from './fixtures/oceanDomain.ts';
import { getNormalizedDemoRateOffers, getNormalizedDemoSchedules } from './fixtures/carriers.ts';
import { normalizeHapagVesselScheduleResponse } from '../backend/carriers/hapagLloydScheduleAdapter.ts';
import { ProvenanceRegistry } from '../backend/provenance.ts';
import { KnowledgeBase } from '../backend/knowledge.ts';
import { generateJson } from '../backend/aiGateway.ts';
import { configureCopilotRuntime, handleCopilotChat } from '../backend/copilot.ts';
import { detectScheduleChange, shiftHoursBetween, type MonitoredItinerary } from '../shared/scheduleMonitoring.ts';
import type { NormalizedVesselSchedule, ScheduleOption } from '../shared/types.ts';
const DEMO_PRICING = pricingConditionsForFilters(buildInitialPlannerSearchFilters('MOCK'));

const ROOT = path.resolve(import.meta.dirname, '..');
const demoSchedules = () => getNormalizedDemoSchedules().filter((s) => s.pol.unlocode === 'VNHPH' && s.pod.unlocode === 'DEHAM');

function payloadFor(schedules: ScheduleOption[]) {
  const offers = getNormalizedDemoRateOffers();
  return buildGroundingPayload({
    filters: buildInitialPlannerSearchFilters('MOCK'),
    schedules,
    matchRate: (s) => matchApplicableRateForSchedule(s, { equipmentType: '40HC', containerQuantity: 2 }, offers),
    // DEMO search; the screen's per-option source mode is what R1 tampers with.
    dataMode: { schedules: 'MOCK', prices: 'MOCK' },
  });
}

/** Records one DEMO search (route VNHPH→DEHAM) and returns a resolver scoped to it. */
function demoSearch(registry = new ProvenanceRegistry(), cfg = 'cfg') {
  const id = registry.recordSearch(getNormalizedDemoSchedules(), getNormalizedDemoRateOffers(), {
    configFingerprint: cfg,
    pol: 'VNHPH',
    pod: 'DEHAM',
    equipmentType: '40HC',
    containerQuantity: 2,
    pricing: DEMO_PRICING,
  });
  return { registry, id, resolver: registry.resolve(id, cfg).resolver! };
}

/** Calls the Express handler without HTTP. */
async function callCopilot(body: Record<string, unknown>) {
  let status = 200;
  let json: any;
  const res = {
    status(code: number) {
      status = code;
      return this;
    },
    json(data: unknown) {
      json = data;
      return this;
    },
  };
  await handleCopilotChat({ body } as any, res as any);
  return { status, json };
}

async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved = { ...process.env };
  for (const k of ['GEMINI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'AI_SELECTION_MODE', 'AI_DEFAULT_PROVIDER']) delete process.env[k];
  for (const [k, v] of Object.entries(vars)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  try {
    return await fn();
  } finally {
    process.env = saved;
  }
}

/** Fetch stub: records every URL; OpenAI answers with `openaiBody`, everything else 500. */
function stubFetch(openaiBody: unknown, openaiStatus = 200) {
  const real = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    urls.push(url);
    if (url.startsWith('http://127.0.0.1/')) {
      return new Response(JSON.stringify(openaiBody), { status: openaiStatus });
    }
    return new Response('{"error":{"message":"blocked in test"}}', { status: 500 });
  }) as typeof fetch;
  return { urls, restore: () => (globalThis.fetch = real) };
}

// ---------------------------------------------------------------------------
// R1 — provenance
// ---------------------------------------------------------------------------

test('R1. A fabricated, well-formed LIVE option from the browser is never verified', () => {
  const real = demoSchedules()[0];
  const fake: ScheduleOption = { ...real, id: 'FAKE-LIVE-1', sourceMode: 'LIVE' };
  const payload = payloadFor([fake]);
  payload.options[0].rate = {
    productType: 'QUICK_QUOTES',
    equipmentType: '40HC',
    unitPrice: 999,
    totalPrice: 1998,
    quantity: 2,
    currency: 'USD',
    comparable: true,
    offerValidTo: '2099-01-01T00:00:00Z',
    griRisk: false,
    twinCityChanged: false,
  };
  const v = validateGrounding(payload, Date.now(), demoSearch().resolver);
  assert.ok(
    !v.options.some((o) => o.scheduleId === "FAKE-LIVE-1"),
    "fabrication never enters verified facts",
  );
  assert.ok(
    v.options.length > 0,
    "recorded candidates remain available independently of browser omission",
  );
  assert.ok(v.unverifiedVi.some((f) => f.includes('FAKE-LIVE-1') && f.includes('CHƯA XÁC MINH')));
  assert.equal(v.allowedScheduleIds.has('FAKE-LIVE-1'), false);
  assert.equal(
    sanitizeUiAction({ uiActionType: 'HIGHLIGHT_SCHEDULE', targetId: 'FAKE-LIVE-1' }, v.allowedScheduleIds).uiActionType,
    'NONE'
  );
});

test('R1. Tampered price or source mode on a recorded schedule is replaced by server data', () => {
  const schedules = demoSchedules();
  const payload = payloadFor(schedules);
  const target = payload.options.find((o) => o.rate)!;
  const serverPrice = target.rate!.unitPrice;
  target.rate = { ...target.rate!, unitPrice: 10, totalPrice: 20 }; // too-good-to-be-true price
  target.sourceMode = 'LIVE'; // claims LIVE, server returned DEMO
  const v = validateGrounding(payload, Date.now(), demoSearch().resolver);
  const fact = v.factsVi.find((f) => f.includes(`id ${target.scheduleId}`))!;
  assert.ok(fact.includes(`${serverPrice} USD`), 'server price is used');
  assert.ok(!fact.includes(' 10 USD'), 'browser price never shown as verified');
  assert.ok(fact.includes('[DEMO · máy chủ xác minh]'), 'server source mode wins');
  assert.ok(v.rejectedVi.some((r) => /không khớp dữ liệu máy chủ/.test(r)));
  assert.ok(v.rejectedVi.some((r) => /khác giá máy chủ/.test(r)));
});

test('R1. Copilot (mock AI) with an empty registry shows no verified facts for browser-supplied LIVE data', async () => {
  configureCopilotRuntime({ resolve: (id) => new ProvenanceRegistry().resolve(id, 'cfg'), isDemoMode: () => false });
  await withEnv({}, async () => {
    const { json } = await callCopilot({ query: 'Chuyến nào rẻ nhất?', grounding: payloadFor(demoSchedules()) });
    assert.equal(json.grounding.verifiedFacts.length, 0);
    assert.ok(json.grounding.unverifiedFacts.length > 0);
    assert.doesNotMatch(json.replyText, /\d[\d,.]* USD/, 'no browser-supplied price presented as answer');
  });
});

// ---------------------------------------------------------------------------
// R2 — output validation and citation grounding
// ---------------------------------------------------------------------------

test('R2. Invented money amounts are hidden and the answer is marked unverified', () => {
  const opt = validateGrounding(payloadFor(demoSchedules()), Date.now(), demoSearch().resolver).optionFacts;
  const priced = opt.find((o) => o.option.rate && o.option.carrierCode === 'HLCU')!;
  const vessel = priced.option.vessel;
  const price = priced.option.rate!.unitPrice.toLocaleString('en-US');

  const a = assessAnswer({
    reply: `${vessel} (Hapag-Lloyd) giá ${price} USD/cont. Có thể đàm phán xuống $1,450.`,
    optionFacts: opt,
    approvedCitedTexts: [],
    draftCitedTexts: [],
    userSources: ['Chuyến nào rẻ nhất?'],
  });
  assert.equal(a.status, 'UNVERIFIED');
  assert.ok(a.reply.includes(`${price} USD`));
  assert.match(a.reply, /\[số tiền chưa xác minh\]/);
  assert.doesNotMatch(a.reply, /1,450/);
  assert.deepEqual(a.unsupportedNumbers, [1450]);

  const fromEmail = assessAnswer({
    reply: 'Khách đề xuất 1,600 USD.',
    optionFacts: opt,
    approvedCitedTexts: [],
    draftCitedTexts: [],
    userSources: ['email: target 1600 USD'],
  });
  assert.equal(fromEmail.status, 'PARTIAL');
  assert.match(fromEmail.reply, /1,600 USD/);

  const fromDraft = assessAnswer({
    reply: 'Tối đa 42 ngày.',
    optionFacts: [],
    approvedCitedTexts: [],
    draftCitedTexts: ['tối đa 42 ngày sau ngày khởi hành'],
    userSources: [],
  });
  assert.equal(fromDraft.status, 'PARTIAL');

  const ok = assessAnswer({
    reply: 'Tối đa 42 ngày.',
    optionFacts: [],
    approvedCitedTexts: ['cannot be extended beyond 42 days'],
    draftCitedTexts: [],
    userSources: [],
  });
  assert.equal(ok.status, 'VERIFIED');

  assert.equal(citationSupportsAnswer('Vessel schedules DCSA cursor pagination', 'Giá 3490 USD cho tuyến Hamburg'), false);
  assert.equal(citationSupportsAnswer('beyond 42 days from departure', 'Tối đa 42 ngày'), true);
});

test('R2. Copilot: AI answer with an invented price and an unrelated citation is downgraded', async () => {
  configureCopilotRuntime({ resolve: (id) => new ProvenanceRegistry().resolve(id, 'cfg'), isDemoMode: () => false });
  const kb = new KnowledgeBase(ROOT);
  const unrelated = kb.search('Next-Page-Cursor phân trang vessel schedules')[0];
  assert.ok(unrelated);
  const fetchStub = stubFetch({
    choices: [
      {
        message: {
          content: JSON.stringify({
            replyText: 'Hapag-Lloyd chào 1,234 USD/cont cho tuyến này.',
            actionBadge: 'Giá',
            uiActionType: 'NONE',
            targetId: '',
            sortPriority: '',
            budgetLimitUsd: 0,
            interpretation: '',
            uncertainty: [],
            citationIds: [unrelated.id],
          }),
        },
      },
    ],
  });
  try {
    await withEnv({ AI_DEFAULT_PROVIDER: 'openai', OPENAI_API_KEY: 'k', OPENAI_BASE_URL: 'http://127.0.0.1/v1' }, async () => {
      const { json } = await callCopilot({ query: 'Giá Hapag-Lloyd tuyến này bao nhiêu?', aiProvider: 'openai' });
      assert.equal(json.grounding.verificationStatus, 'UNVERIFIED');
      assert.equal(json.replyText, 'Hapag-Lloyd chào 1,234 USD/cont cho tuyến này.');
      assert.ok(json.grounding.citations.every((c: any) => c.id === unrelated.id), 'only retrieved citation IDs survive');
    });
  } finally {
    fetchStub.restore();
  }
  assert.ok(fetchStub.urls.every((u) => u.startsWith('http://127.0.0.1/')), 'no other provider contacted');
});

// ---------------------------------------------------------------------------
// R3 — provider selection
// ---------------------------------------------------------------------------

test('R3. Explicit provider selection never falls back, even in AUTO mode', async () => {
  const req = { system: 's', prompt: 'p', schema: { type: 'object' } };
  // Chosen provider not configured: other configured providers are not used.
  const stub1 = stubFetch({ choices: [{ message: { content: '{"replyText":"from openai"}' } }] });
  try {
    await withEnv({ AI_SELECTION_MODE: 'AUTO', OPENAI_API_KEY: 'k', OPENAI_BASE_URL: 'http://127.0.0.1/v1' }, async () => {
      const r = await generateJson(req, 'anthropic');
      assert.equal(r.json, null);
      assert.equal(r.provider, 'mock');
      assert.equal(r.fallbackUsed, false);
      assert.match(r.refusedReasonVi || '', /không tự chuyển/);
    });
  } finally {
    stub1.restore();
  }
  assert.equal(stub1.urls.length, 0, 'OpenAI must not be called when Claude was chosen');

  // Chosen provider fails: no second provider is attempted (Gemini/Claude would hit the stub).
  const stub2 = stubFetch({ error: { message: 'down' } }, 500);
  try {
    await withEnv(
      { AI_SELECTION_MODE: 'AUTO', OPENAI_API_KEY: 'k', OPENAI_BASE_URL: 'http://127.0.0.1/v1', GEMINI_API_KEY: 'g', ANTHROPIC_API_KEY: 'a' },
      async () => {
        const r = await generateJson(req, 'openai');
        assert.equal(r.json, null);
        assert.equal(r.attempts.length, 1);
        assert.equal(r.attempts[0].provider, 'openai');
        assert.match(r.refusedReasonVi || '', /không tự chuyển/);
      }
    );
  } finally {
    stub2.restore();
  }
  assert.ok(stub2.urls.every((u) => u.startsWith('http://127.0.0.1/')), `unexpected calls: ${stub2.urls.join(', ')}`);

  // MANUAL mode with "auto": only the default provider.
  const stub3 = stubFetch({ error: { message: 'down' } }, 500);
  try {
    await withEnv(
      { AI_SELECTION_MODE: 'MANUAL', AI_DEFAULT_PROVIDER: 'openai', OPENAI_API_KEY: 'k', OPENAI_BASE_URL: 'http://127.0.0.1/v1', GEMINI_API_KEY: 'g' },
      async () => {
        const r = await generateJson(req, 'auto');
        assert.equal(r.attempts.length, 1);
      }
    );
  } finally {
    stub3.restore();
  }
  assert.ok(stub3.urls.every((u) => u.startsWith('http://127.0.0.1/')));
});

// ---------------------------------------------------------------------------
// R4 — draft SOP
// ---------------------------------------------------------------------------

test('R4. Draft SOP is excluded from approved knowledge and from LIVE; DEMO shows it as draft', async () => {
  const kb = new KnowledgeBase(ROOT);
  const q = 'Hạn ETA gửi Prices tối đa 42 ngày sau ngày khởi hành?';
  assert.ok(kb.search(q).every((h) => h.docId !== 'community-drafts'));
  const demo = kb.search(q, 4, 4, { includeDrafts: true });
  assert.ok(demo.some((h) => h.docId === 'community-drafts' && h.status === 'DRAFT'));

  await withEnv({}, async () => {
    configureCopilotRuntime({ resolve: (id) => new ProvenanceRegistry().resolve(id, 'cfg'), isDemoMode: () => false });
    const live = await callCopilot({ query: q });
    assert.ok(live.json.grounding.citations.every((c: { id: string }) => !c.id.startsWith('community-drafts')));

    configureCopilotRuntime({ resolve: (id) => new ProvenanceRegistry().resolve(id, 'cfg'), isDemoMode: () => true });
    const demoAnswer = await callCopilot({ query: q });
    const draftCitation = demoAnswer.json.grounding.citations.find((c: { draft?: boolean }) => c.draft);
    assert.ok(draftCitation, 'DEMO keeps the draft SOP usable');
    assert.notEqual(demoAnswer.json.grounding.verificationStatus, 'VERIFIED', 'draft support is never fully verified');
    assert.match(demoAnswer.json.replyText, /bản nháp chưa phê duyệt/);
  });
});

// ---------------------------------------------------------------------------
// R5 — monitoring matching and timezones
// ---------------------------------------------------------------------------

function vessel(over: Partial<NormalizedVesselSchedule> & { calls: NormalizedVesselSchedule['transportCalls'] }): NormalizedVesselSchedule {
  return {
    id: 'V',
    carrierCode: 'HLCU',
    carrierName: 'Hapag-Lloyd',
    sourceMode: 'LIVE',
    sourceLabelVi: '',
    carrierServiceCode: 'FE3',
    carrierServiceName: 'FE3',
    isDummyVessel: false,
    vesselName: 'EXAMPLE VOYAGER AK',
    vesselIMONumber: '9801016',
    transportCalls: over.calls,
    ...over,
  };
}
const call = (unlocode: string, voyage: string, arr?: [string, string?, string?], dep?: [string, string?, string?]) => ({
  transportCallReference: `${unlocode}-${voyage}`,
  unlocode,
  locationName: unlocode,
  carrierImportVoyageNumber: voyage,
  carrierExportVoyageNumber: voyage,
  arrivalDateTime: arr?.[0],
  arrivalTimezone: arr?.[1],
  arrivalClassifierCode: arr?.[2] ?? 'EST',
  departureDateTime: dep?.[0],
  departureTimezone: dep?.[1],
  departureClassifierCode: dep?.[2] ?? 'EST',
  cutOffs: [],
});
const item = (over: Partial<MonitoredItinerary> = {}): MonitoredItinerary => ({
  recordId: 'R',
  carrierCode: 'HLCU',
  carrierServiceCode: 'FE3',
  vesselName: 'EXAMPLE VOYAGER AK',
  voyage: '414X',
  polCode: 'VNHPH',
  podCode: 'DEHAM',
  baselineEtd: '2026-10-25 14:30',
  baselineEtdTimezone: 'UTC+7',
  baselineEta: '2026-11-27 15:00',
  baselineEtaTimezone: 'UTC+1',
  ...over,
});

test('R5. Timezones: same instant in different offsets is on schedule; half-hour offsets kept', () => {
  // 21:00 UTC+7 == 15:00 UTC+1 — the old wall-clock comparison reported a 6 h shift.
  assert.equal(shiftHoursBetween('2026-11-27 21:00', 'UTC+7', '2026-11-27 15:00', 'UTC+1').hours, 0);
  assert.equal(shiftHoursBetween('2026-11-27 15:00', undefined, '2026-11-27 15:00', 'UTC+1').timezoneAssumed, true);
  const v = vessel({ calls: [call('DEHAM', '414X', ['2026-11-27 15:00', 'UTC+1'])] });
  const r = detectScheduleChange(item({ baselineEta: '2026-11-27 21:00', baselineEtaTimezone: 'UTC+7' }), [v]);
  assert.equal(r.status, 'ON_SCHEDULE');
  assert.equal(r.timezoneAssumed, false);

  const { vesselSchedules } = normalizeHapagVesselScheduleResponse(
    [
      {
        carrierServiceName: 'X',
        carrierServiceCode: 'IN1',
        vesselSchedules: [
          {
            vessel: { vesselIMONumber: '9000001', name: 'TEST' },
            isDummyVessel: false,
            transportCalls: [
              {
                transportCallReference: 't1',
                carrierImportVoyageNumber: '1W',
                location: { UNLocationCode: 'INNSA' },
                timestamps: [{ eventTypeCode: 'ARRI', eventClassifierCode: 'EST', eventDateTime: '2026-11-10T08:00:00+05:30' }],
              },
            ],
          },
        ],
      },
    ] as any,
    'LIVE'
  );
  assert.equal(vesselSchedules[0].transportCalls[0].arrivalTimezone, 'UTC+5:30');
});

test('R5. Wrong vessel, wrong voyage or another rotation never produce a delay alert', () => {
  const later = vessel({ calls: [call('DEHAM', '414X', ['2026-11-30 15:00', 'UTC+1'])] });
  // Same name, different IMO (another ship): not matched
  assert.equal(detectScheduleChange(item({ vesselIMONumber: '1234567' }), [later]).status, 'NOT_IN_SERVICE_SCHEDULE');
  // Provider omits the IMO: fall back to the exact vessel name
  const noImo = vessel({ vesselIMONumber: undefined, calls: [call('DEHAM', '414X', ['2026-11-27 15:00', 'UTC+1'])] });
  assert.equal(detectScheduleChange(item({ vesselIMONumber: '9801016' }), [noImo]).status, 'ON_SCHEDULE');
  // Same vessel, other voyage
  assert.equal(detectScheduleChange(item({ voyage: '650W' }), [later]).status, 'VOYAGE_NOT_FOUND');
  // POD call 5 weeks away = another rotation
  const farAway = vessel({ calls: [call('DEHAM', '414X', ['2027-01-05 15:00', 'UTC+1'])] });
  assert.equal(detectScheduleChange(item(), [farAway]).status, 'PORT_CALL_MISSING');
  // Two rotations of the same voyage code: the one near the saved ETA is used
  const two = vessel({
    calls: [call('DEHAM', '414X', ['2026-11-28 15:00', 'UTC+1']), call('DEHAM', '414X', ['2027-02-20 15:00', 'UTC+1'])],
  });
  assert.equal(detectScheduleChange(item(), [two]).etaShiftHours, 24);
});

test('R5. Only estimated/actual times raise delays; planned revisions and dummy vessels do not', () => {
  const est = vessel({ calls: [call('DEHAM', '414X', ['2026-11-29 15:00', 'UTC+1', 'EST'])] });
  assert.equal(detectScheduleChange(item(), [est]).status, 'DELAYED');
  const act = vessel({ calls: [call('DEHAM', '414X', ['2026-11-25 15:00', 'UTC+1', 'ACT'])] });
  assert.equal(detectScheduleChange(item(), [act]).status, 'EARLIER');
  const pln = vessel({ calls: [call('DEHAM', '414X', ['2026-11-29 15:00', 'UTC+1', 'PLN'])] });
  const p = detectScheduleChange(item(), [pln]);
  assert.equal(p.status, 'SCHEDULE_CHANGED');
  assert.notEqual(p.tone, 'danger');
  const dummy = vessel({ isDummyVessel: true, calls: [call('DEHAM', '414X', ['2026-12-05 15:00', 'UTC+1', 'EST'])] });
  assert.equal(detectScheduleChange(item(), [dummy]).status, 'CHECK_REQUIRED');
  // POL departure after the POD arrival is another rotation: ETD not compared
  const badPol = vessel({
    calls: [call('DEHAM', '414X', ['2026-11-27 15:00', 'UTC+1']), call('VNHPH', '414X', undefined, ['2026-12-20 10:00', 'UTC+7'])],
  });
  assert.equal(detectScheduleChange(item(), [badPol]).etdShiftHours, undefined);
});
