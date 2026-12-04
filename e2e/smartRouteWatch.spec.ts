import { test, expect, type Page } from "@playwright/test";
import { join } from "node:path";

test.use({ actionTimeout: 15000 });

async function navigate(page: Page, label: RegExp) {
  const menu = page.getByRole("button", { name: "Mở menu", exact: true });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole("button", { name: label }).first().click();
}

test("Planner and Monitoring share route-watch modes, filters and frequency without leaking drawer context", async ({ page }, info) => {
  await page.goto("/");
  await page.getByLabel("Email", { exact: true }).fill("browser@gfl.test");
  await page.getByLabel("Mật khẩu").fill("B1-browser-test-password");
  await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
  await expect(page.getByRole("button", { name: "Tài khoản: browser@gfl.test", exact: true })).toBeVisible();
  await navigate(page, /^Tìm phương án/);
  let releaseSearch!: () => void;
  const holdSearch = new Promise<void>((resolve) => { releaseSearch = resolve; });
  await page.route("**/api/carriers/search", async (route) => {
    await holdSearch;
    await route.continue().catch(() => {}); // Earlier filter requests may have been superseded.
  });
  for (const [id, code] of [["planner-polCode", "VNHPH"], ["planner-podCode", "DEHAM"]]) {
    await page.locator(`#${id}`).fill(code);
    await page.locator(`#${id}`).press("Enter");
    await expect(page.locator(`#${id}`)).toHaveAttribute("data-port-code", code);
  }
  await page.locator("#planner-equipmentType").selectOption("20GP");
  await page.locator("#planner-containerQuantity").selectOption("2");
  await page.getByRole("button", { name: /^Nâng cao/ }).click();
  const plannerProduct = page.locator("#planner-quoteProductFilter");
  await plannerProduct.selectOption("QUICK_QUOTES_SPOT");
  await expect(plannerProduct).toHaveValue("QUICK_QUOTES_SPOT");
  let completedSearches = 0;
  page.on("response", (res) => { if (res.url().endsWith("/api/carriers/search")) completedSearches++; });
  await page.getByRole("button", { name: /^(Theo dõi tuyến này|Thêm quy tắc theo dõi tuyến)$/ }).click();
  const form = page.locator("form").filter({ has: page.getByRole("heading", { name: "Theo dõi tuyến", exact: true }) });
  const all = form.getByRole("radio", { name: /^Có chuyến mới Thông báo/ });
  const match = form.getByRole("radio", { name: /^Có chuyến mới đáp ứng điều kiện/ });
  await expect(all).toBeChecked();
  await expect(form.getByText("Điều kiện tùy chọn", { exact: true })).toHaveCount(0);
  await form.getByLabel("Tần suất kiểm tra", { exact: true }).selectOption("custom");
  await form.getByLabel("Chu kỳ tùy chỉnh (phút)", { exact: true }).fill("45");
  await expect(form.getByText("Mọi chuyến mới trên tuyến · Kiểm tra mỗi 45 phút")).toBeVisible();
  const screenshotDir = process.env.GFL_ROUTE_WATCH_SCREENSHOTS;
  if (screenshotDir) {
    await form.getByLabel("Chu kỳ tùy chỉnh (phút)", { exact: true }).blur();
    const viewport = page.viewportSize();
    if (viewport && info.project.name === "mobile") await page.setViewportSize({ ...viewport, height: 1100 });
    await form.screenshot({ path: join(screenshotDir, `route-watch-all-${info.project.name}.png`) });
    if (viewport && info.project.name === "mobile") await page.setViewportSize(viewport);
  }
  await match.check();
  await form.getByRole("checkbox", { name: "Giá mua hãng tàu", exact: true }).check();
  await expect(form.getByLabel("Sản phẩm giá")).toHaveValue("ALL");
  await expect(form.getByLabel("Loại container theo dõi")).toHaveValue("20GP");
  await expect(form.getByLabel("Số lượng container theo dõi")).toHaveValue("2");
  await all.check();
  await expect(form.getByLabel("Sản phẩm giá")).toHaveCount(0);

  const added = page.waitForResponse((res) => res.url().endsWith("/api/operations/monitoring") && res.request().method() === "POST");
  await form.getByRole("button", { name: "Lưu theo dõi tuyến", exact: true }).click();
  const response = await added;
  expect([200, 201]).toContain(response.status());
  const saved = await response.json();
  expect(saved.baseline.rule).toEqual({ mode: "ALL_NEW" });
  expect(saved.settings.intervalMinutes).toBe(45);
  expect(completedSearches).toBe(0);
  await expect(page.getByRole("button", { name: "Thêm quy tắc theo dõi tuyến" })).toBeVisible();

  const searched = page.waitForResponse((res) => res.url().endsWith("/api/carriers/search") && res.request().method() === "POST");
  releaseSearch();
  expect((await searched).ok()).toBeTruthy();
  await navigate(page, /^Theo dõi & Cảnh báo/);
  await page.getByTestId(`monitor-${saved.id}`).click();
  const detail = page.getByTestId("monitor-detail");
  await detail.getByRole("button", { name: "Xem chi tiết chuyến", exact: true }).first().click();
  const drawer = page.getByRole("dialog", { name: "Chi tiết phương án" });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole("button", { name: /Chi tiết giá|Tạo báo giá|Lưu để theo dõi/ })).toHaveCount(0);
  await drawer.getByRole("button", { name: "Đóng", exact: true }).first().click();

  await detail.getByText("Sửa theo dõi tuyến", { exact: true }).click();
  const editor = detail.locator("form").filter({ has: page.getByRole("heading", { name: "Theo dõi tuyến", exact: true }) });
  await editor.getByRole("radio", { name: /^Có chuyến mới đáp ứng điều kiện/ }).check();
  await editor.getByRole("checkbox", { name: "Thời gian vận chuyển (Transit)", exact: true }).check();
  await editor.getByLabel("Số ngày tối thiểu").fill("15");
  const transit = info.project.name === "mobile" ? 31 : 30;
  await editor.getByLabel("Số ngày tối đa").fill(String(transit));
  await editor.getByRole("checkbox", { name: "Giá mua hãng tàu", exact: true }).check();
  await editor.getByLabel("Giá mua tối thiểu").fill("1000");
  await editor.getByLabel("Giá mua tối đa").fill("2000");
  await editor.getByLabel("Loại container theo dõi").selectOption("40HC");
  await editor.getByLabel("Số lượng container theo dõi").fill("2");
  await expect(editor.getByLabel("Sản phẩm giá")).toHaveValue("ALL");
  await editor.getByLabel("Chu kỳ tùy chỉnh (phút)", { exact: true }).fill("90");
  if (screenshotDir) {
    await editor.getByLabel("Chu kỳ tùy chỉnh (phút)", { exact: true }).blur();
    await expect(page.getByText("Đã lưu theo dõi tuyến.", { exact: true })).toBeHidden();
    const viewport = page.viewportSize();
    if (viewport && info.project.name === "mobile") await page.setViewportSize({ ...viewport, height: 1500 });
    await editor.screenshot({ path: join(screenshotDir, `route-watch-${info.project.name}.png`) });
    if (viewport && info.project.name === "mobile") await page.setViewportSize(viewport);
  }
  await editor.getByLabel("Sản phẩm giá").selectOption("QUICK_QUOTES");
  const updated = page.waitForResponse((res) => res.url().endsWith(`/api/operations/monitoring/${saved.id}`) && res.request().method() === "PUT");
  await editor.getByRole("button", { name: "Lưu theo dõi tuyến", exact: true }).click();
  const update = await updated;
  expect(update.status()).toBe(200);
  const edited = await update.json();
  expect(edited.baseline.rule).toMatchObject({ mode: "MATCH_NEW", transit: { from: 15, to: transit }, buyingRate: { from: 1000, to: 2000, productType: "QUICK_QUOTES" } });
  expect(edited.settings.intervalMinutes).toBe(90);
  const evidence = edited.baseline.smartInitial.matches.find((m: any) => m.rate);
  expect(evidence?.rate).toMatchObject({ equipmentType: "40HC", quantity: 2 });
  await detail.getByRole("button", { name: "Xem chi tiết chuyến", exact: true }).first().click();
  await expect(drawer.getByRole("button", { name: /Chi tiết giá \(2 × 40HC\)/ })).toBeVisible();
  await expect(drawer.getByRole("button", { name: /Tạo báo giá|Lưu để theo dõi/ })).toHaveCount(0);
  await drawer.getByRole("button", { name: "Đóng", exact: true }).first().click();
  await expect(editor.getByLabel("Sản phẩm giá")).toHaveValue("QUICK_QUOTES");
  await detail.getByRole("button", { name: "Tạm dừng", exact: true }).click();
  await expect(detail.getByRole("button", { name: "Tiếp tục", exact: true })).toBeVisible();
  await expect(detail.getByRole("button", { name: "Kiểm tra ngay", exact: true })).toBeDisabled();
  await detail.getByRole("button", { name: "Tiếp tục", exact: true }).click();
  await expect(detail.getByRole("button", { name: "Kiểm tra ngay", exact: true })).toBeEnabled();

  await page.getByRole("button", { name: "Thêm theo dõi tuyến / yêu cầu" }).click();
  const create = page.locator("form").filter({ has: page.getByRole("heading", { name: "Theo dõi tuyến", exact: true }) }).first();
  const pod = info.project.name === "mobile" ? "NLRTM" : "SAJED";
  for (const [label, code] of [["Cảng đi theo dõi", "VNHPH"], ["Cảng đến theo dõi", pod]]) {
    await create.getByLabel(label, { exact: true }).fill(code);
    await create.getByLabel(label, { exact: true }).press("Enter");
  }
  await create.getByLabel("Tần suất kiểm tra", { exact: true }).selectOption("60");
  const monitored = page.waitForResponse((res) => res.url().endsWith("/api/operations/monitoring") && res.request().method() === "POST");
  await create.getByRole("button", { name: "Lưu theo dõi tuyến", exact: true }).click();
  const newWatch = await monitored;
  expect(newWatch.ok()).toBeTruthy();
  expect(await newWatch.json()).toMatchObject({ baseline: { podCode: pod, rule: { mode: "ALL_NEW" } }, settings: { intervalMinutes: 60 } });
  expect(await page.locator("body").evaluate((el) => el.scrollWidth <= window.innerWidth)).toBe(true);
});
