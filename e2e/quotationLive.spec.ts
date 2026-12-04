/**
 * Staff confirmation flow for Hapag-Lloyd quotation creation on the stubbed-LIVE harness
 * (e2e/quotationLiveServer.ts). The carrier is a loopback stub that records every POST
 * /quotations, so each journey asserts exactly what was (not) sent.
 */
import { test, expect, type Page } from "@playwright/test";
import { pickPort } from "./ports";

const stub = async (page: Page) => (await page.request.get("/__stub/state")).json();
const scenario = (page: Page, value: string) =>
  page.request.post("/__stub/scenario", { data: { scenario: value } });
const elapseGap = (page: Page) => page.request.post("/__stub/elapse-gap");

/** Log in, run one explicit LIVE search (fresh offers every time) and return the planner. */
/** `weightKg` differs per journey so each search is a new request (no cache hit) with new offers. */
async function search(page: Page, weightKg: number) {
  await page.goto("/");
  await page.getByLabel("Email", { exact: true }).fill("quotation@gfl.test");
  await page.getByLabel("Mật khẩu", { exact: true }).fill("quotation-browser-password");
  await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
  await page.getByRole("button", { name: /Tài khoản:/ }).waitFor();
  await elapseGap(page);
  // Phone layout keeps the navigation behind the menu button.
  const menu = page.getByRole("button", { name: "Mở menu", exact: true });
  if (await menu.isVisible()) await menu.click();
  await page
    .getByRole("navigation", { name: "Điều hướng chính" })
    .getByRole("button", { name: /^Tìm phương án/ })
    .first()
    .click();
  const form = page.getByRole("region", { name: "Điều kiện tìm kiếm" });
  await expect(form).toBeVisible();
  await pickPort(page.locator("#planner-polCode"), "VNHPH");
  await pickPort(page.locator("#planner-podCode"), "DEHAM");
  await page.locator("#planner-containerQuantity").selectOption("1");
  if (!(await page.locator("#planner-cargoGrossWeightKg").isVisible()))
    await form.getByRole("button", { name: /^Nâng cao/ }).click();
  await page.locator("#planner-cargoGrossWeightKg").fill(String(weightKg));
  await page
    .locator("#planner-etdFrom")
    .fill(new Date(Date.now() + 6 * 86_400_000).toISOString().slice(0, 10));
  const before = (await stub(page)).prices;
  await form.getByRole("button", { name: "Tìm phương án", exact: true }).click();
  await expect.poll(async () => (await stub(page)).prices).toBe(before + 1);
  await expect(page.locator("[data-option-id]").first()).toBeVisible();
}

const quickQuotesDrawer = async (page: Page) => {
  await page
    .locator('[data-option-id]:not([data-option-id^="PRICES:"])')
    .getByRole("button", { name: "Chi tiết giá", exact: true })
    .first()
    .click();
  const drawer = page.getByRole("dialog", { name: "Chi tiết phương án" });
  await expect(drawer.getByTestId("carrier-quotation-panel")).toBeVisible();
  return drawer;
};
const review = async (page: Page, email?: string) => {
  const drawer = page.getByRole("dialog", { name: "Chi tiết phương án" });
  await drawer.getByRole("button", { name: "Yêu cầu Quotation chính thức tại hãng", exact: true }).click();
  if (email) await drawer.getByLabel("Email nhận bản sao", { exact: true }).fill(email);
  await drawer.getByRole("button", { name: "Tiếp tục: xem lại thông tin", exact: true }).click();
  await expect(drawer.getByTestId("quotation-review")).toBeVisible();
  return drawer;
};
const CONFIRM = "Xác nhận tạo Quotation LIVE tại Hapag-Lloyd";

test.beforeEach(async ({ page }) => {
  await page.request.post("/__stub/reset");
});

test("Quick Quotes Spot offers offer no quotation action", async ({ page }, info) => {
  await search(page, 21000 + (info.project.name === "mobile" ? 500 : 0));
  await page
    .locator('[data-option-id^="PRICES:"]')
    .getByRole("button", { name: "Chi tiết giá", exact: true })
    .first()
    .click();
  const drawer = page.getByRole("dialog", { name: "Chi tiết phương án" });
  await expect(drawer.getByTestId("carrier-quotation-panel")).toContainText("chưa hỗ trợ chuyển thành Quotation hãng");
  await expect(drawer.getByRole("button", { name: "Yêu cầu Quotation chính thức tại hãng", exact: true })).toHaveCount(0);
  expect((await stub(page)).quotations).toHaveLength(0);
});

test("review shows business details, hides technical account and offer identity, and records requested PDF email; nothing is sent until the labelled confirmation", async ({ page }, info) => {
  await search(page, 22000 + (info.project.name === "mobile" ? 500 : 0));
  const drawer = await quickQuotesDrawer(page);
  await expect(drawer.getByText("Nguồn LIVE")).toBeVisible();
  await drawer.getByRole("button", { name: "Yêu cầu Quotation chính thức tại hãng", exact: true }).click();
  // The step-1 form has no customer-account field: the account is server-owned.
  await expect(drawer.getByText(/Email tài khoản khách hàng/)).toHaveCount(0);
  await drawer.getByLabel("Email nhận bản sao", { exact: true }).fill("fixture-contact-10@example.test");
  await drawer.getByRole("button", { name: "Tiếp tục: xem lại thông tin", exact: true }).click();
  await expect(drawer).not.toContainText("SYNTHETIC-B2-QQ-");
  await expect(drawer).not.toContainText("synthetic-account@example.invalid");
  await expect(drawer.getByTestId("review-offer")).toContainText("VNHPH → DEHAM");
  await expect(drawer.getByTestId("review-product")).toContainText("Quick Quotes");
  await expect(drawer.getByTestId("review-account")).toHaveCount(0);
  await expect(drawer.getByTestId("review-email")).toContainText("fixture-contact-10@example.test");
  await expect(drawer.getByTestId("quotation-review")).toContainText("yêu cầu Quotation LIVE");
  await expect(drawer.getByRole("button", { name: CONFIRM, exact: true })).toBeVisible();
  await drawer.getByTestId("quotation-review").scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("quotation-review.png") });
  // Reviewing, going back and cancelling never reach the carrier.
  await drawer.getByRole("button", { name: "Quay lại chỉnh sửa", exact: true }).click();
  await drawer.getByRole("button", { name: "Hủy", exact: true }).click();
  await expect(drawer.getByRole("button", { name: "Yêu cầu Quotation chính thức tại hãng", exact: true })).toBeVisible();
  expect((await stub(page)).quotations).toHaveLength(0);
});

test("success: a quotation is created and shown; a repeat is warned about but allowed", async ({ page }, info) => {
  await search(page, 23000 + (info.project.name === "mobile" ? 500 : 0));
  const drawer = await quickQuotesDrawer(page);
  await review(page, "fixture-contact-10@example.test");
  await elapseGap(page);
  const confirmation = page.waitForResponse((r) => r.url().endsWith("/api/carriers/quotations/confirm"));
  // A double click still sends once.
  await drawer.getByRole("button", { name: CONFIRM, exact: true }).dblclick();
  const answered = await confirmation;
  expect(answered.status()).toBe(201);
  expect(Object.keys(answered.request().postDataJSON())).toEqual(["confirmationId"]);
  const created = drawer.getByTestId("quotation-created");
  await expect(created.getByTestId("quotation-number")).toHaveText(/^#QSYN\d{4}$/);
  await expect(created.getByTestId("quotation-validity")).toContainText("Hiệu lực");
  await expect(created).toContainText("Hapag-Lloyd đã xác nhận Quotation (LIVE)");
  await expect(created).toContainText("Không suy ra tổng all-in");
  await expect(created).toContainText("Chưa có xác nhận giao email");
  await expect(created).toContainText("chưa tạo booking");
  const state = await stub(page);
  expect(state.quotations).toHaveLength(1);
  expect(state.quotations[0]).toMatchObject({
    customerIdentifier: "synthetic-account@example.invalid",
    receivingEmail: "fixture-contact-10@example.test",
  });
  expect(Object.keys(state.quotations[0]).sort()).toEqual(["customerIdentifier", "offerId", "receivingEmail"]);
  // Re-reviewing the same offer warns about the earlier quotation but does not forbid another one.
  await drawer.getByLabel("Đóng", { exact: true }).click();
  const again = await quickQuotesDrawer(page);
  await expect(again.getByTestId("quotation-number")).toHaveText("#QSYN0001");
  expect((await stub(page)).quotations).toHaveLength(1);
  await again.getByRole("button", { name: "Tạo thêm Quotation", exact: true }).click();
  await again.getByRole("button", { name: "Tiếp tục: xem lại thông tin", exact: true }).click();
  const warning = again.getByTestId("review-previous-warning");
  await expect(warning).toContainText("Đã có lần yêu cầu Quotation cho Offer này");
  await expect(warning).toContainText("QSYN0001");
  expect((await stub(page)).quotations).toHaveLength(1);
  await elapseGap(page);
  await again.getByRole("button", { name: CONFIRM, exact: true }).click();
  await expect(again.getByTestId("quotation-number")).toHaveText("#QSYN0002");
  expect((await stub(page)).quotations).toHaveLength(2);
});

test("rejection: nothing is created, the reason is shown and a corrected review can be sent", async ({ page }, info) => {
  await search(page, 24000 + (info.project.name === "mobile" ? 500 : 0));
  const drawer = await quickQuotesDrawer(page);
  await review(page);
  await elapseGap(page);
  await scenario(page, "business409");
  await drawer.getByRole("button", { name: CONFIRM, exact: true }).click();
  const rejected = drawer.getByTestId("quotation-rejected");
  await expect(rejected).toContainText("Quotation chưa được tạo");
  await expect(rejected).toContainText("xem lại thông tin trước khi gửi yêu cầu khác");
  expect((await stub(page)).quotations).toHaveLength(1);
  await expect(drawer.getByTestId("quotation-created")).toHaveCount(0);
  // The same single-use review cannot be replayed; a fresh review works.
  await scenario(page, "created");
  await drawer.getByRole("button", { name: "Tiếp tục: xem lại thông tin", exact: true }).click();
  await expect(drawer.getByTestId("quotation-review")).toBeVisible();
  await elapseGap(page);
  await drawer.getByRole("button", { name: CONFIRM, exact: true }).click();
  await expect(drawer.getByTestId("quotation-number")).toHaveText(/^#QSYN\d{4}$/);
  expect((await stub(page)).quotations).toHaveLength(2);
});

test("uncertain outcome: explained and never retried automatically", async ({ page }, info) => {
  await search(page, 25000 + (info.project.name === "mobile" ? 500 : 0));
  const drawer = await quickQuotesDrawer(page);
  await review(page);
  await elapseGap(page);
  await scenario(page, "drop");
  await drawer.getByRole("button", { name: CONFIRM, exact: true }).click();
  const unknown = drawer.getByTestId("quotation-unknown");
  await expect(unknown).toContainText("Chưa xác định kết quả · không tự gửi lại");
  await expect(unknown).toContainText("Đối soát với hãng trước");
  await expect(drawer.getByRole("button", { name: CONFIRM, exact: true })).toHaveCount(0);
  await expect(drawer.getByRole("button", { name: "Yêu cầu Quotation chính thức tại hãng", exact: true })).toHaveCount(0);
  await page.waitForTimeout(1500);
  expect((await stub(page)).quotations).toHaveLength(1);
  // Nothing is retried; the user may later review again and is warned about the uncertain attempt.
  await scenario(page, "created");
  const newRequest = drawer.getByRole("button", { name: "Chuẩn bị yêu cầu mới", exact: true });
  await newRequest.click();
  await drawer.getByRole("button", { name: "Hủy", exact: true }).click();
  await expect(unknown).toBeVisible();
  await drawer.getByLabel("Đóng", { exact: true }).click();
  await quickQuotesDrawer(page);
  await expect(drawer.getByTestId("quotation-saved-status")).toContainText("Chưa rõ kết quả");
  await expect(drawer.getByText("Đối soát với hãng trước khi gửi yêu cầu mới.", { exact: false })).toBeVisible();
  await expect(drawer.getByRole("button", { name: /Đã đối soát/ })).toHaveCount(0);
  await newRequest.click();
  await drawer.getByRole("button", { name: "Tiếp tục: xem lại thông tin", exact: true }).click();
  await expect(drawer.getByTestId("review-previous-warning")).toContainText("Kết quả chưa xác định");
  expect((await stub(page)).quotations).toHaveLength(1);
  await elapseGap(page);
  await drawer.getByRole("button", { name: CONFIRM, exact: true }).click();
  await expect(drawer.getByTestId("quotation-number")).toHaveText("#QSYN0002");
  expect((await stub(page)).quotations).toHaveLength(2);
});


test("carrier settings persist admin consent, recover save failures, and keep non-admin and tracking boundaries", async ({ page }, info) => {
  const login = async (email: string) => {
    await page.goto("/#settings/carriers");
    await page.getByLabel("Email", { exact: true }).fill(email);
    await page.getByLabel("Mật khẩu", { exact: true }).fill("quotation-browser-password");
    await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
  };
  await login("quotation@gfl.test");
  const settings = page.getByRole("region", { name: "Tích hợp hãng tàu", exact: true });
  const toggle = settings.getByRole("switch", { name: "Cho phép Quotation LIVE" });
  await expect(settings.getByRole("heading", { name: "Hapag-Lloyd", exact: true })).toBeVisible();
  await expect(toggle).toBeChecked();
  const originalStatus = (await (await page.request.get("/api/carriers/status")).json()).hapagLloyd.settings;
  const entitlementLabel = { VERIFIED: "đã xác minh", UNVERIFIED: "chưa xác minh", UNAVAILABLE: "hãng chưa cấp quyền / không khả dụng" }[originalStatus.quotation.entitlement as "VERIFIED" | "UNVERIFIED" | "UNAVAILABLE"];
  await expect(settings.getByText(`Quyền tạo Quotation: ${entitlementLabel}`, { exact: true })).toBeVisible();
  await expect(settings).not.toContainText("SYNTHETIC-SECRET");
  const before = await stub(page);
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect(settings.getByRole("status")).toContainText("Đã lưu trên server");
  await page.reload();
  await expect(toggle).not.toBeChecked();
  const failSave = async (route: import("@playwright/test").Route) => route.fulfill({ status: 503, json: { error: "Tạm thời chưa lưu được cài đặt." } });
  await page.route("**/api/carriers/HLCU/settings", failSave);
  await toggle.click();
  await expect(settings.getByRole("alert")).toContainText("Dịch vụ tạm thời chưa sẵn sàng");
  await expect(toggle).not.toBeChecked();
  await expect(settings.getByText("Đã lưu trên server", { exact: true })).toHaveCount(0);
  await page.unroute("**/api/carriers/HLCU/settings", failSave);
  await toggle.click();
  await expect(toggle).toBeChecked();
  await page.reload();
  await expect(toggle).toBeChecked();
  await expect(settings.getByRole("article", { name: "Tracking · DCSA Track & Trace" })).toContainText("Nguồn cấu hình: MOCK");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("carrier-settings.png") });
  await toggle.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("carrier-settings-controls.png") });
  const after = await stub(page);
  expect((await (await page.request.get("/api/carriers/status")).json()).hapagLloyd.settings.quotation.entitlement).toBe(originalStatus.quotation.entitlement);
  expect(after.prices).toBe(before.prices);
  expect(after.quotations).toHaveLength(before.quotations.length);
  await settings.getByRole("button", { name: "Đến Booking & lô hàng" }).click();
  await expect(settings).toHaveCount(0);
  expect((await stub(page)).quotations).toHaveLength(before.quotations.length);
  await page.getByRole("button", { name: /Tài khoản:/ }).click();
  await page.getByRole("button", { name: "Đăng xuất", exact: true }).click();
  await login("colleague@gfl.test");
  await expect(toggle).toBeDisabled();
  await expect(toggle).toBeChecked();
  await expect(settings).toContainText("Chỉ quản trị nằm trong danh sách");
  await expect(settings).not.toContainText("synthetic-account@example.invalid");
});

test('saved quotation survives reload, shares VAS evidence with customer quotes and opens the same GFL AI source', async ({ page }, info) => {
  await search(page, 27000 + (info.project.name === 'mobile' ? 500 : 0));
  const drawer = await quickQuotesDrawer(page);
  await drawer.getByRole('button', { name: 'Yêu cầu Quotation chính thức tại hãng', exact: true }).click();
  const vas = drawer.getByLabel('Chọn dịch vụ VAS');
  await expect(vas).toContainText('Document services');
  await expect(vas).toContainText('25 EUR');
  await expect(vas).toContainText('mỗi vận đơn · mỗi bộ chứng từ');
  await vas.getByRole('checkbox', { name: 'Document service', exact: true }).check();
  await drawer.getByRole('button', { name: 'Tiếp tục: xem lại thông tin', exact: true }).click();
  const vasReview = drawer.getByTestId('review-vas');
  await expect(vasReview).toContainText('Document service');
  await expect(vasReview).toContainText('Synthetic carrier description');
  await expect(vasReview).toContainText('25 EUR');
  await expect(vasReview).toContainText('mỗi vận đơn · mỗi bộ chứng từ');
  await expect(vasReview).toContainText('5 USD');
  await expect(vasReview).toContainText('Chưa rõ đơn vị');
  await expect(vasReview).not.toContainText('DOCUMENT_SERVICES');
  await expect(drawer.getByTestId('quotation-review').getByText('Synthetic carrier condition: subject to applicable tariffs.', { exact: true })).toBeVisible();
  expect((await stub(page)).quotations).toHaveLength(0);
  await elapseGap(page);
  await drawer.getByRole('button', { name: CONFIRM, exact: true }).click();
  await expect(drawer.getByTestId('quotation-number')).toHaveText('#QSYN0001');
  expect((await stub(page)).quotations[0].selectedValueAddedServices).toEqual([{ vasId: '00000000-0000-4000-8000-000000000101' }]);
  const deepLink = await drawer.getByRole('link', { name: 'Mở Quotation đã lưu', exact: true }).getAttribute('href');
  await drawer.getByRole('button', { name: 'Tạo báo giá gửi khách', exact: true }).click();
  await drawer.getByRole('combobox', { name: 'Khách hàng báo giá', exact: true }).selectOption({ label: 'Synthetic customer' });
  await drawer.getByRole('button', { name: 'Tạo bản nháp báo giá', exact: true }).click();
  await expect(drawer).toHaveCount(0);
  await page.getByText('Quotation hãng liên quan tới nguồn giá', { exact: true }).click();
  const related = page.getByRole('region', { name: 'Quotation hãng liên quan', exact: true });
  await expect(related.getByTestId('quotation-number')).toHaveText('#QSYN0001');
  await page.goto('/' + deepLink);
  const history = page.getByRole('region', { name: 'Lịch sử Quotation hãng', exact: true });
  await expect(history.getByTestId('quotation-number')).toHaveText('#QSYN0001');
  await page.reload();
  await expect(history.getByTestId('quotation-number')).toHaveText('#QSYN0001');
  await expect(history).toContainText('Document service');
  await expect(history).not.toContainText('synthetic-account@example.invalid');
  await expect(history).not.toContainText('SYNTHETIC-B2-QQ-');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath('saved-quotation.png'), fullPage: true });
  await history.getByRole('button', { name: 'Hỏi GFL AI về Quotation này', exact: true }).click();
  const chat = page.getByLabel('Trợ lý GFL', { exact: true });
  await expect(chat.getByRole('textbox', { name: 'Tin nhắn GFL AI' })).toBeEnabled();
  await expect(chat).toContainText('Đang hỏi về: Quotation hãng');
  await chat.getByRole('button', { name: 'Đóng Trợ lý GFL', exact: true }).click();
  expect((await stub(page)).quotations).toHaveLength(1);
  // A failed source switch must clear the previous quote instead of presenting it as the new record.
  const missing = '00000000-0000-4000-8000-000000000099';
  await page.route('**/api/carriers/quotations?id=' + missing, route => route.fulfill({ status: 503, json: { error: 'Synthetic read outage' } }));
  await page.evaluate(id => { location.hash = '#carrierQuotations=1&carrierQuotation=' + id; }, missing);
  await expect(history.getByRole('alert')).toContainText('Chưa đọc được Quotation đã lưu');
  await expect(history.getByTestId('quotation-number')).toHaveCount(0);
  expect((await stub(page)).quotations).toHaveLength(1);
});

test('closing during confirmation restores pending status and later acknowledgement without resending', async ({ page }, info) => {
  await search(page, 28000 + (info.project.name === 'mobile' ? 500 : 0));
  let drawer = await quickQuotesDrawer(page);
  await review(page);
  await elapseGap(page);
  await scenario(page, 'slow');
  const response = page.waitForResponse(r => r.url().endsWith('/api/carriers/quotations/confirm'));
  await drawer.getByRole('button', { name: CONFIRM, exact: true }).click();
  await expect.poll(async () => (await stub(page)).quotations.length).toBe(1);
  await drawer.getByLabel('Đóng', { exact: true }).click();
  drawer = await quickQuotesDrawer(page);
  await expect(drawer.getByTestId('quotation-saved-status')).toContainText('Đang xử lý · không gửi lại');
  await expect(drawer.getByRole('button', { name: 'Chuẩn bị yêu cầu mới', exact: true })).toBeDisabled();
  await response;
  await drawer.getByRole('button', { name: 'Kiểm tra trạng thái đã lưu', exact: true }).click();
  await expect(drawer.getByTestId('quotation-number')).toHaveText('#QSYN0001');
  expect((await stub(page)).quotations).toHaveLength(1);
});

test("carrier runtime settings: admin chooses data sources, credentials stay on the server; nothing is sent to the carrier", async ({ page }, info) => {
  await page.goto("/#settings/carriers");
  await page.getByLabel("Email", { exact: true }).fill("quotation@gfl.test");
  await page.getByLabel("Mật khẩu", { exact: true }).fill("quotation-browser-password");
  await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
  const panel = page.getByRole("region", { name: "Quản trị cấu hình hãng tàu", exact: true });
  await expect(panel).toBeVisible();
  const status = async () => (await (await page.request.get("/api/carriers/status")).json()).hapagLloyd.settings;
  const before = await stub(page);
  const tracking = panel.getByLabel("Nguồn Theo dõi lô hàng", { exact: true });
  const trackingCard = page.getByRole("region", { name: "Tích hợp hãng tàu", exact: true }).getByRole("article", { name: "Tracking · DCSA Track & Trace" });

  // Tracking LIVE: chosen and effective but NOT verified; the carrier hears nothing.
  await tracking.selectOption("LIVE");
  await panel.getByRole("button", { name: "Lưu thay đổi", exact: true }).click();
  await expect(panel.getByRole("status").first()).toContainText("không gửi yêu cầu nào tới hãng");
  await expect(trackingCard).toContainText("Nguồn cấu hình: LIVE");
  await expect(trackingCard).toContainText("Đã cấu hình · Chưa xác minh");
  await page.reload();
  await expect(tracking).toHaveValue("LIVE");

  // The console has no input for logins or the customer account; nothing secret is in the page or browser storage.
  await expect(panel.getByLabel("Client secret", { exact: true })).toHaveCount(0);
  await expect(panel.getByLabel("Client ID", { exact: true })).toHaveCount(0);
  await expect(panel.getByLabel("Email tài khoản Hapag-Lloyd", { exact: true })).toHaveCount(0);
  expect(await page.content()).not.toContain("SYNTHETIC-SECRET");
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }))).not.toContain("SYNTHETIC");
  expect(JSON.stringify(await status())).not.toContain("SYNTHETIC-SECRET");

  // A stale window cannot overwrite a newer save: it is told to reload.
  const session = await (await page.request.get("/api/auth/session")).json();
  const current = await status();
  const bump = await page.request.put("/api/carriers/HLCU/runtime", {
    headers: { "X-CSRF-Token": session.csrfToken, Origin: "http://127.0.0.1:3400" },
    data: { version: current.runtime.version, schedulesMode: null, pricesMode: null, trackingMode: "LIVE", accountEmail: null },
  });
  expect(bump.status()).toBe(200);
  await panel.getByRole("button", { name: "Lưu thay đổi", exact: true }).click();
  await expect(panel.getByRole("alert")).toContainText("Cài đặt đã thay đổi ở cửa sổ khác");

  // Back to the environment so the other journeys keep their documented state.
  await page.reload();
  await tracking.selectOption("ENV");
  await panel.getByRole("button", { name: "Lưu thay đổi", exact: true }).click();
  await expect(trackingCard).toContainText("Nguồn cấu hình: MOCK");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await panel.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("carrier-runtime-settings.png") });
  const after = await stub(page);
  expect(after.requests).toBe(before.requests);
  expect(after.prices).toBe(before.prices);
  expect(after.quotations).toHaveLength(before.quotations.length);

  // A non-admin sees the same state read-only.
  await page.getByRole("button", { name: /Tài khoản:/ }).click();
  await page.getByRole("button", { name: "Đăng xuất", exact: true }).click();
  await page.goto("/#settings/carriers");
  await page.getByLabel("Email", { exact: true }).fill("colleague@gfl.test");
  await page.getByLabel("Mật khẩu", { exact: true }).fill("quotation-browser-password");
  await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
  await expect(panel.getByLabel("Nguồn Theo dõi lô hàng", { exact: true })).toBeDisabled();
  await expect(panel.getByRole("button", { name: "Lưu thay đổi", exact: true })).toBeDisabled();
  await expect(panel).toContainText("Chỉ quản trị viên được chỉ định");
});

test("saved carrier quotations: tabs switch screens, and a quotation can be deleted and restored", async ({ page }) => {
  // Uses the quotations the journeys above saved in the same disposable database.
  await page.goto("/#carrierQuotations=1");
  await page.getByLabel("Email", { exact: true }).fill("quotation@gfl.test");
  await page.getByLabel("Mật khẩu", { exact: true }).fill("quotation-browser-password");
  await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
  const kind = page.getByRole("tablist", { name: "Loại báo giá" });
  await expect(kind.getByRole("tab", { name: "Quotation hãng" })).toHaveAttribute("aria-selected", "true");
  await kind.getByRole("tab", { name: "Báo giá khách hàng" }).click();
  await expect(kind.getByRole("tab", { name: "Báo giá khách hàng" })).toHaveAttribute("aria-selected", "true");
  await kind.getByRole("tab", { name: "Quotation hãng" }).click();

  const list = page.getByRole("region", { name: "Lịch sử Quotation hãng" });
  const remove = list.getByRole("button", { name: "Xóa khỏi danh sách", exact: true });
  await expect(remove).toBeVisible();
  await remove.click();
  await expect(list.getByRole("status")).toContainText("Đã xóa Quotation khỏi danh sách của bạn");
  await list.getByRole("tab", { name: "Đã xóa" }).click();
  const restore = list.getByRole("button", { name: "Khôi phục", exact: true });
  await expect(restore).toBeVisible();
  await restore.click();
  await expect(list.getByRole("status")).toContainText("Đã khôi phục Quotation");
  await list.getByRole("tab", { name: "Đang dùng" }).click();
  await expect(list.getByRole("button", { name: "Xóa khỏi danh sách", exact: true })).toBeVisible();
});

test("saved carrier quotations: tabs switch views and a quotation can be deleted and restored", async ({ page }) => {
  await page.goto("/#carrierQuotations=1");
  await page.getByLabel("Email", { exact: true }).fill("quotation@gfl.test");
  await page.getByLabel("Mật khẩu", { exact: true }).fill("quotation-browser-password");
  await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
  const kinds = page.getByRole("tablist", { name: "Loại báo giá" });
  await expect(kinds.getByRole("tab", { name: "Quotation hãng" })).toHaveAttribute("aria-selected", "true");
  await kinds.getByRole("tab", { name: "Báo giá khách hàng" }).click();
  await expect(kinds.getByRole("tab", { name: "Báo giá khách hàng" })).toHaveAttribute("aria-selected", "true");
  await kinds.getByRole("tab", { name: "Quotation hãng" }).click();

  const list = page.getByRole("region", { name: "Lịch sử Quotation hãng" });
  await expect(list.getByTestId("saved-carrier-quotation")).toBeVisible();
  await list.getByRole("button", { name: "Xóa khỏi danh sách", exact: true }).click();
  await expect(list.getByRole("status")).toContainText("Đã xóa Quotation");
  await list.getByRole("tab", { name: "Đã xóa" }).click();
  await expect(list.getByTestId("saved-carrier-quotation")).toBeVisible();
  await list.getByRole("button", { name: "Khôi phục", exact: true }).click();
  await list.getByRole("tab", { name: "Đang dùng" }).click();
  await expect(list.getByTestId("saved-carrier-quotation")).toBeVisible();
});
