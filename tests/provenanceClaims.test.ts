/**
 * Negative regressions for the second regression case review:
 *  - provenance is isolated per search / customer / carrier configuration
 *  - AI verification fails closed (unsupported claims, wrong-context prices,
 *    interpretation-only errors, keyword-only citations)
 * No real carrier or AI requests (fetch stubbed, providers unconfigured).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { assessAnswer, buildGroundingPayload, validateGrounding, pricingConditionsForFilters } from '../shared/aiGrounding.ts';
import { buildInitialPlannerSearchFilters } from './fixtures/core.ts';
import { matchApplicableRateForSchedule } from './fixtures/oceanDomain.ts';
import { getNormalizedDemoRateOffers, getNormalizedDemoSchedules, HapagLloydCarrierAdapter } from './fixtures/carriers.ts';
import { ProvenanceRegistry } from '../backend/provenance.ts';
import { configureCopilotRuntime, handleCopilotChat } from '../backend/copilot.ts';
import type { DemoFreightRateOffer, ScheduleOption } from '../shared/types.ts';
const DEMO_PRICING = pricingConditionsForFilters(buildInitialPlannerSearchFilters('MOCK'));

const route = () =>
  getNormalizedDemoSchedules().filter((s) => s.pol.unlocode === 'VNHPH' && s.pod.unlocode === 'DEHAM');

function payload(schedules: ScheduleOption[], offers: DemoFreightRateOffer[], extra: { provenanceId?: string; customer?: string } = {}) {
  return buildGroundingPayload({
    filters: { ...buildInitialPlannerSearchFilters('MOCK'), customerIdentifier: extra.customer ?? '' },
    schedules,
    matchRate: (s) => matchApplicableRateForSchedule(s, { equipmentType: '40HC', containerQuantity: 2 }, offers),
    dataMode: { schedules: 'MOCK', prices: 'MOCK' },
    provenanceId: extra.provenanceId,
  });
}

/** Same offers with every per-container amount raised by `delta` (a different, independent search). */
function shiftedOffers(delta: number): DemoFreightRateOffer[] {
  return getNormalizedDemoRateOffers().map((o) => {
    const copy = structuredClone(o);
    for (const b of Object.values(copy.equipmentRates)) {
      if (!b) continue;
      b.comparableUnitRate += delta;
      b.oceanFreight += delta;
      const sea = b.charges.find((c) => c.category === 'OCEAN_FREIGHT');
      if (sea?.amount !== undefined) sea.amount += delta;
    }
    return copy;
  });
}

async function callCopilot(body: Record<string, unknown>) {
  let json: any;
  const res = { status() { return this; }, json(d: unknown) { json = d; return this; } };
  await handleCopilotChat({ body } as any, res as any);
  return json;
}

// --- Provenance isolation ---------------------------------------------------

test('P1. Offers from another search never verify (or price) this search', () => {
  const registry = new ProvenanceRegistry();
  const ctx = { configFingerprint: 'cfg', pol: 'VNHPH', pod: 'DEHAM', equipmentType: '40HC', containerQuantity: 2, pricing: DEMO_PRICING };
  const offersA = getNormalizedDemoRateOffers();
  const offersB = shiftedOffers(500); // e.g. another customer's quote
  const idA = registry.recordSearch(route(), offersA, ctx);
  const idB = registry.recordSearch(route(), offersB, ctx);

  const resolverA = registry.resolve(idA, 'cfg').resolver!;
  const resolverB = registry.resolve(idB, 'cfg').resolver!;
  assert.notEqual(resolverA.getOffers(), resolverB.getOffers());

  // Browser shows search A; verification must use A's offers only.
  const vA = validateGrounding(payload(route(), offersA, { provenanceId: idA }), Date.now(), resolverA);
  const pricesA = vA.optionFacts.filter((o) => o.option.rate).map((o) => o.option.rate!.unitPrice);
  const vB = validateGrounding(payload(route(), offersB, { provenanceId: idB }), Date.now(), resolverB);
  const pricesB = vB.optionFacts.filter((o) => o.option.rate).map((o) => o.option.rate!.unitPrice);
  assert.ok(pricesA.length > 0);
  assert.deepEqual(pricesB, pricesA.map((p) => p + 500));

  // B's prices sent against A's record are rejected and replaced by A's.
  const mixed = validateGrounding(payload(route(), offersB, { provenanceId: idA }), Date.now(), resolverA);
  assert.deepEqual(mixed.optionFacts.filter((o) => o.option.rate).map((o) => o.option.rate!.unitPrice), pricesA);
  assert.ok(mixed.rejectedVi.some((r) => /khác giá máy chủ/.test(r)));

  // A schedule that only exists in another search is unverified here.
  const foreign = { ...route()[0], id: 'ONLY-IN-B' };
  const idOnlyB = registry.recordSearch([foreign], offersB, ctx);
  const vForeign = validateGrounding(payload([foreign], offersB), Date.now(), resolverA);
  assert.equal(vForeign.allowedScheduleIds.has("ONLY-IN-B"), false);
  assert.deepEqual(
    vForeign.options,
    vA.options,
    "foreign browser facts cannot replace the authoritative universe",
  );
  assert.ok(registry.resolve(idOnlyB, 'cfg').resolver?.getSchedule('ONLY-IN-B'));
  assert.equal(resolverA.getSchedule('ONLY-IN-B'), undefined);
});

test('P2. Another customer or route on screen is never verified by an earlier search', () => {
  const registry = new ProvenanceRegistry();
  const id = registry.recordSearch(route(), getNormalizedDemoRateOffers(), {
    configFingerprint: 'cfg',
    pol: 'VNHPH',
    pod: 'DEHAM',
    equipmentType: '40HC',
    containerQuantity: 2,
    customerIdentifier: 'buyer-a@example.com',
    pricing: pricingConditionsForFilters({ ...buildInitialPlannerSearchFilters('MOCK'), customerIdentifier: 'buyer-a@example.com' }),
  });
  const resolver = registry.resolve(id, 'cfg').resolver!;
  const other = validateGrounding(
    payload(route(), getNormalizedDemoRateOffers(), { provenanceId: id, customer: 'buyer-b@example.com' }),
    Date.now(),
    resolver
  );
  assert.equal(other.factsVi.length, 0);
  assert.ok(other.rejectedVi.some((r) => /khác lần tìm kiếm/.test(r)));
  const same = validateGrounding(
    payload(route(), getNormalizedDemoRateOffers(), { provenanceId: id, customer: 'buyer-a@example.com' }),
    Date.now(),
    resolver
  );
  assert.ok(same.factsVi.length > 0);
});

test('P3. Credential / base URL / mode rotation invalidates every earlier search record', async () => {
  const adapter = new HapagLloydCarrierAdapter({ schedulesMode: 'LIVE', pricesMode: 'LIVE', clientId: 'ID', clientSecret: 'S1' });
  const before = adapter.getConfigFingerprint();
  adapter.configureRuntime({ clientId: 'ID', clientSecret: 'S1' });
  assert.equal(adapter.getConfigFingerprint(), before, 'identical config keeps the fingerprint');
  assert.equal(before.includes('S1'), false, 'fingerprint never exposes secrets');
  adapter.configureRuntime({ pricesClientSecret: 'S2' });
  const rotated = adapter.getConfigFingerprint();
  assert.notEqual(rotated, before);
  adapter.configureRuntime({ schedulesBaseUrl: 'https://mock.api-portal.hlag.com/v1' });
  assert.notEqual(adapter.getConfigFingerprint(), rotated);
  adapter.setPricesMode('MOCK');
  const afterMode = adapter.getConfigFingerprint();

  const registry = new ProvenanceRegistry();
  const id = registry.recordSearch(route(), getNormalizedDemoRateOffers(), { configFingerprint: before, pol: 'VNHPH', pod: 'DEHAM', equipmentType: '40HC', containerQuantity: 2, pricing: DEMO_PRICING });
  const stale = registry.resolve(id, afterMode);
  assert.equal(stale.resolver, undefined);
  assert.match(stale.reasonVi || '', /Cấu hình API/);
  assert.equal(registry.resolve('unknown-id', afterMode).resolver, undefined);

  // End to end: the Copilot shows nothing as verified after rotation.
  configureCopilotRuntime({ resolve: (pid) => registry.resolve(pid, afterMode), isDemoMode: () => false });
  const saved = { ...process.env };
  for (const k of ['GEMINI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY']) delete process.env[k];
  try {
    const json = await callCopilot({ query: 'Giá rẻ nhất?', grounding: payload(route(), getNormalizedDemoRateOffers(), { provenanceId: id }) });
    assert.equal(json.grounding.verifiedFacts.length, 0);
    assert.ok(json.grounding.uncertainty.some((u: string) => /Cấu hình API/.test(u)));
  } finally {
    process.env = saved;
  }
});

// --- Fail-closed answer verification -----------------------------------------

function facts() {
  const registry = new ProvenanceRegistry();
  // Match the payload's filters at the test clock, not the module-load wall clock.
  const pricing = pricingConditionsForFilters(buildInitialPlannerSearchFilters('MOCK'));
  const id = registry.recordSearch(route(), getNormalizedDemoRateOffers(), { configFingerprint: 'cfg', pol: 'VNHPH', pod: 'DEHAM', equipmentType: '40HC', containerQuantity: 2, pricing });
  const v = validateGrounding(payload(route(), getNormalizedDemoRateOffers(), { provenanceId: id }), Date.now(), registry.resolve(id, 'cfg').resolver);
  const priced = v.optionFacts.filter((o) => o.option.rate);
  const madrid = priced.find((o) => o.option.vessel === 'EXAMPLE VOYAGER AK')!;
  const kinney = priced.find((o) => o.option.vessel === 'EXAMPLE VOYAGER AO')!;
  assert.ok(madrid && kinney && madrid.option.rate!.unitPrice !== kinney.option.rate!.unitPrice);
  return { optionFacts: v.optionFacts, madrid, kinney };
}
const fmt = (n: number) => n.toLocaleString('en-US');
const base = { approvedCitedTexts: [] as string[], draftCitedTexts: [] as string[], userSources: [] as string[] };

test('C1. A correct single-option claim is VERIFIED; general text is never VERIFIED', (t) => {
  // Positive provenance control uses the fixed demo offers before their expiry.
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-11-10T00:00:00Z')});
  const { optionFacts, madrid } = facts();
  const ok = assessAnswer({ ...base, optionFacts, reply: `EXAMPLE VOYAGER AK: ${fmt(madrid.option.rate!.unitPrice)} USD/40HC, ${madrid.option.transitDays} ngày.` });
  assert.equal(ok.status, 'VERIFIED', JSON.stringify(ok));
  const general = assessAnswer({ ...base, optionFacts, reply: 'Incoterms FOB nghĩa là người bán giao hàng lên tàu.' });
  assert.notEqual(general.status, 'VERIFIED', 'nothing traced → not verified');
});

test('C2. A price of another vessel attached to this vessel is flagged and hidden', () => {
  const { optionFacts, kinney } = facts();
  const wrong = fmt(kinney.option.rate!.unitPrice);
  const a = assessAnswer({ ...base, optionFacts, reply: `EXAMPLE VOYAGER AK có giá ${wrong} USD/cont.` });
  assert.equal(a.status, 'UNVERIFIED');
  assert.ok(a.wrongContextNumbers.includes(kinney.option.rate!.unitPrice));
  assert.doesNotMatch(a.reply, new RegExp(wrong.replace(',', ',?')));
  assert.match(a.reply, /\[số tiền chưa xác minh\]/);
  // Same number without naming a vessel: unattributed, never VERIFIED.
  const loose = assessAnswer({ ...base, optionFacts, reply: `Giá thấp nhất là ${wrong} USD/cont.` });
  assert.notEqual(loose.status, 'VERIFIED');
});

test('C3. Unsupported non-numeric commercial assertions are not VERIFIED', () => {
  const { optionFacts, madrid } = facts();
  const a = assessAnswer({
    ...base,
    optionFacts,
    reply: `EXAMPLE VOYAGER AK: ${fmt(madrid.option.rate!.unitPrice)} USD/40HC. Giá này đã bao gồm phí THC và hãng sẽ giảm giá tuần sau.`,
  });
  assert.notEqual(a.status, 'VERIFIED');
  assert.ok(a.notesVi.some((n) => /chưa đối chiếu/.test(n)));
});

test('C4. An error only in the interpretation still fails the answer', () => {
  const { optionFacts, madrid } = facts();
  const a = assessAnswer({
    ...base,
    optionFacts,
    reply: `EXAMPLE VOYAGER AK: ${fmt(madrid.option.rate!.unitPrice)} USD/40HC.`,
    interpretation: 'Theo tôi tuần sau giá sẽ chỉ còn 1,350 USD.',
  });
  assert.equal(a.status, 'UNVERIFIED');
  assert.match(a.interpretation, /\[số tiền chưa xác minh\]/);
  assert.ok(a.reply.includes(fmt(madrid.option.rate!.unitPrice)), 'correct reply text untouched');
  assert.ok(a.notesVi.some((n) => n.startsWith('(Diễn giải)')));
});

test('C5. Shared citation keywords do not verify a commercial claim', () => {
  const { optionFacts } = facts();
  const a = assessAnswer({
    ...base,
    optionFacts,
    approvedCitedTexts: ['Quick Quotes Spot offers include cancellation fee and no-show fee terms for the requested equipment.'],
    reply: 'Báo giá Spot đã bao gồm phí hủy và phí no-show, nên không phát sinh thêm chi phí.',
  });
  assert.notEqual(a.status, 'VERIFIED');
});

test('C6. Copilot preserves model price text and interpretation without semantic redaction', async () => {
  const registry = new ProvenanceRegistry();
  const id = registry.recordSearch(route(), getNormalizedDemoRateOffers(), { configFingerprint: 'cfg', pol: 'VNHPH', pod: 'DEHAM', equipmentType: '40HC', containerQuantity: 2, pricing: DEMO_PRICING });
  configureCopilotRuntime({ resolve: (pid) => registry.resolve(pid, 'cfg'), isDemoMode: () => false });
  const { kinney, madrid } = facts();
  const answers = [
    { replyText: `EXAMPLE VOYAGER AK có giá ${fmt(kinney.option.rate!.unitPrice)} USD/cont.`, interpretation: '' },
    { replyText: `EXAMPLE VOYAGER AK: ${fmt(madrid.option.rate!.unitPrice)} USD/40HC.`, interpretation: 'Dự báo tháng sau còn 1,111 USD.' },
  ];
  const saved = { ...process.env };
  const realFetch = globalThis.fetch;
  const urls: string[] = [];
  try {
    for (const k of ['GEMINI_API_KEY', 'ANTHROPIC_API_KEY']) delete process.env[k];
    process.env.OPENAI_API_KEY = 'k';
    process.env.AI_DEFAULT_PROVIDER = 'openai';
    process.env.OPENAI_BASE_URL = 'http://127.0.0.1/v1';
    for (const ans of answers) {
      globalThis.fetch = (async (input: string | URL | Request) => {
        urls.push(String(input instanceof Request ? input.url : input));
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ ...ans, actionBadge: '', uiActionType: 'NONE', targetId: '', sortPriority: '', budgetLimitUsd: 0, uncertainty: [], citationIds: [] }) } }],
          }),
          { status: 200 }
        );
      }) as typeof fetch;
      const json = await callCopilot({
        query: 'Giá EXAMPLE VOYAGER AK?',
        aiProvider: 'openai',
        grounding: payload(route(), getNormalizedDemoRateOffers(), { provenanceId: id }),
      });
      assert.equal(json.grounding.verificationStatus, 'UNVERIFIED');
      assert.equal(json.replyText, ans.replyText);
      assert.equal(json.grounding.interpretation, ans.interpretation);
    }
  } finally {
    globalThis.fetch = realFetch;
    process.env = saved;
  }
  assert.ok(urls.every((u) => u.startsWith('http://127.0.0.1/')));
});

test('price claims require current, compatible evidence; historical facts remain labelled', () => {
  const source = facts()
    .optionFacts.filter((f) => f.option.rate)
    .slice(0, 2);
  assert.equal(source.length, 2);
  const now = Date.parse('2026-11-12T12:00:00Z');
  const current = source.map((f, i) => ({
    ...f,
    option: {
      ...f.option,
      rate: {
        ...f.option.rate!,
        unitPrice: 1000 + i * 500,
        totalPrice: (1000 + i * 500) * f.option.rate!.quantity,
        comparable: true,
        feeScope: 'SEA/USD/CONTAINER',
        pricingConditions: 'same-cargo',
        offerValidTo: '2026-11-13T12:00:00Z',
      },
    },
  }));
  const check = (optionFacts: typeof current, reply: string) =>
    assessAnswer({ ...base, now, optionFacts, reply });
  const [a, b] = current.map((f) => f.option.vessel);
  const cheaper = `${a} rẻ hơn ${b}.`;
  assert.equal(check(current, cheaper).status, 'VERIFIED');
  assert.equal(check(current, `${a} cheaper than ${b}.`).status, 'VERIFIED');
  assert.equal(check(current, `${a} tiết kiệm hơn ${b}.`).status, 'VERIFIED');
  assert.equal(check(current, `${a} rẻ nhất.`).status, 'VERIFIED');
  for (const change of [
    { offerValidTo: undefined },
    { offerValidTo: 'not-a-date' },
    { offerValidTo: '2026-11-12T11:59:59Z' },
    { offerValidTo: '2026-11-12T12:00:00Z' },
    { totalPrice: Number.NaN },
    { unitPrice: 100001, totalPrice: 200002 },
    { currency: 'EUR' },
    { equipmentType: '20GP' },
    { comparable: false },
    { pricingConditions: undefined },
    { pricingConditions: 'different-cargo' },
    { quantity: 3, totalPrice: 3000 },
    { feeScope: undefined },
    { feeScope: '[]' },
    { feeScope: 'SEA+LOCAL/USD/CONTAINER' },
  ]) {
    const incompatible = structuredClone(current);
    Object.assign(incompatible[0].option.rate!, change);
    assert.notEqual(
      check(incompatible, cheaper).status,
      'VERIFIED',
      JSON.stringify(change),
    );
    assert.notEqual(check(incompatible, `${a} rẻ nhất.`).status, 'VERIFIED');
    assert.notEqual(
      check(incompatible, `${a} tiết kiệm hơn ${b}.`).status,
      'VERIFIED',
    );
  }
  const mixed = structuredClone(current);
  mixed[0].option.sourceMode = 'LIVE';
  assert.notEqual(check(mixed, cheaper).status, 'VERIFIED');
  assert.notEqual(check(mixed, `${a} rẻ nhất.`).status, 'VERIFIED');
  const historical = structuredClone(current);
  historical[0].option.rate!.offerValidTo = '2026-11-12T11:59:59Z';
  historical[0].factVi += ' Giá lịch sử 1000 USD.';
  assert.equal(
    check(historical, `${b} rẻ nhất.`).status,
    'VERIFIED',
    'historical prices do not compete with current prices',
  );
  assert.equal(
    check(historical, `${a}: giá lịch sử đã hết hiệu lực 1000 USD/40HC.`)
      .status,
    'VERIFIED',
  );
  assert.notEqual(
    check(historical, `${a}: giá 1000 USD/40HC.`).status,
    'VERIFIED',
  );
  assert.equal(check(historical, `${a}: giá 999999 USD.`).status, 'UNVERIFIED', 'historical labelling never downgrades unsupported money');
  assert.notEqual(check(current, `${b} rẻ hơn ${a}.`).status, 'VERIFIED');
});

test("complete server universe (12+ options) determines recommendations and rejects subset superlatives", async () => {
  const { commercialDecisionFixture } = await import("./fixtures/core.ts");
  const { computeRouteIntelligence } = await import("../shared/intelligence.ts");
  const { quoteRateFor } = await import("../shared/shipmentOptions.ts");
  const { OPTIMIZATION_PRIORITIES } = await import("../shared/types.ts");
  const now = Date.parse("2026-11-12T00:00:00Z");
  const f = commercialDecisionFixture(now);
  const filler = Array.from({ length: 8 }, (_, i) => ({
    ...f.schedules[1],
    id: `FILLER-${i}`,
    motherVessel: `FILLER VESSEL ${i}`,
    eta: "2027-02-01 00:00",
    etd: "2026-12-01 00:00",
    transitDays: 50,
    transshipmentCount: 4,
  }));
  const schedules = [...filler, ...f.schedules];
  const offers = [
    ...f.offers,
    ...filler.map((s, i) => ({
      ...f.offers[1],
      id: `FILLER-PRICE-${i}`,
      scheduleId: s.id,
    })),
  ];
  const registry = new ProvenanceRegistry();
  const id = registry.recordSearch(schedules, offers, {
    configFingerprint: "full",
    pol: f.filters.polCode,
    pod: f.filters.podCode,
    equipmentType: "40HC",
    containerQuantity: 2,
    pricing: pricingConditionsForFilters(f.filters),
    filters: f.filters,
  });
  const resolver = registry.resolve(id, "full").resolver!;
  const correct = validateGrounding(buildGroundingPayload({filters:f.filters,schedules,matchRate:s=>quoteRateFor(s,f.filters,offers,schedules,now),dataMode:{schedules:"MOCK",prices:"MOCK"}}),now,resolver);
  const cheapest = correct.options.find(o=>o.scheduleId === "DECISION-COST")!;
  const altered = validateGrounding({...buildGroundingPayload({filters:f.filters,schedules,matchRate:()=>null,dataMode:{schedules:"MOCK",prices:"MOCK"}}),options:[{...cheapest,rate:{...cheapest.rate!,quantity:3}}]},now,resolver);
  assert.equal(altered.options.find(o=>o.scheduleId === cheapest.scheduleId)?.rate?.unitPrice,cheapest.rate!.unitPrice,"forged per-option cargo cannot hide the true cheapest rate");
  assert.notEqual(assessAnswer({reply:"BALANCE EXPRESS rẻ nhất.",optionFacts:altered.optionFacts,approvedCitedTexts:[],draftCitedTexts:[],userSources:[],now}).status,"VERIFIED");

  const budgetId = registry.recordSearch(schedules, offers, {
    ...resolver.context!,
    configFingerprint: "budget",
    filters: { ...f.filters, maxBudgetPerContainerUsd: 1000 },
  });
  const cleared = validateGrounding(
    {
      ...buildGroundingPayload({
        filters: f.filters,
        schedules,
        matchRate: (s) => quoteRateFor(s, f.filters, offers, schedules, now),
        dataMode: { schedules: "MOCK", prices: "MOCK" },
      }),
      selection: { maxBudgetPerContainerUsd: null },
    },
    now,
    registry.resolve(budgetId, "budget").resolver,
  );
  assert.equal(
    cleared.options.length,
    14,
    "clearing a display budget restores the complete recorded source set",
  );

  for (const priority of OPTIMIZATION_PRIORITIES) {
    const filters = { ...f.filters, priority };
    const p = buildGroundingPayload({
      dataMode: { schedules: "MOCK", prices: "MOCK" },
      filters,
      schedules,
      matchRate: (s) => quoteRateFor(s, filters, offers, schedules, now),
    });
    assert.equal(p.options.length, 8);
    const v = validateGrounding(p, now, resolver);
    const winner = computeRouteIntelligence(schedules, filters, offers, now).recommendedOption!;
    assert.equal(v.options.length, 14);
    assert.match(v.factsVi[0], new RegExp(winner.id));
    assert.ok(v.factsVi.filter((line) => line.includes("máy chủ xác minh]")).length <= 8);
    assert.ok(v.factsVi.some((line) => line.includes("toàn bộ 14")));
    assert.ok(v.factsVi.some((line) => line.includes(`id ${winner.id}`)));
    const assessment = assessAnswer({
      reply: "FILLER VESSEL 0 rẻ nhất.",
      optionFacts: v.optionFacts,
      approvedCitedTexts: [],
      draftCitedTexts: [],
      userSources: [],
      now,
    });
    assert.notEqual(assessment.status, "VERIFIED");
    const positive = assessAnswer({
      reply: "ECONOMY EXPRESS rẻ nhất.",
      optionFacts: v.optionFacts,
      approvedCitedTexts: [],
      draftCitedTexts: [],
      userSources: [],
      now,
    });
    assert.equal(positive.status, "VERIFIED");
    for (const [claim, verified] of [
      ["DIRECT EXPRESS ít chuyển tải nhất.", true],
      ["ECONOMY EXPRESS ít chuyển tải nhất.", false],
    ] as const) {
      assert.equal(
        assessAnswer({
          reply: claim,
          optionFacts: v.optionFacts,
          approvedCitedTexts: [],
          draftCitedTexts: [],
          userSources: [],
          now,
        }).status === "VERIFIED",
        verified,
      );
    }

    const forged = validateGrounding(
      {
        ...p,
        options: Array(8).fill({ ...p.options[0], eta: "", rate: undefined }),
      },
      now,
      resolver,
    );
    assert.deepEqual(
      forged.options,
      v.options,
      "duplicates/omissions/forged dates do not shrink authority",
    );
    const restricted = validateGrounding(
      { ...p, selection: { maxBudgetPerContainerUsd: 1500 } },
      now,
      resolver,
    );
    assert.deepEqual(restricted.options.map((o) => o.scheduleId).sort(), [
      "DECISION-BALANCE",
      "DECISION-COST",
    ]);
  }
});

test("grounding retains incomplete source facts without inventing duration, direct service or deadlines", async () => {
  const { commercialDecisionFixture } = await import("./fixtures/core.ts");
  const now = Date.parse("2026-11-12T00:00:00Z");
  const f = commercialDecisionFixture(now);
  const incomplete: ScheduleOption = {
    ...f.schedules[0],
    etd: "",
    eta: "",
    transitDays: undefined,
    routeSource: "SCHEDULES",
    transshipmentCount: undefined,
    legs: [],
  };
  const registry = new ProvenanceRegistry();
  const id = registry.recordSearch([incomplete], [], {
    configFingerprint: "partial",
    pol: f.filters.polCode,
    pod: f.filters.podCode,
    filters: f.filters,
  });
  const p = buildGroundingPayload({
    dataMode: { schedules: "MOCK", prices: "MOCK" },
    filters: f.filters,
    schedules: [incomplete],
    matchRate: () => null,
  });
  const v = validateGrounding(p, now, registry.resolve(id, "partial").resolver);
  assert.equal(v.options.length, 1);
  assert.equal(v.options[0].transshipments, undefined);
  assert.equal(v.options[0].transitDays, undefined);
  assert.ok(v.factsVi.some((line) => line.includes("Chưa có thời gian vận chuyển")));
  assert.ok(!v.factsVi.some((line) => /0 ngày|Đi thẳng|Kịp hạn ETA/.test(line)));
  for (const claim of [
    "ECONOMY EXPRESS đi thẳng.",
    "ECONOMY EXPRESS nhanh nhất.",
    "ECONOMY EXPRESS đến sớm nhất.",
    "ECONOMY EXPRESS transit 0 ngày.",
  ]) {
    assert.notEqual(
      assessAnswer({
        reply: claim,
        optionFacts: v.optionFacts,
        approvedCitedTexts: [],
        draftCitedTexts: [],
        userSources: [],
        now,
      }).status,
      "VERIFIED",
      claim,
    );
  }
});

test("Copilot schema and runtime accept exactly six canonical sort priorities; invalid selections/actions fail closed", async () => {
  const { OPTIMIZATION_PRIORITIES } = await import("../shared/types.ts");
  const saved = { ...process.env };
  const originalFetch = globalThis.fetch;
  let priority = "";
  let action = "SORT_SCHEDULES";
  let requests = 0;
  const registry = new ProvenanceRegistry();
  const id = registry.recordSearch(route(), getNormalizedDemoRateOffers(), {
    configFingerprint: "six",
    pol: "VNHPH",
    pod: "DEHAM",
    equipmentType: "40HC",
    containerQuantity: 2,
    pricing: DEMO_PRICING,
  });
  configureCopilotRuntime({
    resolve: (pid) => registry.resolve(pid, "six"),
    isDemoMode: () => false,
  });
  try {
    delete process.env.GEMINI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    process.env.OPENAI_API_KEY = "stub";
    process.env.AI_DEFAULT_PROVIDER = 'openai';
    process.env.OPENAI_BASE_URL = "http://127.0.0.1/v1";
    process.env.AI_MAX_REQUESTS_PER_HOUR = "1000";
    globalThis.fetch = (async (url, init) => {
      requests++;
      assert.ok(String(url).startsWith("http://127.0.0.1/"), "no carrier requests");
      const request = JSON.parse(String(init?.body));
      assert.deepEqual(
        JSON.parse(request.messages[0].content.split("schema: ")[1]).properties.sortPriority.enum,
        ["", ...OPTIMIZATION_PRIORITIES],
      );
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  replyText: "Đã ghi nhận.",
                  actionBadge: "",
                  budgetLimitUsd: 0,
                  uiActionType: action,
                  sortPriority: priority,
                  targetId: "",
                  interpretation: "",
                  uncertainty: [],
                  citationIds: [],
                }),
              },
            },
          ],
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    for (const canonical of OPTIMIZATION_PRIORITIES) {
      priority = canonical;
      const response = await callCopilot({
        query: "Sắp xếp danh sách",
        aiProvider: "openai",
        grounding: payload(route(), getNormalizedDemoRateOffers(), {
          provenanceId: id,
        }),
      });
      assert.equal(response.uiActionType, "SORT_SCHEDULES");
      assert.equal(response.sortPriority, canonical);
    }
    priority = "FORGED";
    assert.equal(
      (await callCopilot({ query: "Sắp xếp", aiProvider: "openai" })).uiActionType,
      "NONE",
    );
    action = "CREATE_BOOKING";
    assert.equal(
      (await callCopilot({ query: "Xem danh sách", aiProvider: "openai" })).uiActionType,
      "NONE",
    );
    const before = requests;
    const invalid = await callCopilot({
      query: "Xem",
      plannerSelection: { sourceMode: "LIVE" },
    });
    assert.equal(invalid.error, undefined);
    assert.equal(invalid.grounding.replyOrigin, "model");
    assert.equal(requests, before + 1);
  } finally {
    globalThis.fetch = originalFetch;
    process.env = saved;
  }
});
