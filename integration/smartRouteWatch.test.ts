import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { openDatabase, migrate, transaction } from "../backend/db.ts";
import { insertCarrierEvidence } from "../backend/carrierCatalog.ts";
import { editWatch, patchWatchSubscription, saveWatch } from "../backend/monitoring.ts";
import { enqueueMonitor } from "../backend/shipping.ts";
import { claimJob, processJob } from "../backend/monitorWorker.ts";
import { readRouteWatch } from "../backend/routeWatch.ts";
import { enqueueDueMonitors } from "../backend/watchEngine.ts";
import { formatWatchDuration } from "../shared/watchSettings.ts";
import { evaluateRouteWatch, routeWatchRule } from "../shared/routeWatch.ts";
import type { DemoFreightRateOffer, ScheduleOption } from "../shared/types.ts";

const route = { polCode: "ZZAAA", podCode: "ZZBBB" };
const sailing = (id: string, updates: Partial<ScheduleOption> = {}) => ({
  id, pol: { unlocode: route.polCode }, pod: { unlocode: route.podCode },
  vesselName: `TEST ${id}`, voyageNumber: "01", transitDays: 12, transshipmentCount: 0,
  carrierCode: "HLCU", sourceProvider: "SMART_WATCH_TEST", sourceMode: "MOCK",
  etd: "2040-01-12 08:00", eta: "2040-01-24 08:00", legs: [],
  ...updates,
}) as ScheduleOption;
const offer = (scheduleId: string, amount: number, currency = "USD", overrides: Partial<DemoFreightRateOffer> = {}) => ({
  id: `rate-${scheduleId}`, scheduleId, ...route, carrierCode: "HLCU",
  sourceProvider: "SMART_WATCH_TEST", sourceMode: "MOCK",
  productType: "QUICK_QUOTES", validFrom: "2040-01-01", validTo: "2040-01-31", offerValidTo: "2040-01-31T23:59:00Z",
  minQuantity: 1, maxQuantity: 2, currency, isCompleteComparable: currency === "USD",
  equipmentRates: { "40HC": { currency, comparableUnitRate: amount, isComparableInCurrency: true, charges: [] } }, legs: [],
  ...overrides,
}) as unknown as DemoFreightRateOffer;

test("route rules support inclusive/open ranges, both products and eligible offer evidence", () => {
  const price = { from: 1000, to: 1500, currency: "EUR", equipmentType: "40HC", quantity: 1 };
  for (const invalid of [
    { etd: { from: "2040-02-01", to: "2040-01-01" } }, { eta: { from: "2040-02-30" } },
    { transit: {} }, { transit: { from: -1 } }, { buyingRate: { ...price, from: 2000 } }, { carriers: [] },
  ]) assert.equal(routeWatchRule.safeParse({ mode: "MATCH_NEW", ...invalid }).success, false);
  const rule = routeWatchRule.parse({
    mode: "MATCH_NEW", etd: { from: "2040-01-12" }, eta: { from: "2040-01-24", to: "2040-01-24" },
    transit: { from: 12, to: 15 }, carriers: ["MAEU", "HLCU", "MAEU"], maxTransshipments: 0, buyingRate: price,
  });
  assert.equal(rule.mode === "MATCH_NEW" && rule.buyingRate?.productType, "ALL");
  assert.deepEqual(rule.mode === "MATCH_NEW" && rule.carriers, ["HLCU", "MAEU"]);
  const rows = [
    sailing("spot"), sailing("qq", { carrierCode: "MAEU", transitDays: 15 }), sailing("high"), sailing("wrong-currency"),
    sailing("expired"), sailing("dg"), sailing("unknown"), sailing("no-eta", { eta: "" }), sailing("early", { etd: "2040-01-11" }),
    sailing("late", { eta: "2040-01-25" }), sailing("slow", { transitDays: 16 }), sailing("transfer", { transshipmentCount: 1 }),
    sailing("carrier", { carrierCode: "ONEY" }),
  ];
  const offers = [
    offer("spot", 1501, "EUR"),
    offer("spot", 1500, "EUR", { id: "eligible-spot", productType: "QUICK_QUOTES_SPOT" }),
    offer("qq", 1000, "EUR", { carrierCode: "MAEU" }),
    offer("high", 1600, "EUR"),
    offer("wrong-currency", 1000, "USD"),
    offer("expired", 1000, "EUR", { offerValidTo: "2020-01-01" }),
    offer("dg", 1000, "EUR", { dangerousGoods: { requestMode: "FLAG_ONLY" } }),
  ];
  const result = evaluateRouteWatch({ ...route, rule }, rows, offers);
  assert.deepEqual(result.matching.map(({ schedule, rate }) => [schedule.id, rate?.offer.id]), [["spot", "eligible-spot"], ["qq", "rate-qq"]]);
  assert.deepEqual(result.unknown, ["HLCU:wrong-currency", "HLCU:expired", "HLCU:dg", "HLCU:unknown", "HLCU:no-eta"]);
  const specific = routeWatchRule.parse({ mode: "MATCH_NEW", buyingRate: { ...price, from: 1000, to: undefined, productType: "QUICK_QUOTES" } });
  assert.equal(evaluateRouteWatch({ ...route, rule: specific }, rows, offers).matching.some(({ rate }) => rate?.offer.id === "eligible-spot"), false);
  const all = routeWatchRule.parse({ mode: "ALL_NEW", transit: { to: -1 }, buyingRate: price });
  assert.deepEqual(all, { mode: "ALL_NEW" });
  assert.equal(evaluateRouteWatch({ ...route, rule: all }, rows, []).matching.length, rows.length);
  assert.deepEqual([45, 60, 90, 120, 1440].map(formatWatchDuration), ["45 phút", "1 giờ", "1 giờ 30 phút", "2 giờ", "24 giờ"]);
});

test("discovery modes, pending evidence, new baseline, retry and actual scheduling", async (t) => {
  const url = process.env.TEST_DATABASE_URL!;
  assert.match(new URL(url).pathname, /_test$/);
  process.env.GFL_DATA_MODE = "TEST";
  const pool = openDatabase(url);
  t.after(() => pool.end());
  await pool.query("DROP SCHEMA public CASCADE;CREATE SCHEMA public");
  await migrate(pool);
  const user = randomUUID();
  await pool.query("INSERT INTO gfl_users(id,email,password_hash) VALUES($1,$2,'unused')", [user, `${user}@gfl.test`]);
  const store = (s: ScheduleOption) => insertCarrierEvidence(pool, "schedule_snapshots", {
    key: randomUUID(), originalId: s.id, provider: s.sourceProvider, mode: "MOCK", dataKind: "TEST", payload: s,
  });
  const storeRate = (rate: DemoFreightRateOffer) => insertCarrierEvidence(pool, "rate_offers", {
    key: randomUUID(), originalId: rate.id, provider: rate.sourceProvider, mode: "MOCK", dataKind: "TEST", payload: rate,
  });
  await store(sailing("old-match"));
  await store(sailing("old-no", { transitDays: 30 }));
  const all = { ...route, rule: { mode: "ALL_NEW" as const } };
  // A schedule-only watch cannot touch stored prices even if passed inactive price settings.
  await transaction(pool, async (db) => {
    const query = db.query.bind(db);
    const observed = new Proxy(db, { get(target, prop) {
      return prop === "query" ? (sql: string, values: unknown[]) => {
        assert.doesNotMatch(sql, /gfl_rate_offers/);
        return query(sql, values);
      } : Reflect.get(target, prop);
    } });
    await readRouteWatch(observed, all, Date.now());
  });
  const create = async (criteria: unknown, intervalMinutes = 360) => (await transaction(pool, (db) =>
    saveWatch(db, user, { targetKind: "ROUTE_REQUIREMENT", criteria, settings: { intervalMinutes } }))).monitorId;
  const allId = await create(all, 60);
  const criteria = { ...route, rule: { mode: "MATCH_NEW", transit: { to: 20 } } };
  const filteredId = await create(criteria);
  const state = async (id: string) => (await pool.query("SELECT * FROM gfl_monitors WHERE id=$1", [id])).rows[0];
  assert.deepEqual((await state(filteredId)).baseline.smartInitial.matches.map((m: any) => m.schedule.id), ["old-match"]);
  const check = async (target: string) => {
    const pending = await enqueueMonitor(pool, target, randomUUID(), user);
    const job = await claimJob(pool);
    assert.equal(job.id, pending.id);
    assert.equal(await processJob(pool, job), true);
    assert.equal(await processJob(pool, job), false, "a finished job cannot run twice");
  };
  const notifications = async (id: string) => (await pool.query(
    "SELECT title,body,data,deep_link FROM gfl_notifications WHERE monitor_id=$1 ORDER BY data->>'scheduleId'", [id],
  )).rows;
  const ids = async (id: string) => (await notifications(id)).map((n) => n.data.scheduleId);
  for (const id of [allId, filteredId]) {
    await check(id);
    assert.deepEqual(await ids(id), []);
  }
  await store(sailing("old-no", { transitDays: 14 }));
  await store(sailing("new-match"));
  await store(sailing("new-no", { transitDays: 25 }));
  await store(sailing("new-pending", { transitDays: undefined, eta: "", voyageNumber: "Not provided", etd: "2040-01-12T08:00:00+07:00", etdTimezone: "UTC+1" }));
  await check(allId);
  await check(filteredId);
  assert.deepEqual(await ids(allId), ["new-match", "new-no", "new-pending"]);
  assert.deepEqual(await ids(filteredId), ["new-match"]);
  const incomplete = (await notifications(allId)).find((n) => n.data.scheduleId === "new-pending");
  assert.match(incomplete.body, /Tàu TEST new-pending.*Hapag-Lloyd.*ETD 12\/01\/2040 · 08:00 \+07:00/);
  assert.doesNotMatch(incomplete.body, /Chuyến |ETA |Transit |Đơn giá|Not provided|UTC\+1/);

  await store(sailing("new-no", { transitDays: 13 }));
  await store(sailing("new-pending", { transitDays: 13 }));
  await store(sailing("new-match", { transitDays: 30 }));
  await check(filteredId);
  await store(sailing("new-match", { transitDays: 12 }));
  await check(filteredId);
  await check(filteredId);
  assert.deepEqual(await ids(filteredId), ["new-match", "new-pending"]);
  assert.ok((await notifications(filteredId)).every((n) => n.deep_link === `#monitor=${filteredId}`));

  const pricedId = await create({ ...route, rule: { mode: "MATCH_NEW", buyingRate: { to: 1000, currency: "USD", equipmentType: "40HC", quantity: 1 } } });
  await store(sailing("price-pending", { carrierName: "Hapag-Lloyd", etdTimezone: "UTC+7", etaTimezone: "UTC+1" }));
  await store(sailing("price-confirmed-no"));
  await storeRate(offer("price-confirmed-no", 1400));
  await check(pricedId);
  await storeRate(offer("old-match", 900));
  await storeRate(offer("price-pending", 900, "USD", { productType: "QUICK_QUOTES_SPOT" }));
  await storeRate(offer("price-confirmed-no", 900));
  await check(pricedId);
  assert.deepEqual(await ids(pricedId), ["price-pending"]);
  const [priced] = await notifications(pricedId);
  assert.match(priced.body, /Tàu TEST price-pending · Chuyến 01 · Hapag-Lloyd/);
  assert.match(priced.body, /ETD 12\/01\/2040 · 08:00 UTC\+7 · ETA 24\/01\/2040 · 08:00 UTC\+1 · Transit 12 ngày/);
  assert.match(priced.body, /Đơn giá mua so sánh \$900 USD\/container 40HC \(chưa all-in\) · Quick Quotes Spot/);
  assert.doesNotMatch(priced.body, /1[.,]000/, "display actual price and omit the configured threshold");
  assert.equal(priced.deep_link, `#monitor=${pricedId}`);
  await check(pricedId);
  assert.deepEqual(await notifications(pricedId), [priced]);

  const evidence = (await state(pricedId)).watch_state.smartRoute.matches;
  assert.deepEqual(evidence.map((m: any) => [m.schedule.id, m.rate.unitPrice]), [["old-match", 900], ["price-confirmed-no", 900], ["price-pending", 900]]);

  await transaction(pool, (db) => patchWatchSubscription(db, filteredId, user, { state: "PAUSED" }));
  await assert.rejects(() => enqueueMonitor(pool, filteredId, randomUUID(), user));
  await transaction(pool, (db) => patchWatchSubscription(db, filteredId, user, { state: "ACTIVE" }));
  await pool.query("UPDATE gfl_monitors SET next_check_at=now()+interval '6 hours'");
  const version = (await state(filteredId)).version;
  await transaction(pool, (db) => editWatch(db, filteredId, user, { version, baseline: criteria, settings: { intervalMinutes: 45 } }));
  assert.equal((await state(filteredId)).version, version, "frequency-only edit preserves the discovery baseline");
  assert.ok(+new Date((await state(filteredId)).next_check_at) < Date.now() + 1000);
  assert.equal(await enqueueDueMonitors(pool), 1);
  const next = +new Date((await state(filteredId)).next_check_at) - Date.now();
  assert.ok(next > 44 * 60_000 && next <= 45 * 60_000, String(next));
  await processJob(pool, await claimJob(pool));
  const beforeEdit = await ids(filteredId);
  await transaction(pool, (db) => editWatch(db, filteredId, user, {
    version, baseline: { ...criteria, rule: { ...criteria.rule, transit: { to: 40 } } },
  }));
  await check(filteredId);
  assert.deepEqual(await ids(filteredId), beforeEdit, "material change creates a quiet baseline");
});
