import {mockCopilot,attachCurrentContext} from './copilotMock';
import { pickPort, verifyPortPickerJourney } from "./ports";
/**
 * B2.2 browser journey (MOCK): one option list (Schedules ∪ Prices) on the demo
 * timeline, the complete drawer, "Tạo báo giá" on the option, and Field/FieldRow
 * forms aligned on RFQ, shipping and quotation screens.
 */
import { test, expect, type Page, type TestInfo } from "@playwright/test";
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { openDatabase } from "../backend/db.ts";
import { formatOceanCurrency } from "../shared/intelligence";
import type { DemoFreightRateOffer } from "../shared/types";

async function login(page: Page) {
  await page.goto("/");
  await page.getByLabel("Email", { exact: true }).fill("browser@gfl.test");
  await page.getByLabel("Mật khẩu").fill("B1-browser-test-password");
  await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
  await expect(page.getByRole("button", { name: "Tài khoản: browser@gfl.test", exact: true })).toBeVisible();
}
async function nav(page: Page, label: string) {
  await expect(page.getByRole("banner")).toBeVisible();
  const menu = page.getByRole("button", { name: "Mở menu", exact: true });
  if (await menu.isVisible()) await menu.click();
  await page
    .getByRole("navigation", { name: "Điều hướng chính" })
    .getByRole("button", { name: new RegExp("^" + label) })
    .click();
}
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
const sweep = async (page: Page, info: { project: { name: string }; outputPath: (n: string) => string }, name: string) => {
  const widths = info.project.name === "desktop" ? [1440, 1280, 375] : [page.viewportSize()!.width];
  const original = page.viewportSize()!;
  for (const width of widths) {
    await page.setViewportSize({ width, height: original.height });
    await noOverflow(page, `${name} ${width}`);
    expect(await unnamedControls(page), `${name} ${width}: accessible names`).toEqual([]);
    // The workspace scrolls inside <main>: grow the viewport to capture all of it.
    const extra = await page.evaluate(() => {
      const main = document.querySelector("main");
      return main ? Math.min(6000, Math.max(0, main.scrollHeight - main.clientHeight)) : 0;
    });
    await page.setViewportSize({ width, height: original.height + extra });
    await page.screenshot({ path: info.outputPath(`${name}-${width}.png`), fullPage: true });
  }
  await page.setViewportSize(original);
};
/**
 * Controls of one FieldRow line up: on each visual row their top edges are equal
 * (a wrapping label must never push its control a few pixels down).
 */
const sameRow = async (page: Page, labels: string[]) => {
  const tops = await Promise.all(
    labels.map(async (l) => (await page.getByLabel(l, { exact: true }).boundingBox())!.y),
  );
  for (const a of tops)
    for (const b of tops) {
      const dy = Math.abs(a - b);
      expect(dy < 1.5 || dy > 30, `${labels.join(" / ")}: tops ${tops.join(", ")}`).toBe(true);
    }
};
test("Planner keeps product selection across card, drawer, quotation and adaptive navigation", async ({page}, info) => {
  test.setTimeout(150_000);
  await login(page);
  await nav(page, "Tìm phương án");
  await pickPort(page.getByLabel("Cảng đi (POL)", {exact:true}), "VNHPH");
  await pickPort(page.getByLabel("Cảng đến (POD)", {exact:true}), "DEHAM");
  await page.locator("#planner-containerQuantity").selectOption("2");
  await page.locator("#planner-etdFrom").fill(new Date().toISOString().slice(0, 10));
  const search = page.waitForResponse(response => response.url().endsWith("/api/carriers/search") && response.request().method() === "POST");
  await page.getByRole("region", {name:"Điều kiện tìm kiếm"}).getByRole("button", {name:"Tìm phương án", exact:true}).click();
  const result = await search;
  expect(result.ok()).toBe(true);
  const searchData = await result.json();
  const card = page.locator('[data-option-id="HL-VNHPH-DEHAM-OPT-A"]');
  const spotTile = card.getByTestId("product-price-QUICK_QUOTES_SPOT");
  const qqTile = card.getByTestId("product-price-QUICK_QUOTES");
  const spotId = await spotTile.getAttribute("data-offer-id");
  const qqId = await qqTile.getAttribute("data-offer-id");
  expect(spotId).toBeTruthy();
  expect(qqId).not.toBe(spotId);
  const cardPrices = card.getByRole("radiogroup", {name:"Sản phẩm giá mua"});
  await expect(cardPrices.getByRole("radio", {name:"Quick Quotes", exact:true})).toBeChecked();
  await cardPrices.getByRole("radio", {name:"Quick Quotes", exact:true}).focus();
  await page.keyboard.press("ArrowRight");
  await expect(cardPrices.getByRole("radio", {name:"Spot", exact:true})).toBeChecked();
  await expect(page.getByRole("dialog", {name:"Chi tiết phương án"})).toHaveCount(0);

  const collapse = page.getByRole("button", {name:"Thu gọn thanh điều hướng"});
  const expand = page.getByRole("button", {name:"Mở rộng thanh điều hướng"});
  if (info.project.name === "desktop") {
    const workspace = page.locator("main");
    await card.scrollIntoViewIfNeeded();
    const oldWidth = (await workspace.boundingBox())!.width;
    const scrollBefore = await workspace.evaluate(node => node.scrollTop);
    await collapse.click();
    await expect(expand).toHaveAttribute("aria-expanded", "false");
    expect((await workspace.boundingBox())!.width).toBeGreaterThan(oldWidth + 140);
    expect(await workspace.evaluate(node => node.scrollTop)).toBeGreaterThanOrEqual(scrollBefore - 180);
    await expect(page.getByRole("navigation", {name:"Điều hướng chính"}).getByRole("button", {name:"Tìm phương án", exact:true}))
      .toHaveAttribute("aria-current","page");
    await expect(cardPrices.getByRole("radio", {name:"Spot", exact:true})).toBeChecked();
    await page.getByRole("button", {name:"Mở Trợ lý GFL từ menu điều hướng"}).click();
    const ai = page.getByLabel("Trợ lý GFL", {exact:true});
    await expect(ai).toBeVisible();
    for (const width of [1280, 1440, 1920, 2560, 3840]) {
      await page.setViewportSize({width, height: 1000});
      await card.scrollIntoViewIfNeeded();
      await noOverflow(page, `docked AI at ${width}px`);
      expect(await workspace.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      const columns = await card.locator("..").evaluate(node => getComputedStyle(node).gridTemplateColumns.split(" ").length);
      expect(columns).toBe(width >= 3840 ? 3 : width >= 2560 ? 2 : 1);
      const separated = await page.getByTestId("option-card").evaluateAll(cards => cards.every(card => {
        const overview = card.querySelector('[data-testid="offer-price-overview"]');
        const actions = card.querySelector(".gfl-card-actions");
        return !overview || !actions || overview.getBoundingClientRect().bottom <= actions.getBoundingClientRect().top;
      }));
      expect(separated, `price and actions at ${width}px`).toBe(true);
      if (width === 1440 || width === 2560 || width === 3840) {
        await card.evaluate(node => node.scrollIntoView({block:"start"}));
        await page.screenshot({path: info.outputPath(`planner-${width}.png`)});
      }
      if (width === 1280 || width === 1920) {
        await expand.click();
        await expect(collapse).toHaveAttribute("aria-expanded", "true");
        await noOverflow(page, `expanded navigation + docked AI at ${width}px`);
        expect(await workspace.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
        await expect(cardPrices.getByRole("radio", {name:"Spot", exact:true})).toBeChecked();
        await collapse.click();
      }
    }
    // 1280px at 125% browser zoom leaves a 1024 CSS px workspace before the rails.
    await page.setViewportSize({width:1024, height:800});
    await noOverflow(page, "1280px at 125% equivalent CSS width");
    await page.setViewportSize({width:1440, height:1000});
    await ai.getByRole("button", {name:"Đóng Trợ lý GFL", exact:true}).click();
  } else {
    await expect(collapse).toHaveCount(0);
    const launcher = page.getByRole("banner").getByRole("button", {name:"Mở Trợ lý GFL", exact:true});
    await launcher.click();
    const mobileCopilot = page.getByRole("dialog", {name:"Trợ lý GFL", exact:true});
    await expect(mobileCopilot).toBeVisible();
    await mobileCopilot.getByRole("button", {name:"Đóng Trợ lý GFL", exact:true}).click();
    await expect(launcher).toBeFocused();
    await expect(cardPrices.getByRole("radio", {name:"Spot", exact:true})).toBeChecked();
    await card.evaluate(node => node.scrollIntoView({block:"start"}));
    await noOverflow(page, "Planner mobile");
    await page.screenshot({path: info.outputPath("planner-mobile.png")});
  }

  await card.getByRole("button", {name:"Chi tiết giá", exact:true}).click();
  const drawer = page.getByRole("dialog", {name:"Chi tiết phương án", exact:true});
  const drawerSpot = drawer.getByTestId("product-price-QUICK_QUOTES_SPOT");
  const summary = drawer.getByTestId("drawer-price-summary");
  await expect(drawer.getByRole("radio", {name:"Spot", exact:true})).toBeChecked();
  await expect(summary).toHaveAttribute("data-offer-id", spotId!);
  await drawer.getByTestId("product-price-QUICK_QUOTES").click();
  await expect(summary).toHaveAttribute("data-offer-id", qqId!);
  await expect(summary.getByTestId("drawer-price-source")).toContainText("Quick Quotes");
  await drawerSpot.click();
  await expect(summary).toHaveAttribute("data-offer-id", spotId!);
  await expect(summary.getByTestId("drawer-price-source")).toContainText("Quick Quotes Spot");
  await expect(summary.getByTestId("offer-product-semantics")).toHaveAttribute("title", "Quick Quotes Spot");
  await expect(summary.getByTestId("offer-product-semantics")).toContainText("Giá khóa");
  await page.screenshot({path:info.outputPath("spot-detail.png")});
  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0);
  await expect(cardPrices.getByRole("radio", {name:"Spot", exact:true})).toBeChecked();

  await test.step("Recommendation opens its stated offer without changing the card selection", async () => {
    await page.getByRole("button", {name:"ETA sớm", exact:true}).click();
    const recommendation = page.getByTestId("planner-recommendation");
    await expect(recommendation).toHaveAttribute("data-recommended-option-id", "HL-VNHPH-DEHAM-OPT-A");
    await expect(recommendation).toContainText("Giá theo khuyến nghị · Quick Quotes");
    await recommendation.getByRole("button", {name:"Xem giá & báo khách", exact:true}).click();
    await expect(summary).toHaveAttribute("data-offer-id", qqId!);
    await expect(drawer.getByRole("radio", {name:"Quick Quotes", exact:true})).toBeChecked();
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0);
    await expect(cardPrices.getByRole("radio", {name:"Spot", exact:true})).toBeChecked();
  });

  await test.step("Comparison names, shows and opens the exact selected Spot offer", async () => {
    const unpriced = page.locator('[data-option-id="HL-VNHPH-DEHAM-OPT-C"]');
    for (const option of [card, unpriced]) {
      await option.getByRole("button", {name:"So sánh", exact:true}).click();
    }
    await page.getByRole("button", {name:"So sánh lịch & giá", exact:true}).click();
    const comparison = page.getByRole("dialog", {name:"So sánh phương án", exact:true});
    const products = comparison.getByRole("row", {name:/Sản phẩm báo giá/});
    const prices = comparison.getByRole("row", {name:/Đơn giá/});
    const spotOffer = (searchData.offers as DemoFreightRateOffer[]).find(offer => offer.id === spotId);
    const spotRate = spotOffer?.equipmentRates["40HC"];
    expect(spotRate).toBeDefined();
    await expect(comparison).toContainText("Xếp hạng dùng giá mặc định của Planner.");
    await expect(products.getByText("Quick Quotes Spot", {exact:true})).toBeVisible();
    await expect(prices).toContainText(`${formatOceanCurrency(spotRate!.comparableUnitRate, spotRate!.currency)} / 40HC`);
    await expect(prices).toContainText("Chưa có giá");
    await prices.getByRole("button", {name:/Xem bóc tách phí/}).click();
    await expect(comparison).toHaveCount(0);
    await expect(summary).toHaveAttribute("data-offer-id", spotId!);
    await expect(drawer.getByRole("radio", {name:"Spot", exact:true})).toBeChecked();
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0);
  });

  // The API validates the exact product + offer pair before creating any draft.
  const session = await page.request.get("/api/auth/session").then(r => r.json());
  const customers = await page.request.get("/api/operations/customers").then(r => r.json());
  const headers = {"X-CSRF-Token":session.csrfToken, Origin:"http://127.0.0.1:3100"};
  const rejected = await page.request.post("/api/operations/quotes", {headers,data:{
    searchId:searchData.provenanceId, scheduleId:"HL-VNHPH-DEHAM-OPT-A", customerId:customers[0].id,
    offerSelection:{productType:"QUICK_QUOTES_SPOT", offerId:qqId},
  }});
  expect(rejected.status()).toBe(422);

  await card.getByRole("button", {name:"Tạo báo giá gửi khách", exact:true}).click();
  const quote = page.waitForResponse(response => response.url().endsWith("/api/operations/quotes") && response.request().method() === "POST");
  await card.getByRole("button", {name:"Tạo bản nháp báo giá", exact:true}).click();
  const created = await quote;
  expect(created.status()).toBe(201);
  expect(created.request().postDataJSON().offerSelection).toEqual({productType:"QUICK_QUOTES_SPOT", offerId:spotId});
  const data = await created.json();
  const persisted = await page.request.get(`/api/operations/quotes/${data.id}`).then(r => r.json());
  expect(persisted.evidence.offer).toMatchObject({id:spotId, productType:"QUICK_QUOTES_SPOT"});
  await expect(page.getByRole("heading", {name:"Báo giá khách hàng",exact:true})).toBeVisible();
  if (info.project.name === "desktop") {
    await page.reload();
    await expect(expand).toBeVisible();
    await expand.click();
    await expect(collapse).toBeVisible();
    await nav(page, "Tìm phương án");
    await expect(page.getByRole("heading", {name:"Tìm phương án", level:1})).toBeVisible();
  }
});

test("B2.2: one option list, complete drawer, quote from the option, aligned forms, seeded RFQ and PortPicker journey", async ({ page }, info) => {
  test.setTimeout(240000);
  // One sign-in for the whole journey (login is rate-limited to 30 per 15 min).
  await login(page);
  await test.step("MOCK Planner: one option list on today's timeline, complete drawer and quote from the option", async () => {
  await nav(page, "Tìm phương án");
  await pickPort(page.getByLabel("Cảng đi (POL)", { exact: true }), "VNHPH");
  await pickPort(page.getByLabel("Cảng đến (POD)", { exact: true }), "DEHAM");
  await page.locator("#planner-containerQuantity").selectOption("2");
  // Date-relative demo data: departures from today still give options.
  await page.locator("#planner-etdFrom").fill(new Date().toISOString().slice(0, 10));
  const searched = page.waitForResponse(
    (r) => r.url().endsWith("/api/carriers/search") && r.request().method() === "POST",
  );
  await page.getByRole("region", { name: "Điều kiện tìm kiếm" }).getByRole("button", { name: "Tìm phương án", exact: true }).click();
  expect((await searched).status()).toBe(200);
  const cards = page.getByTestId("option-card");
  await expect(cards.first()).toBeVisible();
  expect(await cards.count()).toBeGreaterThanOrEqual(4);
  const tags = await page.getByTestId("option-source").allTextContents();
  for (const tag of ["Giá + lịch đã đối chiếu", "Hành trình theo báo giá của hãng", "Chưa có giá"])
    expect(tags, tag).toContain(tag);
  await expect(page.getByTestId("unmatched-offers-section")).toHaveCount(0);
  await expect(page.locator("main")).not.toContainText(/Không có phương án|Hãng chưa trả lịch|undefined|NaN/);
  // Prices-only option: vessels and voyages per leg from the offer routing.
  const pricesOnly = page.locator('[data-option-id^="PRICES:"]').first();
  await expect(pricesOnly.getByTestId("option-legs")).toContainText("EXAMPLE VOYAGER AA");
  await expect(pricesOnly.getByTestId("option-legs")).toContainText("412X");
  // QQ + Spot priced on one routing; a Spot refusal on another.
  await expect(page.locator('[data-option-id="HL-VNHPH-DEHAM-OPT-A"]').getByTestId("schedule-product-availability")).toContainText("Spot");
  await sweep(page, info, "b22-planner");

  // Drawer: price provenance, then the itinerary from the offer with leg facts and deadlines.
  await pricesOnly.getByRole("button", { name: "Chi tiết giá", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: "Chi tiết phương án", exact: true });
  await expect(drawer.getByTestId("drawer-option-source")).toHaveText("Hành trình theo báo giá của hãng");
  await expect(drawer.getByTestId("drawer-price-source")).toContainText("Prices API");
  await drawer.getByRole("button", { name: "Hành trình & Cut-off", exact: true }).click();
  await expect(drawer.getByTestId("drawer-itinerary-source")).toContainText("Prices API · offer legs");
  await expect(drawer.getByTestId("drawer-leg-facts").first()).toContainText("IMO");
  await expect(drawer).toContainText("Mốc hạn chót");
  await page.screenshot({ path: info.outputPath("b22-drawer-prices-only.png") });
  await page.keyboard.press("Escape");
  await page.locator('[data-option-id="HL-VNHPH-DEHAM-OPT-A"]').getByRole("button", { name: "Chi tiết giá", exact: true }).click();
  await expect(drawer.getByTestId("drawer-option-source")).toHaveText("Giá + lịch đã đối chiếu");
  await drawer.getByRole("button", { name: "Hành trình & Cut-off", exact: true }).click();
  await expect(drawer.getByTestId("drawer-itinerary-source")).toContainText("Schedules API");
  await page.screenshot({ path: info.outputPath("b22-drawer-matched.png") });
  await page.keyboard.press("Escape");

  // A Schedules-only option cannot be quoted until priced.
  const unpriced = page.locator('[data-option-id="HL-VNHPH-DEHAM-OPT-C"]');
  await expect(unpriced.getByTestId("option-source")).toHaveText("Chưa có giá");
  await expect(unpriced.getByRole("button", { name: "Tạo báo giá gửi khách", exact: true })).toHaveCount(0);

  // "Tạo báo giá" on the option: no linked RFQ → compact customer picker.
  await pricesOnly.getByRole("button", { name: "Tạo báo giá gửi khách", exact: true }).click();
  await expect(pricesOnly.getByLabel("Khách hàng báo giá", { exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("b22-quote-picker.png") });
  await pricesOnly.getByRole("button", { name: "Tạo bản nháp báo giá", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Báo giá khách hàng", exact: true })).toBeVisible();
  await expect(page.getByTestId("quote-total")).toBeVisible();
  await expect(page.locator("main")).toContainText("EXAMPLE VOYAGER AA");
  await sweep(page, info, "b22-quotation");
  });
  await test.step("Field/FieldRow: RFQ, shipping and monitoring forms keep labels on one baseline", async () => {
  const rows = await page.request.get("/api/operations/requests").then((r) => r.json());
  const rfq = rows.find((r: any) => r.fixtureOrigin?.endsWith("REQ-2026-104"));
  await page.goto("/#request=" + rfq.id);
  await expect(page.getByRole("button", { name: "Xác nhận & mở Planner", exact: true })).toBeVisible();
  const analyse = page.getByRole("button", { name: "Phân tích yêu cầu", exact: true });
  // Existing imported RFQs keep their reviewed data until explicit re-analysis.
  await expect(analyse).toBeVisible();
  await expect(page.getByLabel("Ngày hàng sẵn sàng (CRD)", { exact: true })).toBeVisible();
  if (info.project.name === "desktop") {
    await sameRow(page, ["Ngày hàng sẵn sàng (CRD)", "ETD dự kiến từ", "ETD đến ngày", "ETA muộn nhất"]);
    await sameRow(page, ["Loại container", "Số lượng container"]);
  }
  await page.getByLabel("Ngày hàng sẵn sàng (CRD)", { exact: true }).scrollIntoViewIfNeeded();
  await sweep(page, info, "b22-rfq-form");

  await nav(page, "Booking & lô hàng");
  await page.getByText("Ghi nhận lô hàng mới", { exact: true }).click();
  if (info.project.name === "desktop") await sameRow(page, ["Mã lô hàng", "Mã booking đã có"]);
  await sweep(page, info, "b22-shipping-form");
  });
  await test.step("seeded TEST RFQ → Planner → priced draft quotation on the same demo timeline", async () => {
  // A fresh, untouched copy of the canonical seeded RFQ (disposable TEST database):
  // reruns never depend on whether an earlier journey already saved the seeded rows.
  const seed = JSON.parse(await fs.readFile(new URL("../seed-data/gfl-demo-v1.json", import.meta.url), "utf8"));
  const source = seed.rfqs.find((r: any) => r.id === "REQ-2026-107");
  const origin = `smart-requests:rfq:REQ-2026-107-E2E-${randomUUID().slice(0, 8)}`;
  const pool = openDatabase(process.env.TEST_DATABASE_URL!);
  try {
    const customer = (
      await pool.query("SELECT customer_id FROM gfl_rfqs WHERE fixture_origin LIKE '%:rfq:REQ-2026-107' LIMIT 1")
    ).rows[0].customer_id;
    await pool.query(
      "INSERT INTO gfl_rfqs(id,customer_id,subject,original_text,status,extracted,data_kind,fixture_origin) VALUES($1,$2,$3,$4,'SAVED',$5,'TEST',$6)",
      [randomUUID(), customer, source.subject, source.emailBody, source.extracted, origin],
    );
  } finally {
    await pool.end();
  }
  const rows = await page.request.get("/api/operations/requests").then((r) => r.json());
  const rfq = rows.find((r: any) => r.fixtureOrigin === origin);
  expect(rfq.demoShiftDays, "shown on the demo timeline").toBeGreaterThan(0);
  expect(rfq.emailBody).toBe(source.emailBody);
  expect(rfq.extracted.etdFrom > source.extracted.etdFrom).toBe(true);
  await page.goto("/#request=" + rfq.id);
  await page.reload(); // the RFQ list was loaded before this row existed
  await expect(page.getByTestId("rfq-demo-timeline")).toContainText(`+${rfq.demoShiftDays} ngày`);
  await page.getByRole("button", { name: "Xác nhận & mở Planner", exact: true }).click();
  await expect(page.getByText("Có thay đổi chưa lưu", { exact: false })).toHaveCount(0);
  const searched = page.waitForResponse(
    (r) => r.url().endsWith("/api/carriers/search") && r.request().method() === "POST",
  );
  await page.getByRole("button", { name: /Tìm phương án/ }).last().click();
  const result = await (await searched).json();
  expect(result.schedules.length).toBeGreaterThan(0);
  await expect(page.locator("main")).not.toContainText(/Không có phương án|Hãng chưa trả lịch/);
  // Customer comes from the linked RFQ: the option creates the draft directly.
  await page.getByRole("button", { name: "Tạo báo giá gửi khách", exact: true }).first().click();
  await expect(page.getByRole("heading", { name: "Báo giá khách hàng", exact: true })).toBeVisible();
  await expect(page.getByTestId("quote-total")).toBeVisible();
  await expect(page.getByRole("link", { name: /Yêu cầu nguồn phiên bản/ })).toBeVisible();
  });
  await verifyPortPickerJourney(page,info);
});

test("open Planner stops ranking an expired price without another search", async ({
  page,
}, info) => {
  test.setTimeout(120000);
  const now = Date.now();
  await page.clock.install({ time: now });
  let requests = 0;
  await page.route("**/api/carriers/search", async (route) => {
    requests++;
    const response = await route.fetch();
    const data = await response.json();
    for (const offer of data.offers || []) {
      const target = offer.scheduleId === "HL-VNHPH-DEHAM-OPT-A";
      offer.receiptTypeAtOrigin = "CY";
      offer.deliveryTypeAtDestination = "CY";
      offer.commodityGroup = "SYNTHETIC";
      offer.commodityTypeGroupNumber = 1;
      offer.cargoGrossWeightKg = 10000;
      offer.cargoGrossWeightUnit = "KG";
      offer.dangerousGoods = undefined;
      offer.isOriginLocationExchangedWithTwinCity = false;
      offer.isDestinationLocationExchangedWithTwinCity = false;
      offer.offerValidTo = new Date(
        now + (target ? 120_000 : 86_400_000),
      ).toISOString();
      for (const breakdown of Object.values(offer.equipmentRates) as any[]) {
        breakdown.comparableUnitRate = target ? 100 : 9000;
        breakdown.oceanFreight = target ? 100 : 9000;
        breakdown.charges = [
          {
            code: "SEA",
            name: "Synthetic ocean freight",
            category: "OCEAN_FREIGHT",
            amount: target ? 100 : 9000,
            currency: breakdown.currency || offer.currency,
            basis: "PER_CONTAINER",
            includedInComparableTotal: true,
          },
        ];
        for (const charge of breakdown.charges || [])
          if (charge.category === "OCEAN_FREIGHT")
            charge.amount = target ? 100 : 9000;
      }
    }
    await route.fulfill({ response, json: data });
  });
  await login(page);
  await nav(page, "Tìm phương án");
  await pickPort(page.locator("#planner-polCode"), "VNHPH");
  await pickPort(page.locator("#planner-podCode"), "DEHAM");
  await page.locator("#planner-containerQuantity").selectOption("2");
  await page
    .locator("#planner-etdFrom")
    .fill(new Date(now).toISOString().slice(0, 10));
  const searched = page.waitForResponse(
    (r) =>
      r.url().endsWith("/api/carriers/search") &&
      r.request().method() === "POST" &&
      r.request().postDataJSON().livePolicy === "CACHE_FIRST",
  );
  await page
    .getByRole("region", { name: "Điều kiện tìm kiếm" })
    .getByRole("button", { name: "Tìm phương án", exact: true })
    .click();
  await searched;
  await page.getByRole("button", { name: "Giá tốt nhất", exact: true }).click();
  const cards = page.getByTestId("option-card");
  const target = page.locator('[data-option-id="HL-VNHPH-DEHAM-OPT-A"]');
  await expect(cards.first()).toHaveAttribute(
    "data-option-id",
    "HL-VNHPH-DEHAM-OPT-A",
  );
  const recommendation = page.getByTestId("planner-recommendation");
  await expect(recommendation).toHaveAttribute(
    "data-recommended-option-id",
    "HL-VNHPH-DEHAM-OPT-A",
  );
  const before = requests;
  await page.clock.fastForward(121_000);
  await expect(cards.first()).not.toHaveAttribute(
    "data-option-id",
    "HL-VNHPH-DEHAM-OPT-A",
  );
  await expect(recommendation).not.toHaveAttribute(
    "data-recommended-option-id",
    "HL-VNHPH-DEHAM-OPT-A",
  );
  await expect(target).toContainText(/Giá đã hết hạn|Giá lịch sử/);
  await expect(
    target.getByTestId("product-price-QUICK_QUOTES"),
  ).toHaveAttribute("data-expired", "true");
  await expect(
    target.getByRole("button", { name: "Tạo báo giá gửi khách", exact: true }),
  ).toHaveCount(0);
  expect(requests).toBe(before);
  await sweep(page, info, "b22-expired-open-planner");
  await page.unroute("**/api/carriers/search");
  await verifyDecisionConsistency(page, info);
});

async function verifyDecisionConsistency(page: Page, info: TestInfo) {
  const { commercialDecisionFixture } =
    await import("../tests/fixtures/core.ts");
  const f = commercialDecisionFixture(Date.now());
  // More than eight results: controls and recommendations still use the complete set.
  for (let i = 0; i < 3; i++) {
    const alternative = {
      ...f.schedules[1],
      id: `DECISION-ALTERNATIVE-${i}`,
      motherVessel: `ALTERNATIVE EXPRESS ${i + 1}`,
      eta: "",
      transitDays: 0,
    };
    f.schedules.push(alternative);
    f.offers.push({
      ...f.offers[1],
      id: `ALTERNATIVE-PRICE-${i}`,
      scheduleId: alternative.id,
    });
  }
  let incompatible = false;
  let calls = 0;
  await page.route("**/api/carriers/search", async (route) => {
    calls++;
    const response = await route.fetch();
    const data = await response.json();
    const offers = structuredClone(f.offers);
    if (incompatible)
      offers[0].equipmentRates["40HC"]!.charges.push({
        ...offers[0].equipmentRates["40HC"]!.charges[0],
        code: "THC",
      });
    await route.fulfill({
      response,
      json: {
        ...data,
        schedules: f.schedules,
        offers,
        scheduleDiagnostics: (data.scheduleDiagnostics || []).map((d: any) => ({
          ...d,
          items: f.schedules.filter((s) => s.carrierCode === d.carrierCode),
        })),
        rateDiagnostics: (data.rateDiagnostics || []).map((d: any) => ({
          ...d,
          items: offers.filter((o) => o.carrierCode === d.carrierCode),
          offerAvailability: [],
        })),
      },
    });
  });
  await nav(page, "Tìm phương án");
  await pickPort(page.locator("#planner-polCode"), f.filters.polCode);
  await pickPort(page.locator("#planner-podCode"), f.filters.podCode);
  await page.locator("#planner-containerQuantity").selectOption("2");
  const form = page.getByRole("region", { name: "Điều kiện tìm kiếm" });
  await form.getByRole("button", { name: /^Nâng cao/ }).click();
  await page
    .getByLabel("Chuyển tải tối đa", { exact: true })
    .selectOption("99");
  await page.locator("#planner-etdFrom").fill(f.filters.etdFrom!);
  const search = page.waitForResponse(
    (r) =>
      r.url().endsWith("/api/carriers/search") &&
      r.request().method() === "POST" &&
      r.request().postDataJSON().livePolicy === "CACHE_FIRST",
  );
  await form
    .getByRole("button", { name: "Tìm phương án", exact: true })
    .click();
  await search;
  const winners = [
    ["Giá tốt nhất", "COST"],
    ["Cân bằng giá & ETA", "BALANCE"],
    ["ETA sớm", "ETA"],
    ["Transit ngắn", "TRANSIT"],
    ["Ít chuyển tải", "TRANSFERS"],
    ["ETD sớm", "DEPARTURE"],
  ];
  const before = calls;
  for (const [label, winner] of winners) {
    await page.getByRole("button", { name: label, exact: true }).click();
    await expect(page.getByTestId("option-card").first()).toHaveAttribute(
      "data-option-id",
      `DECISION-${winner}`,
    );
    await expect(page.getByTestId("planner-recommendation")).toHaveAttribute(
      "data-recommended-option-id",
      `DECISION-${winner}`,
    );
  }
  expect(calls).toBe(before);
  await page
    .getByRole("button", { name: "Cân bằng giá & ETA", exact: true })
    .click();
  await expect(page.getByTestId("option-card")).toHaveCount(9);
  const unknownCard = page.locator('[data-option-id="DECISION-ALTERNATIVE-0"]');
  await expect(unknownCard).toContainText("Chưa có thời gian vận chuyển");
  await expect(unknownCard).not.toContainText("0 ngày");
  await sweep(page, info, "b22-priority-balance");
  for (const id of ["BALANCE", "COST", "ETA"])
    await page
      .locator(`[data-option-id="DECISION-${id}"]`)
      .getByRole("button", { name: "So sánh", exact: true })
      .click();
  await page
    .getByRole("button", { name: "So sánh lịch & giá", exact: true })
    .click();
  const comparison = page.getByRole("dialog", {
    name: "So sánh phương án",
    exact: true,
  });
  await expect(comparison).toContainText(
    "BALANCE EXPRESS cân bằng tốt nhất theo 55% thời gian đến và 45% giá",
  );
  await expect(comparison).toContainText("tiết kiệm $2,000 USD/40HC");
  await expect(comparison).not.toContainText("Đúng hạn yêu cầu");
  await expect(comparison).not.toContainText("Trễ hạn yêu cầu");
  await noOverflow(page, "compatible comparison");
  await page.screenshot({
    path: info.outputPath("b22-compatible-comparison.png"),
  });
  await page.keyboard.press("Escape");
  // A fresh explicit search can return an incompatible partial scope; every price stays visible.
  incompatible = true;
  const updated = page.waitForResponse(
    (r) =>
      r.url().endsWith("/api/carriers/search") &&
      r.request().method() === "POST",
  );
  await form
    .getByRole("button", { name: "Tìm phương án", exact: true })
    .click();
  await updated;
  await expect(page.getByTestId("price-comparison-limitation")).toContainText(
    "Khác phạm vi phí",
  );
  await expect(page.getByTestId("option-card").first()).toHaveAttribute(
    "data-option-id",
    "DECISION-ETA",
  );
  await expect(page.getByTestId("planner-recommendation")).toHaveAttribute(
    "data-recommended-option-id",
    "DECISION-ETA",
  );
  await sweep(page, info, "b22-incompatible-fees");
  await page
    .getByRole("button", { name: "So sánh lịch & giá", exact: true })
    .click();
  await expect(comparison).toContainText("Khác phạm vi phí");
  await expect(comparison).not.toContainText("tiết kiệm $");
  await noOverflow(page, "incompatible comparison");
  await page.screenshot({
    path: info.outputPath("b22-incompatible-comparison.png"),
  });
  await page.keyboard.press("Escape");
  // Changing Planner display priority preserves the same saved-search conversation.
  // The pending reply keeps its original request context without being silently dropped.
  let release!:()=>void,releaseCargo!:()=>void;
  const held=new Promise<void>(r=>release=r),cargoHeld=new Promise<void>(r=>releaseCargo=r);
  let modelPriority='',mode:'held'|'sort'|'cargo'|'fresh'='held';
  const chatMock=await mockCopilot(page,async()=>{
    if(mode==='held'){await held;return {replyText:'Khuyến nghị cũ của dữ liệu kiểm thử',uiActionType:'NONE'};}
    if(mode==='cargo'){await cargoHeld;return {replyText:'Giá cũ trước khi đổi hàng',uiActionType:'FILTER_BUDGET',budgetLimitUsd:1};}
    return {replyText:mode==='fresh'?'Cần tra cứu lại theo hàng mới.':'Đã đổi ưu tiên hiển thị.',uiActionType:mode==='fresh'?'NONE':'SORT_SCHEDULES',sortPriority:modelPriority};
  });
  await page.getByRole('button',{name:'Mở Trợ lý GFL',exact:true}).click();await attachCurrentContext(page);
  const input=page.getByPlaceholder('Hỏi về lô hàng, hoặc hỏi bất kỳ vấn đề XNK, Incoterms, soạn email...');
  await input.fill('Đề xuất theo ưu tiên hiện tại');await page.getByRole('button',{name:'Gửi tin nhắn',exact:true}).click();
  await expect.poll(()=>chatMock.requests.length).toBe(1);expect(chatMock.requests[0].plannerPriority).toBe('BEST_BALANCE');
  await page.getByRole('button',{name:'Đóng Trợ lý GFL',exact:true}).click();await page.getByRole('button',{name:'ETA sớm',exact:true}).click();release();
  await page.getByRole('button',{name:'Mở Trợ lý GFL',exact:true}).click();await expect(page.getByText('Khuyến nghị cũ của dữ liệu kiểm thử',{exact:true})).toBeVisible();
  mode='sort';
  const priorities=['LOWEST_PRICE','BEST_BALANCE','EARLIEST_ETA','SHORTEST_TRANSIT','FEWEST_TRANSSHIPMENTS','EARLIEST_ETD'];
  const noSearchBefore=calls;
  for(let i=0;i<priorities.length;i++){
    modelPriority=priorities[i];await input.fill('Đổi ưu tiên hiển thị');await page.getByRole('button',{name:'Gửi tin nhắn',exact:true}).click();
    await expect.poll(()=>chatMock.requests.length).toBe(i+2);
    await expect(page.getByText('Đã đổi ưu tiên hiển thị.',{exact:true})).toHaveCount(i+1);
    await page.getByRole('button',{name:'Áp dụng hiển thị Planner'}).last().click();
    await expect(page.getByTestId('option-card').first()).toHaveAttribute('data-option-id',`DECISION-${incompatible&&[0,1].includes(i)?'ETA':winners[i][1]}`);
  }
  expect(calls).toBe(noSearchBefore);
  modelPriority='FORGED';await input.fill('Tiêu chí không hợp lệ');await page.getByRole('button',{name:'Gửi tin nhắn',exact:true}).click();
  await expect(page.getByText('Đã đổi ưu tiên hiển thị.',{exact:true})).toHaveCount(7);await page.getByRole('button',{name:'Áp dụng hiển thị Planner'}).last().click();
  await expect(page.getByTestId('option-card').first()).toHaveAttribute('data-option-id','DECISION-DEPARTURE');
  mode='cargo';await input.fill('Đề xuất theo hàng hiện tại');await page.getByRole('button',{name:'Gửi tin nhắn',exact:true}).click();
  await expect.poll(()=>chatMock.requests.length).toBe(9);expect(chatMock.requests.at(-1).plannerSelection.polCode).toBe(f.filters.polCode);
  await page.getByRole('button',{name:'Đóng Trợ lý GFL',exact:true}).click();await page.locator('#planner-containerQuantity').selectOption('3');releaseCargo();
  await page.getByRole('button',{name:'Mở Trợ lý GFL',exact:true}).click();await expect(page.getByText('Giá cũ trước khi đổi hàng',{exact:true})).toBeVisible();
  // The old conversation stays visible; its display actions cannot apply to changed cargo/source.
  await expect(page.getByRole('button',{name:'Áp dụng hiển thị Planner'})).toHaveCount(0);await expect(page.getByTestId('option-card')).toHaveCount(9);
  await page.getByRole('button',{name:'Đóng Trợ lý GFL',exact:true}).click();
  await page.unroute("**/api/carriers/search");
  let releaseSearch!: () => void;
  const searchHeld=new Promise<void>(resolve=>releaseSearch=resolve);
  await page.route("**/api/carriers/search",async route=>{
    if (route.request().postDataJSON().filters.containerQuantity !== 3) {
      await route.fulfill({json:{schedules:[],offers:[]}});
      return;
    }
    await searchHeld;
    await route.fulfill({json:{schedules:f.schedules,offers:f.offers,provenanceId:"STALE-SEARCH"}}).catch(()=>{});
  });
  const oldSearch=page.waitForRequest(r=>r.url().endsWith("/api/carriers/search"));
  await form.getByRole("button", {name:"Tìm phương án",exact:true}).click();
  const staleRequest=await oldSearch;
  await page.locator("#planner-containerQuantity").selectOption("4");
  // Release the intercepted response before waiting for cancellation/completion:
  // Chromium may defer its requestfailed event while the route is intercepted.
  releaseSearch();
  await staleRequest.response();
  mode='fresh';
  await page.getByRole('button',{name:'Mở Trợ lý GFL',exact:true}).click();
  await page.getByRole('button',{name:'Hội thoại mới',exact:true}).click();await input.fill('Dữ liệu hiện tại?');
  await page.getByRole('button',{name:'Gửi tin nhắn',exact:true}).click();
  await expect(page.getByText('Cần tra cứu lại theo hàng mới.',{exact:true})).toBeVisible();
  expect(chatMock.requests.at(-1).context.searchId).toBeUndefined();

  await page.getByRole("button", {name:"Đóng Trợ lý GFL",exact:true}).click();
  await page.unroute("**/api/carriers/search");
  const unknown={...f.schedules[0],id:"UNKNOWN-ARRIVAL",eta:"Not provided"};
  const known=f.schedules[1];
  await page.route("**/api/carriers/search",async route=>route.fulfill({json:{schedules:[unknown,known],offers:[]}}));
  await page.locator("#planner-latestEta").fill(known.eta.slice(0,10));
  const etaSearch=page.waitForResponse(r=>r.url().endsWith("/api/carriers/search"));
  await form.getByRole("button", {name:"Tìm phương án",exact:true}).click();
  await etaSearch;
  const missingArrivalCard=page.locator('[data-option-id="UNKNOWN-ARRIVAL"]');
  await expect(missingArrivalCard).toBeVisible();
  await expect(missingArrivalCard).not.toContainText(/Trễ hạn|Đúng hạn/);
  const clearComparison=page.getByRole("button",{name:"Bỏ chọn",exact:true});
  if(await clearComparison.isVisible()) await clearComparison.click();
  await sweep(page,info,"b22-unknown-eta-deadline");
  for(const id of [unknown.id,known.id]) await page.locator(`[data-option-id="${id}"]`).getByRole("button",{name:"So sánh",exact:true}).click();
  await page.getByRole("button",{name:"So sánh lịch & giá",exact:true}).click();
  await expect(comparison).toContainText("Chưa có ETA để đối chiếu");
  await expect(comparison).toContainText("Đúng hạn yêu cầu");
  await expect(comparison).not.toContainText("Trễ hạn yêu cầu");
  await noOverflow(page,"unknown ETA comparison");
  await page.screenshot({path:info.outputPath("b22-unknown-eta-comparison.png")});

}
