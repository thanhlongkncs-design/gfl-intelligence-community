/**
 * Final acceptance regressions (regression case):
 *  F1 deterministic / mock Copilot replies are never VERIFIED without evidence,
 *     especially after a provenance rejection
 *  F2 recalculated prices are verified only for the searched equipment / quantity
 *  F3 unsupported money amounts below 10 are detected and redacted (reply + interpretation)
 * No real carrier or AI calls: AI keys unset or fetch stubbed.
 */
import test, { afterEach, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { assessAnswer, buildGroundingPayload, validateGrounding, pricingConditionsForFilters } from '../shared/aiGrounding.ts';
import { buildInitialPlannerSearchFilters } from './fixtures/core.ts';
import { matchApplicableRateForSchedule } from './fixtures/oceanDomain.ts';
import { getNormalizedDemoRateOffers, getNormalizedDemoSchedules } from './fixtures/carriers.ts';
import { ProvenanceRegistry, type ProvenanceContext } from '../backend/provenance.ts';
import { configureCopilotRuntime, deterministicStatus, handleCopilotChat } from '../backend/copilot.ts';
import type { ContainerEquipmentType, ScheduleOption } from '../shared/types.ts';

// These legacy commercial fixtures expire on fixed November 2026 dates.
// Freeze only Date so positive price controls stay deterministic as CI advances.
const FIXTURE_NOW = Date.parse('2026-11-10T00:00:00Z');
beforeEach(() => mock.timers.enable({ apis: ['Date'], now: FIXTURE_NOW }));
afterEach(() => mock.timers.reset());
const DEMO_PRICING = pricingConditionsForFilters(buildInitialPlannerSearchFilters('MOCK', new Date(FIXTURE_NOW)));

const route = (): ScheduleOption[] =>
  getNormalizedDemoSchedules().filter((s) => s.pol.unlocode === 'VNHPH' && s.pod.unlocode === 'DEHAM');
const searched: ProvenanceContext = {
  configFingerprint: 'cfg',
  pol: 'VNHPH',
  pod: 'DEHAM',
  equipmentType: '40HC',
  containerQuantity: 2,
  pricing: DEMO_PRICING,
};

function payload(provenanceId: string | undefined, equipmentType: ContainerEquipmentType = '40HC', quantity = 2) {
  const offers = getNormalizedDemoRateOffers();
  return buildGroundingPayload({
    filters: { ...buildInitialPlannerSearchFilters('MOCK'), equipmentType, containerQuantity: quantity },
    schedules: route(),
    matchRate: (s) => matchApplicableRateForSchedule(s, { equipmentType, containerQuantity: quantity }, offers),
    dataMode: { schedules: 'MOCK', prices: 'MOCK' },
    provenanceId,
  });
}

async function copilot(body: Record<string, unknown>) {
  let json: any;
  const res = { status() { return this; }, json(d: unknown) { json = d; return this; } };
  const saved = { ...process.env };
  for (const k of ['GEMINI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY']) delete process.env[k];
  try {
    await handleCopilotChat({ body } as any, res as any);
  } finally {
    process.env = saved;
  }
  return json;
}

// --- F1 -----------------------------------------------------------------------

test('F1. deterministicStatus fails closed', () => {
  assert.equal(deterministicStatus({ verifiedFactCount: 0, rejectedCount: 0, unverifiedOptionCount: 0 }), 'UNVERIFIED');
  assert.equal(deterministicStatus({ verifiedFactCount: 0, topHit: { status: 'APPROVED', score: 5 }, rejectedCount: 0, unverifiedOptionCount: 0 }), 'PARTIAL', 'weak doc hit');
  assert.equal(deterministicStatus({ verifiedFactCount: 0, topHit: { status: 'DRAFT', score: 20 }, rejectedCount: 0, unverifiedOptionCount: 0 }), 'PARTIAL', 'draft');
  assert.equal(deterministicStatus({ verifiedFactCount: 0, topHit: { status: 'APPROVED', score: 20 }, rejectedCount: 1, unverifiedOptionCount: 0 }), 'PARTIAL', 'rejection present');
  assert.equal(deterministicStatus({ verifiedFactCount: 3, rejectedCount: 0, unverifiedOptionCount: 1 }), 'PARTIAL', 'unverified options on screen');
  assert.equal(deterministicStatus({ verifiedFactCount: 3, rejectedCount: 0, unverifiedOptionCount: 0 }), 'VERIFIED');
  assert.equal(deterministicStatus({ verifiedFactCount: 0, topHit: { status: 'APPROVED', score: 20 }, rejectedCount: 0, unverifiedOptionCount: 0 }), 'VERIFIED');
});

test('F1. Mock Copilot after a provenance rejection is never VERIFIED (config rotation, unknown search, no grounding)', async () => {
  const registry = new ProvenanceRegistry();
  const id = registry.recordSearch(route(), getNormalizedDemoRateOffers(), searched);

  // Configuration rotated after the search
  configureCopilotRuntime({ resolve: (pid) => registry.resolve(pid, 'rotated'), isDemoMode: () => false });
  const rotated = await copilot({ query: 'Phương án nào rẻ nhất?', grounding: payload(id) });
  assert.notEqual(rotated.grounding.verificationStatus, 'VERIFIED');
  assert.equal(rotated.grounding.verifiedFacts.length, 0);
  assert.ok(rotated.grounding.uncertainty.some((u: string) => /Cấu hình API/.test(u)));

  // Unknown / forged provenance id
  configureCopilotRuntime({ resolve: (pid) => registry.resolve(pid, 'cfg'), isDemoMode: () => false });
  const forged = await copilot({ query: 'Phương án nào rẻ nhất?', grounding: payload('forged-id') });
  assert.notEqual(forged.grounding.verificationStatus, 'VERIFIED');

  // No grounding and no matching document: nothing to verify
  const empty = await copilot({ query: 'Thời tiết hôm nay ở Paris thế nào?' });
  assert.equal(empty.grounding.verificationStatus, 'UNVERIFIED');

  // Positive control: the same search under the same config is VERIFIED
  const ok = await copilot({ query: 'Phương án nào rẻ nhất?', grounding: payload(id) });
  assert.equal(ok.grounding.verificationStatus, 'VERIFIED');
  assert.ok(ok.grounding.verifiedFacts.length > 0);
});

// --- F2 -----------------------------------------------------------------------

test('F2. Prices are verified only for the searched equipment type and container quantity', () => {
  const registry = new ProvenanceRegistry();
  const id = registry.recordSearch(route(), getNormalizedDemoRateOffers(), searched);
  const resolver = registry.resolve(id, 'cfg').resolver!;

  const same = validateGrounding(payload(id), Date.now(), resolver);
  assert.ok(same.optionFacts.some((o) => o.option.rate), 'searched cargo: prices verified');

  for (const [equipment, qty] of [['20GP', 2], ['40HC', 5]] as const) {
    const other = validateGrounding(payload(id, equipment, qty), Date.now(), resolver);
    assert.equal(other.optionFacts.filter((o) => o.option.rate).length, 0, `${qty}×${equipment}: no certified price`);
    assert.ok(other.rejectedVi.some((r) => /chỉ được xác minh cho 2 × 40HC/.test(r)));
    assert.ok(other.factsVi.every((f) => !/\d+ USD\/(20GP|40HC)/.test(f) || f.startsWith('Khuyến nghị')));
  }

  // Search recorded without cargo conditions: no price is certified at all
  const idNoCargo = registry.recordSearch(route(), getNormalizedDemoRateOffers(), { configFingerprint: 'cfg', pol: 'VNHPH', pod: 'DEHAM' });
  const noCargo = validateGrounding(payload(idNoCargo), Date.now(), registry.resolve(idNoCargo, 'cfg').resolver);
  assert.equal(noCargo.optionFacts.filter((o) => o.option.rate).length, 0);
  assert.ok(noCargo.rejectedVi.some((r) => /không ghi nhận loại cont/.test(r)));
});

test('F2. Copilot end-to-end: changing cargo after the search removes verified prices', async () => {
  const registry = new ProvenanceRegistry();
  const id = registry.recordSearch(route(), getNormalizedDemoRateOffers(), searched);
  configureCopilotRuntime({ resolve: (pid) => registry.resolve(pid, 'cfg'), isDemoMode: () => false });
  const json = await copilot({ query: 'Giá cho 5 cont 40HC?', grounding: payload(id, '40HC', 5) });
  assert.ok(json.grounding.verifiedFacts.every((f: string) => !/USD\/40HC/.test(f)), 'no certified price for 5 × 40HC');
  assert.notEqual(json.grounding.verificationStatus, 'VERIFIED');
  assert.doesNotMatch(json.replyText, /\d[\d,.]* USD\/40HC/);
});

// --- F3 -----------------------------------------------------------------------

test('F3. Small unsupported money amounts are detected and hidden in reply and interpretation', () => {
  const registry = new ProvenanceRegistry();
  const id = registry.recordSearch(route(), getNormalizedDemoRateOffers(), searched);
  const { optionFacts } = validateGrounding(payload(id), Date.now(), registry.resolve(id, 'cfg').resolver);
  const base = { optionFacts, approvedCitedTexts: [] as string[], draftCitedTexts: [] as string[], userSources: [] as string[] };

  const reply = assessAnswer({ ...base, reply: 'Phí chứng từ chỉ $5 và phụ phí 8 USD mỗi cont.' });
  assert.equal(reply.status, 'UNVERIFIED');
  assert.doesNotMatch(reply.reply, /\$5|8 USD/);
  assert.equal((reply.reply.match(/\[số tiền chưa xác minh\]/g) || []).length, 2);
  assert.ok(reply.unsupportedNumbers.includes(5) && reply.unsupportedNumbers.includes(8));

  const interp = assessAnswer({ ...base, reply: 'Xem chi tiết giá bên dưới.', interpretation: 'Có thể thêm 9$ phí xử lý.' });
  assert.equal(interp.status, 'UNVERIFIED');
  assert.match(interp.interpretation, /\[số tiền chưa xác minh\]/);
  assert.doesNotMatch(interp.interpretation, /9\$/);

  // A small amount must match a MONEY amount in the source, not any number ("2 cont")
  const coincidence = assessAnswer({ ...base, reply: 'EXAMPLE VOYAGER AK chỉ thêm $2.' });
  assert.equal(coincidence.status, 'UNVERIFIED');

  // A small amount the user supplied is kept (as user data, not verified)
  const user = assessAnswer({ ...base, userSources: ['email: phí seal 7 USD'], reply: 'Khách báo phí seal 7 USD.' });
  assert.equal(user.status, 'PARTIAL');
  assert.match(user.reply, /7 USD/);
});

// --- G1: recommendation uses only the recorded search's cargo ---------------------

const PRICE_REASON = /Cân bằng tốt nhất giữa giá|Giá so sánh thấp nhất/;
const recLine = (facts: string[]) => facts.find((f) => f.startsWith('Khuyến nghị')) || '';

test('G1. Recommendation ignores client cargo, client prices and client recommendation', () => {
  const registry = new ProvenanceRegistry();
  const id = registry.recordSearch(route(), getNormalizedDemoRateOffers(), searched);
  const resolver = registry.resolve(id, 'cfg').resolver!;

  // Positive control: the searched cargo ranks by the recorded prices.
  const baseline = recLine(validateGrounding(payload(id), Date.now(), resolver).factsVi);
  assert.match(baseline, /theo 2 × 40HC đã tra cứu/);
  assert.match(baseline, PRICE_REASON);

  // Tampered browser prices + a forged client recommendation change nothing.
  const tampered = payload(id);
  tampered.options = tampered.options.map((o) =>
    o.rate ? { ...o, rate: { ...o.rate, unitPrice: o.scheduleId.endsWith('OPT-C') ? 1 : 99_999, totalPrice: 1 } } : o
  );
  tampered.recommendation = { scheduleId: 'HL-VNHPH-DEHAM-OPT-C', reasonsVi: ['Giá rẻ nhất (trình duyệt)'] };
  const fromTampered = validateGrounding(tampered, Date.now(), resolver);
  assert.equal(recLine(fromTampered.factsVi), baseline);
  assert.ok(fromTampered.factsVi.every((f) => !/trình duyệt\)|99999|99,999/.test(f)));

  // Cargo changed on screen after the search: no price-based ranking or reason.
  for (const [equipment, qty] of [['20GP', 2], ['40HC', 5]] as const) {
    const line = recLine(validateGrounding(payload(id, equipment, qty), Date.now(), resolver).factsVi);
    assert.match(line, /không xếp hạng theo giá — điều kiện hàng hiện tại khác lần tra cứu \(2 × 40HC\)/);
    assert.doesNotMatch(line, PRICE_REASON, `${qty}×${equipment}`);
  }

  // Search recorded without cargo: price is left out of the recommendation.
  const idNoCargo = registry.recordSearch(route(), getNormalizedDemoRateOffers(), { configFingerprint: 'cfg', pol: 'VNHPH', pod: 'DEHAM' });
  const noCargo = recLine(validateGrounding(payload(idNoCargo), Date.now(), registry.resolve(idNoCargo, 'cfg').resolver).factsVi);
  assert.match(noCargo, /không xếp hạng theo giá — lần tìm kiếm không ghi nhận/);
  assert.doesNotMatch(noCargo, PRICE_REASON);
});

test('G1. Mock Copilot end-to-end: changed cargo yields no price-based recommendation', async () => {
  const registry = new ProvenanceRegistry();
  const id = registry.recordSearch(route(), getNormalizedDemoRateOffers(), searched);
  configureCopilotRuntime({ resolve: (pid) => registry.resolve(pid, 'cfg'), isDemoMode: () => false });
  const changed = await copilot({ query: 'Nên chọn phương án nào?', grounding: payload(id, '20GP', 2) });
  assert.doesNotMatch(changed.replyText, PRICE_REASON);
  assert.notEqual(changed.grounding.verificationStatus, 'VERIFIED');
  const same = await copilot({ query: 'Nên chọn phương án nào?', grounding: payload(id) });
  assert.match(same.replyText, PRICE_REASON, 'positive control: searched cargo keeps price reasons');
});

// --- G2: matching vessel + price never certifies unsupported commercial wording ----

function verifiedBase() {
  const registry = new ProvenanceRegistry();
  const id = registry.recordSearch(route(), getNormalizedDemoRateOffers(), searched);
  const { optionFacts } = validateGrounding(payload(id), Date.now(), registry.resolve(id, 'cfg').resolver);
  return { optionFacts, approvedCitedTexts: [] as string[], draftCitedTexts: [] as string[], userSources: [] as string[] };
}

test('G2. Correct vessel + price does not verify fees, discounts, surcharges, guarantees, validity or GRI', () => {
  const base = verifiedBase();
  const madrid = base.optionFacts.find((o) => o.option.vessel === 'EXAMPLE VOYAGER AK')!.option;
  const price = `${madrid.rate!.unitPrice} USD/40HC`;
  assert.equal(madrid.rate!.griRisk, false);

  const negatives: Array<[string, RegExp]> = [
    [`EXAMPLE VOYAGER AK giá ${price} đã bao gồm THC.`, /bao gồm/],
    [`EXAMPLE VOYAGER AK giá ${price}, trọn gói không phát sinh.`, /bao gồm/],
    [`EXAMPLE VOYAGER AK ${price}, được giảm giá nếu đặt sớm.`, /giảm giá/],
    [`EXAMPLE VOYAGER AK ${price} chưa gồm phụ phí BAF.`, /phụ phí/],
    [`EXAMPLE VOYAGER AK ${price}, miễn phí lưu bãi.`, /miễn phí/],
    [`EXAMPLE VOYAGER AK cam kết giữ giá ${price}.`, /cam kết/],
    [`EXAMPLE VOYAGER AK ${price}, giá còn hiệu lực lâu dài.`, /hiệu lực/],
    [`EXAMPLE VOYAGER AK ${price}, có thể tăng GRI.`, /GRI/],
  ];
  for (const [reply, term] of negatives) {
    const a = assessAnswer({ ...base, reply });
    assert.equal(a.status, 'PARTIAL', reply);
    assert.ok(a.notesVi.some((n) => term.test(n)), `note names the unsupported term: ${reply}`);
    assert.match(a.reply, new RegExp(String(madrid.rate!.unitPrice)), 'the correct price itself is kept');
  }
  // Validity with a date other than the offer's expiry is an unsupported figure.
  assert.equal(assessAnswer({ ...base, reply: `EXAMPLE VOYAGER AK ${price}, hiệu lực đến 2026-11-30.` }).status, 'UNVERIFIED');
  // A denied GRI on an option that carries GRI risk is not verified either.
  const gri = assessAnswer({ ...base, reply: 'EXAMPLE VOYAGER AJ của Hapag-Lloyd giá 3490 USD/40HC, không có GRI.' });
  assert.equal(gri.status, 'PARTIAL');
});

test('G2. Legitimate positives stay VERIFIED; plain conversation carries no warnings', () => {
  const base = verifiedBase();
  const plain = assessAnswer({ ...base, reply: 'EXAMPLE VOYAGER AK giá 3840 USD/40HC, transit 33 ngày.' });
  assert.equal(plain.status, 'VERIFIED');
  assert.deepEqual(plain.notesVi, []);

  const validity = assessAnswer({ ...base, reply: 'EXAMPLE VOYAGER AK 3840 USD/40HC, hiệu lực đến 2026-11-15.' });
  assert.equal(validity.status, 'VERIFIED', 'validity matching the offer expiry');

  // GRI stated for the option that carries GRI risk (disambiguated by carrier).
  const gri = assessAnswer({ ...base, reply: 'EXAMPLE VOYAGER AJ của Hapag-Lloyd giá 3490 USD/40HC, có thể tăng GRI.' });
  assert.equal(gri.status, 'VERIFIED');

  for (const reply of ['Chào bạn, mình có thể giúp gì thêm?', 'Bạn muốn so sánh theo thời gian hay theo chi phí?', 'Mình sẽ giúp bạn so sánh giá các phương án.', 'Bạn có cần báo giá đã bao gồm THC không?']) {
    const a = assessAnswer({ ...base, reply });
    assert.equal(a.status, 'PARTIAL', 'conversation is not "verified"');
    assert.deepEqual(a.notesVi, [], `no warnings: ${reply}`);
    assert.equal(a.ungroundedClaims, 0);
  }
  // Figure-less commercial assertions are still flagged.
  const claim = assessAnswer({ ...base, reply: 'Hãng sẽ giảm giá cho khách tuần sau.' });
  assert.equal(claim.status, 'PARTIAL');
  assert.ok(claim.notesVi.length > 0);
});

test('G2. Copilot with a (stubbed) AI provider: conversation gets no missing-document warning', async () => {
  const saved = { ...process.env };
  const realFetch = globalThis.fetch;
  let aiJson: Record<string, unknown> = {};
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(aiJson) } }] }), { status: 200 })) as typeof fetch;
  try {
    for (const k of ['GEMINI_API_KEY', 'ANTHROPIC_API_KEY', 'AI_SELECTION_MODE']) delete process.env[k];
    process.env.OPENAI_API_KEY = 'test-key';
    process.env.AI_DEFAULT_PROVIDER = 'openai';
    process.env.OPENAI_BASE_URL = 'http://127.0.0.1/v1';
    configureCopilotRuntime({ resolve: () => ({ reasonVi: 'none' }), isDemoMode: () => false });
    const ask = async (replyText: string) => {
      aiJson = { replyText, uiActionType: 'NONE' };
      let json: any;
      const res = { status() { return this; }, json(d: unknown) { json = d; return this; } };
      await handleCopilotChat({ body: { query: 'Xin chào', aiProvider: 'openai' } } as any, res as any);
      return json;
    };
    const hello = await ask('Chào bạn! Bạn muốn so sánh theo thời gian hay theo chi phí?');
    assert.equal(hello.replyText, 'Chào bạn! Bạn muốn so sánh theo thời gian hay theo chi phí?');
    assert.deepEqual(hello.grounding.uncertainty, []);

    const claim = await ask('Hapag-Lloyd giá 1,200 USD/40HC đã bao gồm THC.');
    assert.equal(claim.grounding.verificationStatus, 'UNVERIFIED');
    assert.equal(claim.replyText, 'Hapag-Lloyd giá 1,200 USD/40HC đã bao gồm THC.');
    assert.equal(claim.grounding.modelVerificationStatus, 'NOT_ASSESSED');
  } finally {
    globalThis.fetch = realFetch;
    process.env = saved;
  }
});
