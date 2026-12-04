/**
 * B2 browser journey on the stubbed-LIVE harness (e2e/liveStubServer.ts):
 * per-API status, 0 calls on automatic loads, per-API date rule, DG modes,
 * honest offer, Δ vs previous offer, evidence-based matching, STA/SPA as
 * acceptance deadlines, explicit connection check honouring the 60 s gap.
 */
import { test, expect, type Page } from "@playwright/test";
import { pickPort } from "./ports";

const calls = async (page: Page) => (await page.request.get("/__stub/calls")).json();
const noOverflow = async (page: Page, label: string) =>
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
    `${label}: no horizontal overflow`,
  ).toBe(true);
const unnamedControls = (page: Page) =>
  page.locator("main input, main select, main button").evaluateAll((els) =>
    els
      .filter((el) => {
        const e = el as HTMLInputElement;
        return !(
          (e.labels && e.labels.length > 0) ||
          e.getAttribute("aria-label") ||
          el.getAttribute("title") ||
          (el.tagName === "BUTTON" && el.textContent?.trim())
        );
      })
      .map((el) => el.outerHTML.slice(0, 100)),
  );
const shoot = async (page: Page, info: { outputPath: (n: string) => string }, name: string, compact = false) => {
  const advanced=compact && await page.locator('#planner-cargoGrossWeightKg').isVisible();
  const vessel=compact && await page.getByRole('button',{name:'Đóng tra cứu lịch tàu',exact:true}).isVisible();
  if(advanced) await page.getByRole('region',{name:'Điều kiện tìm kiếm'}).getByRole('button',{name:/^Nâng cao/}).click();
  if(vessel) await page.getByRole('button',{name:'Đóng tra cứu lịch tàu',exact:true}).click();
  const extra = await page.evaluate(() => {
    const scroller = [...document.querySelectorAll<HTMLElement>("*")].find(
      (e) => e.clientHeight > 300 && e.scrollHeight > e.clientHeight + 4 && /(auto|scroll)/.test(getComputedStyle(e).overflowY),
    );
    return scroller ? Math.min(6000, scroller.scrollHeight - scroller.clientHeight) : 0;
  });
  const { width } = page.viewportSize()!;
  await page.setViewportSize({ width, height: 900 + extra });
  await page.screenshot({ path: info.outputPath(name), fullPage: true });
  await page.setViewportSize({ width, height: 900 });
  if(advanced) await page.getByRole('region',{name:'Điều kiện tìm kiếm'}).getByRole('button',{name:/^Nâng cao/}).click();
  if(vessel) await page.getByRole('button',{name:/Tra cứu Lịch Tàu theo Tàu/}).click();
};

test("B2 stubbed LIVE: per-API rules, honest offers, matching and explicit checks", async ({ page }, info) => {
  test.setTimeout(180_000);
  await page.goto("/");
  await page.getByLabel("Email", { exact: true }).fill("live@gfl.test");
  await page.getByLabel("Mật khẩu", { exact: true }).fill("b2-live-browser-password");
  await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
  await page.getByRole("button", { name: /Tài khoản:/ }).waitFor();
  await page.getByRole("button", { name: /^Tìm phương án/ }).first().click();
  const form = page.getByRole("region", { name: "Điều kiện tìm kiếm" });
  await expect(form).toBeVisible();

  // Per-API status: both LIVE, authorized limits, nothing spent.
  await expect(page.getByTestId("api-status-SCHEDULES")).toHaveText("Lịch tàu: còn 40 lượt");
  await expect(page.getByTestId('api-status-PRICES')).toHaveText('Giá: còn 40 lượt');

  // Fill the request; every edit only triggers CACHE_ONLY loads.
  await pickPort(page.locator("#planner-polCode"), "VNHPH");
  await pickPort(page.locator("#planner-podCode"), "DEHAM");
  await page.locator("#planner-containerQuantity").selectOption("1");
  await form.getByRole("button", { name: /^Nâng cao/ }).click();
  await expect(page.locator("#planner-etdTo")).toHaveValue("");
  await expect(page.locator("#planner-latestEta")).toHaveValue("");
  await page.locator("#planner-cargoGrossWeightKg").fill("28000");
  await page.locator("#planner-isHazardous").check();
  await expect(page.getByTestId("planner-dg-mode")).toContainText("DGP mặc định");
  // IMO is an enumerated select without the prohibited classes.
  const imoOptions = await page.locator("#planner-imoClass option").allTextContents();
  expect(imoOptions).not.toContain("1");
  expect(imoOptions).not.toContain("6.2");
  expect(imoOptions).not.toContain("7");
  await page.locator("#planner-imoClass").selectOption("4.2");
  await expect(page.getByTestId("planner-dg-mode")).toContainText("cao nhất của IMO 4.2");
  await page.locator("#planner-unNumber").fill("1361");
  await expect(page.getByTestId("planner-dg-mode")).toContainText("theo UN 1361");

  // Earlier departure than Prices allows: kept for Schedules, actionable notice for Prices.
  const today = new Date().toISOString().slice(0, 10);
  await page.locator("#planner-etdFrom").fill(today);
  const notice = page.getByTestId("planner-prices-date-notice");
  await expect(notice).toContainText("Giá cần khởi hành từ");
  await page.waitForTimeout(800);
  expect(await calls(page)).toEqual({ prices: 0, routes: 0, vessels: 0 });

  await form.getByRole("button", { name: "Tìm phương án", exact: true }).click();
  await expect.poll(async () => (await calls(page)).routes).toBe(1);
  expect((await calls(page)).prices).toBe(0);
  await expect(page.locator("#planner-etdFrom")).toHaveValue(today);
  await shoot(page, info, "b2-live-1440-early-date.png");
  await page.getByRole('button',{name:'Chi tiết',exact:true}).first().click();
  const noPrice=page.getByRole('dialog',{name:'Chi tiết phương án'});
  await noPrice.getByRole('button',{name:/^Chi tiết giá/}).click();
  await expect(noPrice).toContainText('Chưa có báo giá khớp hành trình và điều kiện đã tra cứu');
  await expect(noPrice).not.toContainText('Dữ liệu demo');
  await expect(noPrice).not.toContainText('hãng đã được tra');
  await noPrice.getByLabel('Đóng',{exact:true}).click();

  await notice.getByRole("button", { name: /^Dùng \d{2}\/\d{2}\/\d{4} cho giá$/ }).click();
  await expect(notice).toContainText("Lịch tàu:");
  await expect(page.locator("#planner-etdFrom")).toHaveValue(today);
  await page.waitForTimeout(800);
  expect((await calls(page)).prices).toBe(0);

  await form.getByRole("button", { name: "Tìm phương án", exact: true }).click();
  await expect.poll(async () => (await calls(page)).prices).toBe(1);
  expect((await calls(page)).routes).toBe(1);

  // Matched schedule card: honest offer, DGP level, Δ vs previous stored offer.
  // The matched (Schedules + Prices) option; the Prices-only option may sort first.
  const overview = page.locator('[data-option-id]:not([data-option-id^="PRICES:"])').getByTestId("offer-price-overview").first();
  await expect(overview).toContainText('Không phải giá all-in');
  await expect(overview.getByTestId('offer-reference-equipment')).toHaveCount(0);
  await overview.getByRole('button',{name:'Phí và điều kiện',exact:true}).click();
  await expect(overview).toContainText("cước biển SEA / container");
  await expect(overview).toContainText("$4,610 USD");
  await expect(overview).toContainText("$5,487 USD");
  await expect(overview.getByTestId("offer-product-semantics")).toContainText("phụ phí cập nhật khi booking");
  await expect(overview.getByTestId("offer-dgp")).toContainText("$250 USD");
  await expect(overview.getByTestId("offer-dgp")).toContainText("theo UN 1361");
  await expect(overview.getByTestId("offer-previous-delta")).toContainText("+$248 USD");
  await expect(overview.getByTestId("offer-expiry")).toContainText(/còn \d/);
  await expect(overview).not.toContainText("$USD");

  // QQS uses another mother voyage: never auto-joined; it is its own option in the
  // one list, built from the offer routing (B2.2) — no separate "chưa ghép" section.
  await expect(page.getByTestId("unmatched-offers-section")).toHaveCount(0);
  const pricesOnly = page.locator('[data-option-id^="PRICES:"]');
  await expect(pricesOnly).toHaveCount(1);
  await expect(pricesOnly.getByTestId("option-source")).toHaveText("Hành trình theo báo giá của hãng");
  await expect(pricesOnly.getByTestId("option-legs")).toBeVisible();
  await expect(pricesOnly.getByTestId("offer-product-semantics")).toContainText("đặt ngay trên portal");
  // The priced product is marked as the one a customer quotation uses.
  await expect(pricesOnly.getByTestId("offer-price-headline")).toHaveAttribute("data-selected", "true");
  await expect(pricesOnly.getByTestId("offer-previous-delta")).toHaveCount(0);
  await expect(page.locator('[data-option-id]:not([data-option-id^="PRICES:"])').first().getByTestId("option-source")).toHaveText("Giá + lịch đã đối chiếu");

  for(const toggle of await page.getByRole('button',{name:'Ẩn phí và điều kiện',exact:true}).all()) await toggle.click();
  for (const width of [1440, 1280, 375]) {
    await page.setViewportSize({ width, height: 900 });
    await noOverflow(page, `${width} results`);
    expect(await unnamedControls(page), `${width}: accessible names`).toEqual([]);
    await shoot(page, info, `b2-live-${width}-results.png`, true);
  }
  await page.setViewportSize({ width: 1440, height: 900 });

  // STA/SPA in the deadline timeline: acceptance cut-offs with timezone, never an opening.
  await page.locator('[data-option-id]:not([data-option-id^="PRICES:"])').getByRole("button", { name: "Chi tiết giá", exact: true }).first().click();
  const drawer = page.getByRole("dialog", { name: "Chi tiết phương án" });
  await expect(drawer).toContainText("Khớp chặng: IMO, chuyến, cảng, giờ");
  await drawer.getByRole("button", { name: "Hành trình & Cut-off" }).click();
  await expect(drawer).toContainText("Hạn nhận booking thường");
  await expect(drawer).toContainText("Hạn nhận booking hàng đặc biệt");
  await expect(drawer).toContainText("(UTC+7)");
  await expect(drawer).toContainText("Không phải giờ mở booking");
  await expect(drawer).not.toContainText(/giờ mở booking:|Mở booking lúc/);
  for (const width of [1440, 375]) {
    await page.setViewportSize({ width, height: 900 });
    await noOverflow(page, `${width} drawer`);
    await drawer.getByText("Hạn nhận booking thường").scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath(`b2-live-${width}-drawer-cutoffs.png`) });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await drawer.getByLabel("Đóng", { exact: true }).click();

  // Explicit connection check: cost first; inside the 60 s gap nothing is sent.
  await page.getByRole("button", { name: "Kiểm tra kết nối", exact: true }).click();
  const probe = page.getByTestId("probe-PRICES");
  await expect(probe).toContainText("tốn 1 lượt");
  await expect(probe).toContainText("còn 39/40");
  expect((await calls(page)).prices).toBe(1);
  await probe.getByRole("button", { name: "Xác nhận kiểm tra giá" }).click();
  await expect(probe).toContainText("Chưa gửi");
  expect(await calls(page)).toEqual({ prices: 1, routes: 1, vessels: 0 });
  await shoot(page, info, "b2-live-1440-connection-check.png");
});

test("B2 stubbed LIVE using Community carrier examples (VNHPH → SAJED, DG 4.2)", async ({ page }, info) => {
  test.setTimeout(300_000);
  await page.goto("/");
  // Each test has a fresh browser context: always log in.
  await page.getByLabel("Email", { exact: true }).fill("live@gfl.test");
  await page.getByLabel("Mật khẩu", { exact: true }).fill("b2-live-browser-password");
  await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
  await page.getByRole("button", { name: /Tài khoản:/ }).waitFor();
  // GFL's own 60 s Prices gap is never loosened: wait it out after the previous journey.
  await expect
    .poll(
      async () => {
        const status = await (await page.request.get("/api/carriers/status")).json();
        const next = status?.hapagLloyd?.liveQuota?.prices?.nextAllowedAt;
        return !next || Date.parse(next) <= Date.now();
      },
      { timeout: 90_000, intervals: [2_000] },
    )
    .toBe(true);
  await page.getByRole("button", { name: /^Tìm phương án/ }).first().click();
  const form = page.getByRole("region", { name: "Điều kiện tìm kiếm" });
  await pickPort(page.locator("#planner-polCode"), "VNHPH");
  await pickPort(page.locator("#planner-podCode"), "SAJED");
  await page.locator("#planner-containerQuantity").selectOption("1");
  if (!(await page.locator("#planner-cargoGrossWeightKg").isVisible())) await form.getByRole("button", { name: /^Nâng cao/ }).click();
  await page.locator("#planner-cargoGrossWeightKg").fill("28000");
  if (!(await page.locator("#planner-isHazardous").isChecked())) await page.locator("#planner-isHazardous").check();
  await page.locator("#planner-imoClass").selectOption("4.2");
  await page.locator("#planner-unNumber").fill("1361");
  await page.locator("#planner-etdFrom").fill(new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10));
  const before = await calls(page);
  await form.getByRole("button", { name: "Tìm phương án", exact: true }).click();
  await expect.poll(async () => (await calls(page)).prices).toBe(before.prices + 1);

  // #4 CAN_NOT_BE_OFFERED next to priced offers: no failure banner, an informational summary.
  await expect(page.getByTestId("rate-diagnostics-banner")).not.toContainText("Báo giá cước");
  const summary = page.getByTestId("offer-availability-notice");
  await expect(summary).toContainText("Một số chuyến / loại cont không được chào giá");
  await expect(summary).toContainText("không phải lỗi tra cứu");
  // #6 Spot refused on every routing with one reason → ONE summary line, no per-card repeat.
  await expect(summary.getByTestId("spot-summary")).toHaveText("Spot chưa khả dụng cho tuyến này: 2 không chào (hàng DG)");
  await expect(page.locator('[data-testid="spot-status-chip"][data-product="QUICK_QUOTES_SPOT"]')).toHaveCount(0);
  // The 20/11 sailing's QQ was refused (too early): stated on that card, truthfully.
  await expect(page.locator('[data-testid="schedule-product-availability"] [data-product="QUICK_QUOTES"]')).toHaveText([
    "Quick Quotes: không chào (chuyến trước / sát ngày yêu cầu)",
  ]);
  // #5 product-neutral per-departure reason, in the collapsed details.
  await summary.getByText(/^Chi tiết theo chuyến/).click();
  await expect(summary).toContainText("trước hoặc quá sát ngày khởi hành sớm nhất đã yêu cầu");
  await expect(summary).not.toContainText("Quick Quotes Spot yêu cầu");
  await expect(summary.getByTestId("availability-QUICK_QUOTES_SPOT").first()).toHaveText("Spot: không chào (hàng DG)");
  await expect(summary.getByTestId("availability-QUICK_QUOTES_SPOT").first()).toHaveAttribute("title", /mã hãng: DANGEROUS_GOODS_RESTRICTION/);
  await expect(page.getByText("CAN_NOT_BE_OFFERED")).toHaveCount(0);

  // Matched card (EXAMPLE VOYAGER AQ 426X, operated by MSK): requested 45GP = 40HC is the price.
  const overview = page.locator('[data-option-id]:not([data-option-id^="PRICES:"])').getByTestId("offer-price-overview").first();
  await expect(overview).toContainText('Không phải giá all-in');
  await expect(overview.getByTestId('offer-reference-equipment')).toHaveCount(0);
  await overview.getByRole('button',{name:'Phí và điều kiện',exact:true}).click();
  await expect(overview).toContainText("/ 40HC");
  await expect(overview).toContainText("$4,610 USD");
  await expect(overview.getByTestId("offer-reference-equipment")).toContainText("Tham khảo");
  await expect(overview.getByTestId("offer-reference-equipment")).toContainText("20GP SEA $3,190 USD");
  // #7 ~6 h validity up front; the previous offer is labelled expired.
  await expect(overview.getByTestId("offer-expiry")).toContainText(/Giá còn [456] giờ/);
  await expect(overview.getByTestId("offer-expiry")).toHaveAttribute("data-expired", "false");
  await expect(overview.getByTestId("offer-previous-delta")).toContainText("+$100 USD");
  await expect(overview.getByTestId("offer-previous-expired")).toContainText("giá lần trước đã hết hạn");
  // One conservative effective count; unknown short-window reset is never invented.
  // Daily allowance reconciles with the backend (local rolling 24 h vs the carrier's widest window)
  // and is NOT zeroed by the carrier's 1/s window (which reads 0 right after every call).
  const prices = (await (await page.request.get('/api/carriers/status')).json()).hapagLloyd.liveQuota.prices;
  const daily = Math.min(prices.remainingLast24h, prices.carrierReported?.remainingNow ?? Infinity);
  expect(daily).toBeGreaterThan(0);
  expect(prices.carrierReported.windows.some((w: { remaining: number }) => w.remaining === 0)).toBe(true);
  await expect(page.getByTestId('api-remaining-PRICES')).toHaveText(`Giá: còn ${daily} lượt`);
  // The 60 s gap is a separate, temporary indicator.
  await expect(page.getByTestId('api-cooldown-PRICES')).toContainText('Chờ');
  await expect(page.getByTestId('api-remaining-SCHEDULES')).toHaveText(/Lịch tàu: (còn \d+ lượt|chưa rõ lượt còn lại)/);
  await expect(page.getByTestId('carrier-remaining-PRICES')).toHaveCount(0);

  // #8 the 31/12 offer's second leg is a placeholder vessel → never matched; it is one
  // option of the unified list built from the offer legs, the vessel shown as such.
  await expect(page.getByTestId("unmatched-offers-section")).toHaveCount(0);
  const pilotPricesOnly = page.locator('[data-option-id^="PRICES:"]');
  await expect(pilotPricesOnly.first().getByTestId("option-legs")).toContainText("chưa chỉ định tàu");
  await expect(pilotPricesOnly.first().getByTestId("option-legs")).toContainText("EXAMPLE VOYAGER AQ");
  await expect(page.locator("main")).not.toContainText("EXAMPLE VOYAGER BI");
  await expect(page.locator("main")).not.toContainText("Hãng chưa trả lịch tàu hay giá");

  for(const toggle of await page.getByRole('button',{name:'Ẩn phí và điều kiện',exact:true}).all()) await toggle.click();
  for (const width of [1920, 1440, 1280, 768, 375]) {
    await page.setViewportSize({ width, height: 900 });
    await noOverflow(page, `${width} pilot results`);
    expect(await unnamedControls(page), `${width}: accessible names`).toEqual([]);
    await shoot(page, info, `b2-pilot-${width}-results.png`, true);
  }
  // The open GFL AI sidebar narrows the list: cards reflow by their own width.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole("button", { name: "Mở Trợ lý GFL", exact: true }).click();
  await noOverflow(page, "1440 with AI sidebar");
  await shoot(page, info, "b2-pilot-1440-ai-open-results.png", true);
  await page.getByRole("button", { name: "Đóng Trợ lý GFL" }).click();
  await page.setViewportSize({ width: 1440, height: 900 });

  // #9 vessel schedules: carrier codes kept ("mã của hãng"), aliases with one instant collapsed.
  // (The Schedules 60 s gap applies to this second Schedules call as well.)
  await expect
    .poll(
      async () => {
        const status = await (await page.request.get("/api/carriers/status")).json();
        const next = status?.hapagLloyd?.liveQuota?.schedules?.nextAllowedAt;
        return !next || Date.parse(next) <= Date.now();
      },
      { timeout: 90_000, intervals: [2_000] },
    )
    .toBe(true);
  await page.getByRole("button", { name: /Tra cứu Lịch Tàu theo Tàu/ }).click();
  await page.getByRole("textbox", { name: "Mã tuyến dịch vụ", exact: true }).fill("VS1");
  await page.getByRole("button", { name: "Tra cứu tàu", exact: true }).click();
  await expect.poll(async () => (await calls(page)).vessels).toBe(before.vessels + 1);
  const cutoffs = page.getByTestId("vessel-call-cutoffs").first();
  await cutoffs.locator("summary").click();
  await expect(cutoffs).toContainText("SHI (mã của hãng)");
  await expect(cutoffs).toContainText("DCO = DOC");
  await expect(cutoffs).not.toContainText("booking");
  for (const width of [1440, 375]) {
    await page.setViewportSize({ width, height: 900 });
    await noOverflow(page, `${width} vessel cut-offs`);
    await cutoffs.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath(`b2-pilot-${width}-vessel-cutoffs.png`) });
  }
  await page.setViewportSize({ width: 1440, height: 900 });

  // Spot-only, non-DG (synthetic copy of the real shape): zero prices is an informative result.
  await expect
    .poll(
      async () => {
        const status = await (await page.request.get("/api/carriers/status")).json();
        const next = status?.hapagLloyd?.liveQuota?.prices?.nextAllowedAt;
        return !next || Date.parse(next) <= Date.now();
      },
      { timeout: 90_000, intervals: [2_000] },
    )
    .toBe(true);
  await page.locator("#planner-isHazardous").uncheck();
  await page.locator("#planner-quoteProductFilter").selectOption("QUICK_QUOTES_SPOT");
  const beforeSpot = (await calls(page)).prices;
  await form.getByRole("button", { name: "Tìm phương án", exact: true }).click();
  await expect.poll(async () => (await calls(page)).prices).toBe(beforeSpot + 1);
  await expect(page.getByTestId("rate-diagnostics-banner")).not.toContainText("Báo giá cước");
  const spotNotice = page.getByTestId("offer-availability-notice");
  await expect(spotNotice.getByTestId("spot-summary")).toHaveText("Spot chưa khả dụng cho tuyến này: 1 có hạn chế · 2 hết chỗ");
  await expect(spotNotice).toContainText("không phải lỗi tra cứu");
  // Mixed reasons → a muted chip per routing; same date, two routings, two answers.
  const cardChips = page.getByTestId("schedule-product-availability").getByTestId("spot-status-chip");
  await expect(cardChips.filter({ hasText: "Spot: hết chỗ" })).toHaveCount(1);
  await expect(cardChips.filter({ hasText: "Spot: có hạn chế" })).toHaveCount(1);
  // Spot-only search: QQ was not requested — no misleading "refused" chip for it.
  await expect(page.locator('[data-testid="schedule-product-availability"] [data-product="QUICK_QUOTES"]')).toHaveCount(0);
  await expect(page.getByTestId("schedule-product-availability").getByRole("status", { name: "Spot: hết chỗ cho yêu cầu này" })).toHaveCount(1);
  for(const toggle of await page.getByRole('button',{name:'Ẩn phí và điều kiện',exact:true}).all()) await toggle.click();
  for (const width of [1440, 1280, 375]) {
    await page.setViewportSize({ width, height: 900 });
    await noOverflow(page, `${width} spot-only`);
    expect(await unnamedControls(page), `${width}: accessible names`).toEqual([]);
    await shoot(page, info, `b2-pilot-${width}-spot-only.png`, true);
  }
});

test("compact API allowance at 375px: independent effective counts, unknown and cooldown", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 375, height: 900 });
  let variant = "known";
  await page.route("**/api/carriers/status", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    const quota = data.hapagLloyd.liveQuota;
    const report = (remaining: number) => ({
      observedAt: new Date().toISOString(),
      binding: { name: "day", limit: 50, remaining },
      remainingNow: remaining,
      windows: [{ name: "day", limit: 50, remaining }],
    });
    quota.prices.remainingLast24h = 39;
    quota.prices.carrierReported = report(36);
    quota.schedules.remainingLast24h = 12;
    quota.schedules.carrierReported = report(49);
    quota.prices.nextAllowedAt = new Date(Date.now() + 600000).toISOString();
    if (variant === "unknown") {
      quota.prices.remainingLast24h = 0;
      quota.schedules.remainingLast24h = null;
      delete quota.schedules.carrierReported;
    }
    await route.fulfill({ response, json: data });
  });
  const nav = async (page: Page, _label: string) => {
    await page.getByRole("button", { name: /Tài khoản:/ }).waitFor();
    const menu = page.getByRole("button", { name: "Mở menu", exact: true });
    if (await menu.isVisible()) await menu.click();
    await page
      .getByRole("button", { name: /^Tìm phương án/ })
      .first()
      .click();
  };
  await page.goto("/");
  await page.getByLabel("Email", { exact: true }).fill("live@gfl.test");
  await page
    .getByLabel("Mật khẩu", { exact: true })
    .fill("b2-live-browser-password");
  await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
  await nav(page, "Tìm phương án");
  await expect(page.getByTestId("api-remaining-PRICES")).toHaveText(
    "Giá: còn 36 lượt",
  );
  await expect(page.getByTestId("api-remaining-SCHEDULES")).toHaveText(
    "Lịch tàu: còn 12 lượt",
  );
  await expect(
    page.getByRole("button", {
      name: "Làm mới — đang chờ khoảng cách API",
      exact: true,
    }),
  ).toBeDisabled();
  const diagnostics = page.getByText("Chi tiết API", { exact: true });
  await diagnostics.focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("group", { name: "Chi tiết hạn mức API" }),
  ).toBeVisible();
  await diagnostics.press("Enter");
  await noOverflow(page, "compact quota 375");
  await shoot(page, info, "b2-compact-quota-375.png");
  const before = await calls(page);
  variant = "unknown";
  await page.reload();
  await nav(page, "Tìm phương án");
  await expect(page.getByTestId("api-remaining-PRICES")).toHaveText(
    "Giá: còn 0 lượt",
  );
  await expect(page.getByTestId("api-remaining-SCHEDULES")).toHaveText(
    "Lịch tàu: chưa rõ lượt còn lại",
  );
  expect(await calls(page)).toEqual(before);
});


for (const locale of ["en-US", "vi-VN"]) {
  test.describe(`Nov 12 selected-date presentation · ${locale}`, () => {
    test.use({ locale });
    test("day-first dates with year preserve separate Prices selection and no calls on edits", async ({
      page,
    }, info) => {
      await page.clock.setFixedTime(new Date("2026-11-12T12:00:00Z"));
      const explicit: any[] = [];
      await page.route("**/api/carriers/search", async (route) => {
        const body = route.request().postDataJSON();
        if (body.livePolicy !== "CACHE_ONLY") explicit.push(body);
        await route.fulfill({
          json: {
            schedules: [],
            offers: [],
            scheduleDiagnostics: [],
            rateDiagnostics: [],
            carriers: [],
            hasPartialFailure: false,
            dataSourceMode: "LIVE_ONLY",
            dataSourceSummaryVi: "Kiểm thử trình bày ngày",
          },
        });
      });
      await page.goto("/");
      expect(await page.evaluate(() => navigator.language)).toBe(locale);
      expect(await page.evaluate(() => new Date().toISOString())).toBe(
        "2026-11-12T12:00:00.000Z",
      );
      await page.getByLabel("Email", { exact: true }).fill("live@gfl.test");
      await page
        .getByLabel("Mật khẩu", { exact: true })
        .fill("b2-live-browser-password");
      await page
        .getByRole("button", { name: "Đăng nhập", exact: true })
        .click();
      await page.getByRole("button", { name: /Tài khoản:/ }).waitFor();
      await page
        .getByRole("button", { name: /^Tìm phương án/ })
        .first()
        .click();
      const before = await calls(page);
      const form = page.getByRole("region", { name: "Điều kiện tìm kiếm" });
      const selected = page.locator("#planner-etdFrom");
      await pickPort(page.locator("#planner-polCode"), "VNHPH");
      await pickPort(page.locator("#planner-podCode"), "DEHAM");
      await page.locator("#planner-containerQuantity").selectOption("1");
      await form.getByRole("button", { name: /^Nâng cao/ }).click();
      await page.locator("#planner-cargoGrossWeightKg").fill("28000");
      await selected.fill("2026-11-12");
      await expect(selected).toHaveValue("2026-11-12");
      await expect(page.locator("#planner-etdFrom-hint")).toHaveText(
        "Lịch tàu: 12/11/2026",
      );
      await expect(selected).toHaveAttribute(
        "aria-describedby",
        "planner-etdFrom-hint",
      );
      const notice = page.getByTestId("planner-prices-date-notice");
      await expect(notice).toContainText("Giá cần khởi hành từ 16/11/2026");
      await page.waitForTimeout(600);
      expect(await calls(page)).toEqual(before);
      expect(explicit).toHaveLength(0);
      for (const width of [1440, 375]) {
        await page.setViewportSize({ width, height: 900 });
        await noOverflow(page, `${locale} single selected date ${width}`);
        await shoot(
          page,
          info,
          `b2-date-${locale}-${width}-selected.png`,
          true,
        );
      }
      await notice
        .getByRole("button", { name: "Dùng 16/11/2026 cho giá", exact: true })
        .click();
      await expect(selected).toHaveValue("2026-11-12");
      await expect(notice).toContainText(
        "Lịch tàu: 12/11/2026 · Giá: 16/11/2026",
      );
      await expect(page.locator("#planner-etdFrom-hint")).toHaveCount(0);
      await expect(selected).toHaveAttribute(
        "aria-describedby",
        "planner-selected-date-notice",
      );
      await page.waitForTimeout(600);
      expect(await calls(page)).toEqual(before);
      expect(explicit).toHaveLength(0);
      for (const width of [1440, 375]) {
        await page.setViewportSize({ width, height: 900 });
        await noOverflow(page, `${locale} two selected dates ${width}`);
        await shoot(
          page,
          info,
          `b2-date-${locale}-${width}-separate.png`,
          true,
        );
      }
      await form
        .getByRole("button", { name: "Tìm phương án", exact: true })
        .click();
      await expect.poll(() => explicit.length).toBe(1);
      expect(explicit[0].filters.etdFrom).toBe("2026-11-12");
      expect(explicit[0].filters.pricesEarliestDeparture).toBe("2026-11-16");
      await selected.fill("2026-11-13");
      await expect(notice).toContainText("Giá cần khởi hành từ 16/11/2026");
      await expect(
        notice.getByRole("button", {
          name: "Bỏ ngày riêng cho giá",
          exact: true,
        }),
      ).toHaveCount(0);
      await expect(page.locator("#planner-etdFrom-hint")).toHaveText(
        "Lịch tàu: 13/11/2026",
      );
      await page.waitForTimeout(600);
      expect(await calls(page)).toEqual(before);
      expect(explicit).toHaveLength(1);
      await selected.fill("2026-11-12");
      await notice
        .getByRole("button", { name: "Dùng 16/11/2026 cho giá", exact: true })
        .click();
      await notice
        .getByRole("button", { name: "Bỏ ngày riêng cho giá", exact: true })
        .click();
      await expect(selected).toHaveValue("2026-11-12");
      await expect(page.locator("#planner-etdFrom-hint")).toHaveText(
        "Lịch tàu: 12/11/2026",
      );
      await expect(notice).toContainText("Giá cần khởi hành từ 16/11/2026");
      await page.waitForTimeout(600);
      expect(await calls(page)).toEqual(before);
      expect(explicit).toHaveLength(1);
    });
  });
}

// Regression (fixture, VNHPH → SAJED): the carrier sends optional commercial fees as explicit
// `null`. `amount !== undefined` let null through and formatOceanCurrency(null) threw while the
// drawer rendered, which unmounted the whole app (blank screen) on "Chi tiết giá".
test("Chi tiết giá stays usable when the carrier sends null optional fee fields", async ({ page }) => {
  test.setTimeout(240_000);
  const fault: string[] = [];
  // The Vite dev-server HMR socket can be unavailable when another dev server holds its port: not an app fault.
  page.on("pageerror", (e) => { if (!/WebSocket closed without opened/.test(e.message)) fault.push(e.message); });
  const FEES = ["cancellationFee", "noShowFee", "compensationFee"].flatMap((f) => [`${f}Amount`, `${f}Currency`, `${f}UoM`]);
  await page.route("**/api/carriers/search", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    const nullFees = (rates: Record<string, Record<string, unknown>> | undefined) =>
      Object.values(rates ?? {}).forEach((rate) => FEES.forEach((k) => (rate[k] = null)));
    const offers = [...(data.offers ?? []), ...(data.rateDiagnostics ?? []).flatMap((d: { items?: unknown[] }) => d.items ?? [])];
    for (const offer of offers as Array<{ equipmentRates?: never; referenceEquipmentRates?: never }>) {
      nullFees(offer.equipmentRates);
      nullFees(offer.referenceEquipmentRates);
    }
    await route.fulfill({ response, json: data });
  });
  await page.goto("/");
  await page.getByLabel("Email", { exact: true }).fill("live@gfl.test");
  await page.getByLabel("Mật khẩu", { exact: true }).fill("b2-live-browser-password");
  await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
  await page.getByRole("button", { name: /Tài khoản:/ }).waitFor();
  await expect
    .poll(
      async () => {
        const status = await (await page.request.get("/api/carriers/status")).json();
        const next = status?.hapagLloyd?.liveQuota?.prices?.nextAllowedAt;
        return !next || Date.parse(next) <= Date.now();
      },
      { timeout: 90_000, intervals: [2_000] },
    )
    .toBe(true);
  await page.getByRole("button", { name: /^Tìm phương án/ }).first().click();
  const form = page.getByRole("region", { name: "Điều kiện tìm kiếm" });
  await pickPort(page.locator("#planner-polCode"), "VNHPH");
  await pickPort(page.locator("#planner-podCode"), "SAJED");
  await page.locator("#planner-containerQuantity").selectOption("1");
  if (!(await page.locator("#planner-cargoGrossWeightKg").isVisible())) await form.getByRole("button", { name: /^Nâng cao/ }).click();
  await page.locator("#planner-cargoGrossWeightKg").fill("20000");
  await page.locator("#planner-etdFrom").fill(new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10));
  await form.getByRole("button", { name: "Tìm phương án", exact: true }).click();
  const details = page.getByRole("button", { name: /^Chi tiết giá/ });
  await expect(details.first()).toBeVisible({ timeout: 60_000 });
  const total = await details.count();
  expect(total).toBeGreaterThan(0);
  for (let i = 0; i < total; i++) {
    await details.nth(i).click();
    const drawer = page.getByRole("dialog");
    await expect(drawer).toBeVisible();
    // Price tab renders the offer; absent fees are simply not listed (no "NaN"/"null"/blank page).
    await expect(drawer.getByRole("button", { name: /^Chi tiết giá/ })).toBeVisible();
    await expect(drawer).not.toContainText("Điều kiện thương mại");
    await expect(drawer).not.toContainText(/NaN|null|undefined/);
    // Real carrier quotations are off in the pilot: say so up front instead of failing on confirm.
    await expect(drawer.getByRole("button", { name: "Yêu cầu Quotation chính thức tại hãng" })).toBeDisabled();
    await expect(drawer).toContainText("đang tắt");
    await expect(page.getByTestId("error-boundary")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
  }
  expect(fault).toEqual([]);
  await expect(page.getByRole("button", { name: /Tài khoản:/ })).toBeVisible();
});

// Regression (fixture): over a slow tunnel the save button looked frozen, so staff clicked again, which flipped
// it back (PUT, POST, PUT, POST in the log) and left duplicate monitors. The label now changes at once and a second
// click while the first is in flight is ignored.
test("Planner save button flips at once, never duplicates, and un-saves back to Lưu", async ({ page }) => {
  test.setTimeout(120_000);
  await page.route("**/api/operations/monitoring**", async (route) => {
    if (route.request().method() !== "GET") await new Promise((r) => setTimeout(r, 1500)); // slow tunnel
    await route.continue();
  });
  await page.goto("/");
  await page.getByLabel("Email", { exact: true }).fill("live@gfl.test");
  await page.getByLabel("Mật khẩu", { exact: true }).fill("b2-live-browser-password");
  await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
  await page.getByRole("button", { name: /Tài khoản:/ }).waitFor();
  await expect
    .poll(
      async () => {
        const status = await (await page.request.get("/api/carriers/status")).json();
        const next = status?.hapagLloyd?.liveQuota?.prices?.nextAllowedAt;
        return !next || Date.parse(next) <= Date.now();
      },
      { timeout: 90_000, intervals: [2_000] },
    )
    .toBe(true);
  await page.getByRole("button", { name: /^Tìm phương án/ }).first().click();
  const form = page.getByRole("region", { name: "Điều kiện tìm kiếm" });
  await pickPort(page.locator("#planner-polCode"), "VNHPH");
  await pickPort(page.locator("#planner-podCode"), "SAJED");
  await page.locator("#planner-containerQuantity").selectOption("1");
  if (!(await page.locator("#planner-cargoGrossWeightKg").isVisible())) await form.getByRole("button", { name: /^Nâng cao/ }).click();
  await page.locator("#planner-cargoGrossWeightKg").fill("20000");
  await page.locator("#planner-etdFrom").fill(new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10));
  await form.getByRole("button", { name: "Tìm phương án", exact: true }).click();
  await page.getByRole("button", { name: /^Chi tiết/ }).first().waitFor({ timeout: 60_000 });
  const button = page.locator("[data-option-id]").first().getByRole("button", { name: /^(Lưu|Bỏ lưu)$/ });
  const activeItineraries = async () =>
    ((await (await page.request.get("/api/operations/monitoring")).json()) as Array<{ state: string; target_kind: string }>).filter(
      (m) => m.state === "ACTIVE" && m.target_kind === "ITINERARY",
    ).length;

  await expect(button).toHaveText("Lưu");
  await button.click();
  await button.click(); // the impatient second click while the server is still answering: it must not flip it back
  await expect(button).toHaveText("Bỏ lưu", { timeout: 500 }); // before the 1.5 s server answer
  await expect.poll(activeItineraries, { timeout: 15_000 }).toBe(1);
  await page.waitForTimeout(2500);
  await expect(button).toHaveText("Bỏ lưu");
  expect(await activeItineraries()).toBe(1);

  await button.click();
  await expect(button).toHaveText("Lưu", { timeout: 500 });
  await expect.poll(activeItineraries, { timeout: 15_000 }).toBe(0);
  await page.waitForTimeout(2500);
  await expect(button).toHaveText("Lưu");
});

// Batch B: the Planner watch carries the search's price request and the user's own settings.
test("Planner watch settings: bell drawer saves interval/alerts with the price request, then edits them in place", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("/");
  await page.getByLabel("Email", { exact: true }).fill("live@gfl.test");
  await page.getByLabel("Mật khẩu", { exact: true }).fill("b2-live-browser-password");
  await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
  await page.getByRole("button", { name: /Tài khoản:/ }).waitFor();
  await expect
    .poll(
      async () => {
        const status = await (await page.request.get("/api/carriers/status")).json();
        const next = status?.hapagLloyd?.liveQuota?.prices?.nextAllowedAt;
        return !next || Date.parse(next) <= Date.now();
      },
      { timeout: 90_000, intervals: [2_000] },
    )
    .toBe(true);
  await page.getByRole("button", { name: /^Tìm phương án/ }).first().click();
  const form = page.getByRole("region", { name: "Điều kiện tìm kiếm" });
  await pickPort(page.locator("#planner-polCode"), "VNHPH");
  await pickPort(page.locator("#planner-podCode"), "SAJED");
  await page.locator("#planner-containerQuantity").selectOption("1");
  if (!(await page.locator("#planner-cargoGrossWeightKg").isVisible())) await form.getByRole("button", { name: /^Nâng cao/ }).click();
  await page.locator("#planner-cargoGrossWeightKg").fill("20000");
  await page.locator("#planner-etdFrom").fill(new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10));
  await form.getByRole("button", { name: "Tìm phương án", exact: true }).click();
  await page.getByRole("button", { name: /^Chi tiết/ }).first().waitFor({ timeout: 60_000 });
  const card = page.locator("[data-option-id]").first();
  const watches = async () =>
    ((await (await page.request.get("/api/operations/monitoring")).json()) as any[]).filter((m) => m.target_kind === "ITINERARY" && m.state === "ACTIVE");
  expect(await watches()).toHaveLength(0);

  await card.getByRole("button", { name: "Cài đặt theo dõi", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Cài đặt theo dõi" });
  await dialog.getByText("Thông tin giám sát và giới hạn nguồn", { exact: true }).click();
  await expect(dialog.getByLabel("Tần suất theo dõi")).toContainText('Tự kiểm tra LIVE (admin cài đặt): đang tắt.');
  await expect(dialog.getByLabel('Giới hạn nguồn dữ liệu')).toContainText('Nguồn giá:');
  await expect(dialog.getByLabel("Thay đổi giá (có giá, tăng, giảm, hết giá, phương án rẻ hơn)")).toBeEnabled(); // cargo is confirmed
  await dialog.getByLabel("Chu kỳ kiểm tra", { exact: true }).selectOption("720");
  await dialog.getByLabel("Ngưỡng báo giá", { exact: true }).fill("3");
  await dialog.getByRole("button", { name: "Theo dõi với cài đặt này", exact: true }).click();
  await expect(card.getByRole("button", { name: /^(Lưu|Bỏ lưu)$/ })).toHaveText("Bỏ lưu");
  await expect.poll(async () => (await watches()).length).toBe(1);
  const [saved] = await watches();
  expect(saved.settings.intervalMinutes).toBe(720);
  expect(saved.settings.priceThresholdPct).toBe(3);
  expect(saved.baseline.request).toMatchObject({ quantity: 1, cargoGrossWeightKg: 20000, productType: "QUICK_QUOTES" });
  expect(saved.price_state).toBeTruthy(); // the user's own price reference (or "no price yet") is recorded at save time

  // Saved: the bell edits the same subscription in place (no second watch).
  await card.getByRole("button", { name: "Cài đặt theo dõi", exact: true }).click();
  await expect(card.getByRole('button',{name:'Cài đặt theo dõi',exact:true}).locator('svg.lucide-bell')).toHaveCount(1);
  await expect(page.getByRole("dialog", { name: "Cài đặt theo dõi" }).getByLabel("Chu kỳ kiểm tra", { exact: true })).toHaveValue("720");
  await page.getByRole("dialog", { name: "Cài đặt theo dõi" }).getByLabel("Chu kỳ kiểm tra", { exact: true }).selectOption("60");
  await page.route(`**/api/operations/monitoring/${saved.id}/subscription`,route=>route.fulfill({status:503,json:{error:'Không lưu được.'}}),{times:1});
  await page.getByRole('dialog',{name:'Cài đặt theo dõi'}).getByRole('button',{name:'Lưu cài đặt',exact:true}).click();
  await expect(page.getByRole('dialog',{name:'Cài đặt theo dõi'}).getByRole('alert')).toBeVisible();
  expect((await watches())[0].settings.intervalMinutes,'failed save must retain stored preferences and the open form').toBe(720);
  await page.getByRole("dialog", { name: "Cài đặt theo dõi" }).getByRole("button", { name: "Lưu cài đặt", exact: true }).click();
  await expect.poll(async () => (await watches())[0]?.settings.intervalMinutes).toBe(60);
  expect(await watches()).toHaveLength(1);
});
