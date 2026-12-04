import test from "node:test";
import assert from "node:assert/strict";
import {
  INITIAL_PRICE_STATE,
  approachingDeadlines,
  diffDeadlines,
  checkConstraints,
  evaluateItinerary,
  evaluateOfferFreshness,
  evaluatePrice,
  findBetterAlternative,
  priceStateFromBaseline,
  snapshotDeadlines,
  snapshotOffer,
  trackAlternative,
  type PriceSnapshot,
  type PriceState,
} from "../shared/watchEvaluators.ts";
import {
  DEFAULT_WATCH_SETTINGS,
  mergeWatchSettings,
  monitorIntervalMinutes,
  normalizePriceRequest,
  resolveWatchSettings,
  validateWatchSettings,
  formatWatchDuration,
  CUTOFF_CATEGORIES,
} from "../shared/watchSettings.ts";
import { cutoffCategory } from '../shared/carrierCore.ts';

const snap = (subtotal: number, over: Partial<PriceSnapshot> = {}): PriceSnapshot => ({
  currency: "USD",
  sea: subtotal - 100,
  subtotal,
  charges: { "SEA|PER_CONTAINER|USD": subtotal - 100, "THD|PER_CONTAINER|USD": 100 },
  sourceMode: "LIVE",
  observedAt: "2026-11-14T00:00:00Z",
  ...over,
});
const opts = { thresholdPct: 2, observedAt: "2026-11-14T06:00:00Z" };
const available = (s: PriceSnapshot): PriceState => ({ status: "AVAILABLE", reference: s, misses: 0 });
const types = (r: { events: { type: string }[] }) => r.events.map((e) => e.type);

test("price: no-price watches are possible; appearing and re-appearing prices are reported once", () => {
  const noPrice = priceStateFromBaseline({ state: "NO_PRICE", reason: "CAPACITY" });
  assert.equal(noPrice.status, "NO_PRICE");
  // Still no price (complete answer): no event, state stays.
  const still = evaluatePrice(noPrice, { complete: true, snapshot: null, reason: "CAPACITY" }, opts);
  assert.deepEqual(still.events, []);
  assert.equal(still.state.status, "NO_PRICE");
  const appears = evaluatePrice(noPrice, { complete: true, snapshot: snap(1500) }, opts);
  assert.deepEqual(types(appears), ["PRICE_AVAILABLE"]);
  assert.equal(appears.state.status, "AVAILABLE");
  // First sight without a baseline is not news, but fixes the reference.
  const first = evaluatePrice(INITIAL_PRICE_STATE, { complete: true, snapshot: snap(1500) }, opts);
  assert.deepEqual(first.events, []);
  assert.equal(first.state.reference?.subtotal, 1500);
  const firstNone = evaluatePrice(INITIAL_PRICE_STATE, { complete: true, snapshot: null }, opts);
  assert.equal(firstNone.state.status, "NO_PRICE");
});

test("price: increases/decreases are measured against the last REPORTED price with a threshold, like for like", () => {
  let state = available(snap(1000));
  // +1% < 2%: nothing, and the reference does not drift.
  let r = evaluatePrice(state, { complete: true, snapshot: snap(1010) }, opts);
  assert.deepEqual(r.events, []);
  assert.equal(r.state.reference?.subtotal, 1000);
  // Another small step is still measured from 1000: 1010 → 1025 (+2.5% vs 1000) now reports.
  r = evaluatePrice(r.state, { complete: true, snapshot: snap(1025) }, opts);
  assert.deepEqual(types(r), ["PRICE_INCREASED"]);
  assert.match(r.events[0].bodyVi, /1\.000 USD → 1\.025 USD/);
  assert.equal(r.state.reference?.subtotal, 1025);
  r = evaluatePrice(r.state, { complete: true, snapshot: snap(900) }, opts);
  assert.deepEqual(types(r), ["PRICE_DECREASED"]);
  assert.equal(r.events[0].severity, "info");
  // Same price again: no event.
  assert.deepEqual(evaluatePrice(r.state, { complete: true, snapshot: snap(900) }, opts).events, []);
  // A stricter per-user threshold is the caller's: 0.5% reports a 1% move.
  state = available(snap(1000));
  assert.deepEqual(types(evaluatePrice(state, { complete: true, snapshot: snap(1010) }, { ...opts, thresholdPct: 0.5 })), ["PRICE_INCREASED"]);
});

test("price: different currency or charge structure is never reported as an increase/decrease", () => {
  const ref = available(snap(1000));
  const eur = evaluatePrice(ref, { complete: true, snapshot: snap(800, { currency: "EUR", charges: { "SEA|PER_CONTAINER|EUR": 700, "THD|PER_CONTAINER|EUR": 100 } }) }, opts);
  assert.deepEqual(types(eur), ["PRICE_STRUCTURE_CHANGED"]);
  assert.match(eur.events[0].bodyVi, /USD → EUR/);
  const extraFee = evaluatePrice(ref, { complete: true, snapshot: snap(1300, { charges: { "SEA|PER_CONTAINER|USD": 900, "THD|PER_CONTAINER|USD": 100, "DGP|PER_CONTAINER|USD": 300 } }) }, opts);
  assert.deepEqual(types(extraFee), ["PRICE_STRUCTURE_CHANGED"]);
  // The new structure becomes the reference, so it is not re-reported next time.
  assert.deepEqual(evaluatePrice(extraFee.state, { complete: true, snapshot: snap(1300, { charges: { "SEA|PER_CONTAINER|USD": 900, "THD|PER_CONTAINER|USD": 100, "DGP|PER_CONTAINER|USD": 300 } }) }, opts).events, []);
  // MOCK and LIVE are never compared.
  const modes = evaluatePrice(ref, { complete: true, snapshot: snap(500, { sourceMode: "MOCK" }) }, opts);
  assert.deepEqual(types(modes), ["PRICE_STRUCTURE_CHANGED"]);
});

test("price: unavailable needs repeated COMPLETE answers; failures and incomplete answers conclude nothing", () => {
  let state = available(snap(1000));
  // A failed/incomplete fetch changes nothing, however many times.
  for (let i = 0; i < 5; i++) {
    const r = evaluatePrice(state, { complete: false, snapshot: null }, opts);
    assert.deepEqual(r.events, []);
    assert.equal(r.state, state);
  }
  let r = evaluatePrice(state, { complete: true, snapshot: null, reason: "NOT_OFFERED" }, opts);
  assert.deepEqual(r.events, [], "one miss is not enough");
  assert.equal(r.state.misses, 1);
  assert.equal(r.state.status, "AVAILABLE");
  // An incomplete answer in between does not count as a second miss.
  r = evaluatePrice(r.state, { complete: false, snapshot: null }, opts);
  assert.equal(r.state.misses, 1);
  // A price seen again resets the count.
  const back = evaluatePrice(r.state, { complete: true, snapshot: snap(1000) }, opts);
  assert.equal(back.state.misses, 0);
  r = evaluatePrice(r.state, { complete: true, snapshot: null, reason: "NOT_OFFERED" }, opts);
  assert.deepEqual(types(r), ["PRICE_UNAVAILABLE"]);
  assert.equal(r.state.status, "UNAVAILABLE");
  // Already unavailable: no repeat; and it can come back.
  assert.deepEqual(evaluatePrice(r.state, { complete: true, snapshot: null }, opts).events, []);
  const again = evaluatePrice(r.state, { complete: true, snapshot: snap(1200) }, opts);
  assert.deepEqual(types(again), ["PRICE_AVAILABLE"]);
  assert.equal(again.events[0].titleVi, "Giá có lại");
});

test("offer expiry (hours) is a stale notice once per offer, only for LIVE offers; never a T-3d/T-1d reminder", () => {
  const validTo = "2026-11-14T10:00:00Z";
  const state = available(snap(1000, { offerValidTo: validTo }));
  assert.deepEqual(evaluateOfferFreshness(state, Date.parse("2026-11-14T09:59:00Z")).events, []);
  const stale = evaluateOfferFreshness(state, Date.parse("2026-11-14T10:01:00Z"));
  assert.deepEqual(types(stale), ["PRICE_OFFER_EXPIRED"]);
  // The expiry belongs to the actual offer: a refreshed offer with the SAME window is a different offer.
  const sameWindow = available(snap(1000, { offerValidTo: validTo, offerId: "offer-2" }));
  assert.deepEqual(types(evaluateOfferFreshness({ ...sameWindow, expiredNoticeFor: `offer-1|${validTo}` }, Date.parse("2026-11-14T10:01:00Z"))), ["PRICE_OFFER_EXPIRED"]);
  assert.match(stale.events[0].dedupeKey, /offer-1|\?\|/);
  assert.deepEqual(evaluateOfferFreshness(stale.state, Date.parse("2026-11-14T20:00:00Z")).events, [], "once per offer");
  // The offer that expires is the one the carrier priced LAST (a refresh inside the threshold moves the window, not the reference).
  const refreshed = { ...state, offer: { offerId: "offer-9", offerValidTo: "2026-11-14T20:00:00Z" } };
  assert.deepEqual(evaluateOfferFreshness(refreshed, Date.parse("2026-11-14T10:01:00Z")).events, []);
  assert.deepEqual(types(evaluateOfferFreshness(refreshed, Date.parse("2026-11-14T20:01:00Z"))), ["PRICE_OFFER_EXPIRED"]);
  // No offer left to expire (the routing is no longer priced): that is a price matter, never an expiry notice.
  assert.deepEqual(evaluateOfferFreshness({ ...state, offer: null }, Date.parse("2026-11-15T00:00:00Z")).events, []);
  const gone = evaluatePrice(state, { complete: true, snapshot: null }, { thresholdPct: 5, observedAt: "t" });
  assert.equal(gone.state.offer, null);
  // Three days before the (6 h) window nothing happens at all.
  assert.deepEqual(evaluateOfferFreshness(state, Date.parse("2026-11-11T10:00:00Z")).events, []);
  // MOCK offers carry historical windows: never reported.
  assert.deepEqual(evaluateOfferFreshness(available(snap(1000, { sourceMode: "MOCK", offerValidTo: validTo })), Date.parse("2026-12-01T00:00:00Z")).events, []);
});

test("better alternative: comparable and cheaper; the user's Planner conditions decide, otherwise it is only a suggestion", () => {
  const watched = snap(1000);
  const alt = (label: string, subtotal: number, over: Partial<PriceSnapshot> = {}, extra: Record<string, unknown> = {}) => ({
    label,
    etd: "2026-12-03",
    eta: "2027-01-02",
    transshipments: 1,
    snapshot: snap(subtotal, over),
    ...extra,
  });
  const at = "2026-11-14T06:00:00Z";
  const o = { thresholdPct: 2, observedAt: at };
  assert.equal(findBetterAlternative(watched, [alt("B", 990)], o), null, "1% is below the threshold");
  // No conditions known: a SUGGESTION, never "phù hợp điều kiện" and no arbitrary date window.
  const loose = findBetterAlternative(watched, [alt("B", 900), alt("C", 850), alt("far", 500, {}, { etd: "2027-06-01", eta: "2027-08-01" }), alt("D", 700, { currency: "EUR", charges: { "SEA|PER_CONTAINER|EUR": 600, "THD|PER_CONTAINER|EUR": 100 } })], o);
  assert.equal(loose?.type, "PRICE_BETTER_ALTERNATIVE");
  assert.match(loose!.bodyVi, /^far:/, "without conditions the cheapest comparable is merely suggested");
  assert.equal(loose!.data.verified, false);
  assert.match(loose!.titleVi, /^Gợi ý/);
  assert.match(loose!.bodyVi, /chưa phải phương án tương đương/);
  // Conditions known: violating options are never offered; passing ones are "verified against the conditions".
  const c = { etdFrom: "2026-12-01", etdTo: "2026-12-10", latestEta: "2027-01-05", maxTransshipments: 1 };
  const e = findBetterAlternative(watched, [alt("far", 500, {}, { etd: "2027-06-01", eta: "2027-08-01" }), alt("late", 600, {}, { eta: "2027-02-01" }), alt("hops", 650, {}, { transshipments: 3 }), alt("ok", 900)], { ...o, constraints: c });
  assert.match(e!.bodyVi, /^ok:/);
  assert.equal(e!.data.verified, true);
  assert.match(e!.titleVi, /phù hợp điều kiện đã chọn/);
  // Missing data cannot verify: still only a suggestion, and a violation is excluded even if cheaper.
  const unknown = findBetterAlternative(watched, [alt("noeta", 800, {}, { eta: undefined })], { ...o, constraints: c });
  assert.equal(unknown!.data.verified, false);
  assert.equal(checkConstraints(alt("x", 1), c), "OK");
  assert.equal(checkConstraints(alt("x", 1, {}, { transshipments: undefined }), c), "UNKNOWN");
  assert.equal(checkConstraints(alt("x", 1), null), "NONE");
  // The same suggestion is made once; clearing re-arms it.
  const state = available(watched);
  const first = trackAlternative(state, e);
  assert.ok(first.event);
  assert.equal(trackAlternative(first.state, e).event, null);
  const cleared = trackAlternative(first.state, null);
  assert.ok(trackAlternative(cleared.state, e).event, "news again after it had disappeared");
});

test("a genuinely new recurrence is delivered; the same occurrence has one identity", () => {
  const ref = available(snap(1000));
  const a = evaluatePrice(ref, { complete: true, snapshot: snap(1100) }, { thresholdPct: 2, observedAt: "2026-11-14T00:00:00Z" });
  const back = evaluatePrice(a.state, { complete: true, snapshot: snap(1000) }, { thresholdPct: 2, observedAt: "2026-11-14T06:00:00Z" });
  const again = evaluatePrice(back.state, { complete: true, snapshot: snap(1100) }, { thresholdPct: 2, observedAt: "2026-11-14T12:00:00Z" });
  assert.equal(a.events[0].type, "PRICE_INCREASED");
  assert.equal(again.events[0].type, "PRICE_INCREASED");
  assert.notEqual(a.events[0].dedupeKey, again.events[0].dedupeKey, "1000→1100 twice are two occurrences");
  // Cut-off moved, moved back, moved again: three occurrences.
  const mk = (vgm: string) => snapshotDeadlines({ cutOffs: [{ code: "VGM", name: "VGM", timestamp: vgm, timezone: "UTC+7", status: "PROVIDED_IN_SNAPSHOT", standardDefinition: "" }], pol: { name: "H" }, pod: { name: "D" }, etd: "2026-12-05 10:00", eta: "2027-01-05 10:00" } as any);
  const k1 = diffDeadlines(mk("2026-12-03 12:00"), mk("2026-12-03 18:00"), "2026-11-14T00:00:00Z")[0].dedupeKey;
  const k2 = diffDeadlines(mk("2026-12-03 12:00"), mk("2026-12-03 18:00"), "2026-11-15T00:00:00Z")[0].dedupeKey;
  assert.notEqual(k1, k2);
  // When the carrier evidence already decided what changed, names do not (an IMO-same rename is no change).
  assert.equal(evaluateItinerary({ vesselName: "A", voyage: "1" }, { vesselName: "A2", voyageNumber: "1" }, null, "t0", { vesselChanged: false, voyageChanged: false }).event, null);
  assert.ok(evaluateItinerary({ vesselName: "A", voyage: "1" }, { vesselName: "B", voyageNumber: "1" }, null, "t0", { vesselChanged: true, voyageChanged: false }).event);
  // Vessel change is reported once, re-armed after it returns to the baseline.
  const base = { vesselName: "A", voyage: "1" };
  const r1 = evaluateItinerary(base, { vesselName: "B", voyageNumber: "1" }, null, "t1");
  assert.equal(r1.event?.type, "VESSEL_VOYAGE_CHANGED");
  assert.equal(evaluateItinerary(base, { vesselName: "B", voyageNumber: "1" }, r1.reported, "t2").event, null, "unchanged: not repeated");
  const back2 = evaluateItinerary(base, { vesselName: "A", voyageNumber: "1" }, r1.reported, "t3");
  assert.equal(back2.reported, null);
  assert.ok(evaluateItinerary(base, { vesselName: "B", voyageNumber: "1" }, back2.reported, "t4").event, "a later change is news again");
});

test("deadlines: changes use the stated offset; reminders pick the nearest offset; unknown offsets are skipped", () => {
  const schedule: any = {
    cutOffs: [
      { code: "VGM", name: "VGM", timestamp: "2026-11-20 12:00", timezone: "UTC+7", status: "PROVIDED_IN_SNAPSHOT", standardDefinition: "" },
      { code: "DOC", name: "SI", timestamp: "2026-11-20 18:00", status: "PROVIDED_IN_SNAPSHOT", standardDefinition: "" },
    ],
    pol: { name: "Hai Phong" },
    pod: { name: "Hamburg" },
    etd: "2026-11-22 10:00",
    eta: "2026-12-22 10:00",
  };
  const before = snapshotDeadlines(schedule);
  const vgm = before.find((d) => d.key === "VGM")!;
  assert.equal(vgm.instant, Date.parse("2026-11-20T05:00:00Z"), "12:00 at UTC+7 is 05:00Z");
  assert.equal(before.find((d) => d.key === "DOC")?.instant, null, "no stated offset: never guessed");
  const moved = snapshotDeadlines({ ...schedule, cutOffs: [{ ...schedule.cutOffs[0], timestamp: "2026-11-20 08:00" }, schedule.cutOffs[1]] });
  const changed = diffDeadlines(before, moved, "2026-11-14T00:00:00Z");
  assert.equal(changed.length, 1);
  assert.equal(changed[0].type, "CUTOFF_CHANGED");
  assert.equal(changed[0].data.shiftHours, -4);
  assert.deepEqual(diffDeadlines(before, before, "2026-11-14T00:00:00Z"), []);
  const t = (iso: string) => Date.parse(iso);
  assert.deepEqual(approachingDeadlines(before, t("2026-11-18T00:00:00Z"), [24, 4]), [], "more than 24 h away");
  const at23h = approachingDeadlines(before, t("2026-11-19T06:00:00Z"), [24, 4]);
  assert.equal(at23h.length, 1);
  assert.match(at23h[0].dedupeKey, /:24$/);
  const at3h = approachingDeadlines(before, t("2026-11-20T02:00:00Z"), [24, 4]);
  assert.match(at3h[0].dedupeKey, /:4$/);
  assert.equal(at3h[0].severity, "warning");
  assert.deepEqual(approachingDeadlines(before, t("2026-11-20T06:00:00Z"), [24, 4]), [], "already passed");
});

test("itinerary: vessel/voyage changes are reported only against known baseline values", () => {
  assert.equal(evaluateItinerary({ vesselName: "A", voyage: "1" }, { vesselName: "a", voyageNumber: "1" }, null, "t").event, null);
  assert.equal(evaluateItinerary({ vesselName: "", voyage: "" }, { vesselName: "B", voyageNumber: "2" }, null, "t").event, null);
  assert.equal(evaluateItinerary({ vesselName: "A", voyage: "1" }, { vesselName: "B", voyageNumber: "1" }, null, "t").event?.type, "VESSEL_VOYAGE_CHANGED");
});

test("snapshotOffer keeps the adapter's quantified structure and the offer's own short window", () => {
  const offer: any = {
    sourceMode: "LIVE",
    offerValidTo: "2026-11-14T10:00:00Z",
    equipmentRates: {
      "40HC": {
        equipmentType: "40HC",
        currency: "USD",
        oceanFreight: 900,
        comparableUnitRate: 1000,
        charges: [
          { code: "SEA", name: "Ocean", category: "OCEAN_FREIGHT", amount: 900, currency: "USD", basis: "PER_CONTAINER", includedInComparableTotal: true, unitOfMeasure: "CONTAINER" },
          { code: "THD", name: "THC", category: "SURCHARGE_EXCLUDED", amount: 100, currency: "USD", basis: "PER_CONTAINER", includedInComparableTotal: true, unitOfMeasure: "CONTAINER" },
          { code: "DOC", name: "BL fee", category: "SURCHARGE_EXCLUDED", amount: 50, currency: "VND", basis: "PER_BL", includedInComparableTotal: false },
        ],
      },
    },
  };
  const s = snapshotOffer(offer, "40HC", "2026-11-14T00:00:00Z", "RK")!;
  assert.equal(s.currency, "USD");
  assert.equal(s.sea, 900);
  assert.deepEqual(Object.keys(s.charges).sort(), ["DOC|PER_BL|VND", "SEA|PER_CONTAINER|USD", "THD|PER_CONTAINER|USD"]);
  assert.equal(s.routingKey, "RK");
  assert.equal(snapshotOffer(offer, "20GP", "x"), null);
});

test("watch settings: validation, merge, defaults and the monitor's shortest interval", () => {
  assert.deepEqual(resolveWatchSettings(undefined), DEFAULT_WATCH_SETTINGS);
  assert.deepEqual(resolveWatchSettings({ junk: 1 }), DEFAULT_WATCH_SETTINGS, "invalid stored values fall back");
  assert.equal(validateWatchSettings({ intervalMinutes: 45 }).ok, true);
  for (const intervalMinutes of [0, 14, 15.5, 10081, '60', NaN]) assert.equal(validateWatchSettings({ intervalMinutes }).ok, false);
  for (const intervalMinutes of [15, 30, 75, 1440, 10080]) assert.equal(validateWatchSettings({ intervalMinutes }).ok, true);
  assert.equal(validateWatchSettings({ priceThresholdPct: 0 }).ok, false);
  assert.equal(validateWatchSettings({ alerts: { price: "yes" } }).ok, false);
  assert.equal(validateWatchSettings({ deadlineOffsetsHours: [0] }).ok, false);
  assert.equal(validateWatchSettings({ other: 1 }).ok, false);
  const ok = validateWatchSettings({ intervalMinutes: 60, alerts: { price: false }, deadlineOffsetsHours: [4, 24, 24] });
  assert.equal(ok.ok, true);
  const merged = mergeWatchSettings({ intervalMinutes: 720, alerts: { schedule: false } }, (ok as any).value);
  assert.equal(merged.intervalMinutes, 60);
  assert.deepEqual(merged.alerts, { schedule: false, price: false, deadlines: true });
  assert.deepEqual(merged.deadlineOffsetsHours, [24, 4]);
  assert.equal(monitorIntervalMinutes([{ settings: { intervalMinutes: 720 } }, { settings: { intervalMinutes: 180 } }, { settings: {} }]), 180);
  assert.equal(monitorIntervalMinutes([]), 360);
});

test('watch preferences retain legacy semantics, individual cut-offs, all reminder chips and readable durations', () => {
  assert.deepEqual(resolveWatchSettings({alerts:{deadlines:false}}).cutoffCategories,[]);
  assert.deepEqual(resolveWatchSettings({alerts:{deadlines:true}}).cutoffCategories,CUTOFF_CATEGORIES);
  assert.equal(resolveWatchSettings({priceThresholdPct:3}).priceAlertMode,'PERCENT_THRESHOLD');
  const selected=mergeWatchSettings({}, {cutoffCategories:['SI','DG'],intervalMinutes:75});
  assert.deepEqual(mergeWatchSettings(selected,{alerts:{price:false}}).cutoffCategories,['SI','DG']);
  assert.deepEqual(mergeWatchSettings(selected,{alerts:{deadlines:false}}).cutoffCategories,[]);
  assert.deepEqual(mergeWatchSettings(selected,{cutoffCategories:[]}).alerts.deadlines,false);
  assert.equal(validateWatchSettings({cutoffCategories:['UNKNOWN']}).ok,false);
  assert.equal(validateWatchSettings({priceAlertMode:'invalid'}).ok,false);
  assert.equal(validateWatchSettings({deadlineOffsetsHours:[48,24,12,6,4,2,1]}).ok,true);
  assert.equal(validateWatchSettings({deadlineOffsetsHours:[]}).ok,true);
  assert.equal(validateWatchSettings({deadlineOffsetsHours:[1.5]}).ok,false);
  for (const [m,label] of [[30,'30 phút'],[60,'1 giờ'],[75,'1 giờ 15 phút'],[360,'6 giờ'],[1440,'24 giờ']] as const) assert.equal(formatWatchDuration(m),label);
  for (const code of ['SI','DOC','DCO','documentation']) assert.equal(cutoffCategory(code),'SI');
  for (const code of ['VGM','VCO']) assert.equal(cutoffCategory(code),'VGM');
  for (const code of ['CY','FCL','FCO']) assert.equal(cutoffCategory(code),'CY');
  for (const code of ['DG','DGD','DGC']) assert.equal(cutoffCategory(code),'DG');
  for (const code of ['SHI','RCO','PCO','X-SI','UNKNOWN']) assert.equal(cutoffCategory(code),'OTHER');
});

test('price modes: comparable genuine changes, no arithmetic noise, status-only transitions and no repeated prices', () => {
  const all={...opts,mode:'ALL_CHANGES' as const};
  const state=available(snap(1000));
  assert.deepEqual(types(evaluatePrice(state,{complete:true,snapshot:snap(1000+1e-8)},all)),[]);
  const changed=evaluatePrice(state,{complete:true,snapshot:snap(1000.01)},all);
  assert.deepEqual(types(changed),['PRICE_INCREASED']);
  assert.match(changed.events[0].bodyVi,/dưới 0,1%/);
  assert.deepEqual(types(evaluatePrice(changed.state,{complete:true,snapshot:snap(1000.01)},all)),[]);
  const parts=snap(1000,{sea:901,charges:{'SEA|PER_CONTAINER|USD':901,'THD|PER_CONTAINER|USD':99}});
  assert.deepEqual(types(evaluatePrice(state,{complete:true,snapshot:parts},all)),['PRICE_COMPONENTS_CHANGED']);
  assert.deepEqual(types(evaluatePrice(available(snap(0,{sea:0,charges:{'SEA|PER_CONTAINER|USD':0,'THD|PER_CONTAINER|USD':0}})),
    {complete:true,snapshot:snap(1,{sea:1,charges:{'SEA|PER_CONTAINER|USD':1,'THD|PER_CONTAINER|USD':0}})},all)),['PRICE_INCREASED']);
  const status={...opts,mode:'STATUS_ONLY' as const};
  assert.deepEqual(types(evaluatePrice(state,{complete:true,snapshot:snap(1200)},status)),[]);
  assert.deepEqual(types(evaluatePrice(state,{complete:true,snapshot:snap(1200,{currency:'EUR'})},status)),[]);
  const missing=evaluatePrice(state,{complete:true,snapshot:null},status);
  const gone=evaluatePrice(missing.state,{complete:true,snapshot:null},status);
  assert.deepEqual(types(gone),['PRICE_UNAVAILABLE']);
  assert.deepEqual(types(evaluatePrice(gone.state,{complete:true,snapshot:snap(1000)},status)),['PRICE_AVAILABLE']);
  assert.deepEqual(evaluatePrice(state,{complete:false,snapshot:snap(1200)},all),{state,events:[]});
  assert.deepEqual(types(evaluatePrice(state,{complete:true,snapshot:snap(1000,{currency:'EUR'})},all)),['PRICE_STRUCTURE_CHANGED']);
});

test("price request fingerprint is canonical and rejects incomplete requests", () => {
  const a = normalizePriceRequest({ quantity: 2, equipmentType: "40HC", productType: "QUICK_QUOTES", cargoGrossWeightKg: 20000, junk: 1 });
  const b = normalizePriceRequest({ cargoGrossWeightKg: 20000, productType: "QUICK_QUOTES", equipmentType: "40HC", quantity: 2, commodityTypeGroup: "" });
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.deepEqual(a, { cargoGrossWeightKg: 20000, deliveryType: "CY", equipmentType: "40HC", productType: "QUICK_QUOTES", quantity: 2, receiptType: "CY" });
  assert.equal(normalizePriceRequest({ equipmentType: "40HC" }), null);
  assert.equal(normalizePriceRequest({ equipmentType: "40HC", quantity: 99 }), null);
  assert.equal(normalizePriceRequest(null), null);
});
