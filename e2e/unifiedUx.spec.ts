import { seed } from "./trackingSeed.ts";
import { test, expect, type Page } from "@playwright/test";
import { pickPort } from "./ports";
async function login(page: Page) {
  await page.goto("/");
  await page.getByLabel("Email", { exact: true }).fill("browser@gfl.test");
  await page.getByLabel("Mật khẩu").fill("B1-browser-test-password");
  const contrast = await page
    .getByRole("button", { name: "Đăng nhập", exact: true })
    .evaluate((el) => {
      const style = getComputedStyle(el),
        parse = (v: string) =>
          v
            .match(/[\d.]+/g)!
            .slice(0, 3)
            .map(Number),
        lum = (v: number[]) =>
          v
            .map((c) => {
              const n = c / 255;
              return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
            })
            .reduce((sum, n, i) => sum + n * [0.2126, 0.7152, 0.0722][i], 0);
      const bg = parse(style.backgroundColor),
        fg = parse(style.color),
        a = lum(bg),
        b = lum(fg);
      return {
        ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05),
        orange: bg[0] > bg[1] && bg[1] > bg[2],
      };
    });
  expect(contrast.ratio).toBeGreaterThanOrEqual(4.5);
  expect(contrast.orange).toBe(true);
  await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
  await expect(page.getByRole("button", { name: "Tài khoản: browser@gfl.test", exact: true })).toBeVisible();
}
async function nav(page: Page, label: string) {
  // A fresh navigation may still be loading SessionGate before the shell mounts.
  await expect(page.getByRole("banner")).toBeVisible();
  const menu = page.getByRole("button", { name: "Mở menu", exact: true });
  if (await menu.isVisible()) await menu.click();
  await page
    .getByRole("navigation", { name: "Điều hướng chính" })
    .getByRole("button", { name: new RegExp("^" + label) })
    .click();
}
async function noOverflow(page: Page) {
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await expect(page.locator("main")).not.toContainText(/undefined|NaN/);
}
/**
 * Bottom edge of the visible workspace before the scroll padding reserved for the comparison bar.
 */
async function mainContentBottom(page: Page) {
  const main = page.locator("main");
  const box = (await main.boundingBox())!;
  const paddingBottom = await main.evaluate(
    (el) => parseFloat(getComputedStyle(el).paddingBottom) || 0,
  );
  return box.y + box.height - paddingBottom;
}
test("the sidebar's GFL AI identity opens the Copilot panel (desktop fixed rail, mobile drawer)", async ({ page }) => {
  await login(page);
  const menu = page.getByRole("button", { name: "Mở menu", exact: true });
  const usedDrawer = await menu.isVisible();
  if (usedDrawer) await menu.click();
  const drawer = page.getByRole("dialog", { name: "Điều hướng" });
  const opener = page.getByRole("button", { name: "Mở Trợ lý GFL từ menu điều hướng", exact: true });
  await expect(opener).toBeVisible();
  await opener.click();
  const panel = page.getByLabel("Trợ lý GFL", { exact: true });
  await expect(panel).toBeVisible();
  // Opening from the mobile drawer also closes the drawer; the opener stays reachable afterwards.
  if (usedDrawer) await expect(drawer).toHaveCount(0);
  await page.getByRole("button", { name: "Đóng Trợ lý GFL", exact: true }).click();
  await expect(panel).toBeHidden();
});

test("unified workspaces preserve missing cargo, real overview and responsive navigation", async ({
  page,
}, info) => {
  await login(page);
  await nav(page, "Tìm phương án");
  await expect(
    page.getByText("Chưa có số lượng container", { exact: true }),
  ).toBeVisible();
  await pickPort(page.getByLabel("Cảng đi (POL)", { exact: true }), "VNHPH");
  await pickPort(page.getByLabel("Cảng đến (POD)", { exact: true }), "DEHAM");
  const priceRequests: string[] = [];
  page.on("request", (r) => {
    if (
      /\/api\/carriers\/(search|rates\/search|quotations\/create)$/.test(
        new URL(r.url()).pathname,
      )
    )
      priceRequests.push(r.url());
  });
  const schedules = page.waitForResponse(
    (r) =>
      r.url().endsWith("/api/carriers/schedules/search") &&
      r.request().postDataJSON().livePolicy === "CACHE_FIRST",
  );
  await page
    .getByRole("button", { name: "Tìm phương án", exact: true })
    .last()
    .click();
  const response = await schedules;
  expect(response.status()).toBe(200);
  const result = await response.json();
  expect(result.schedules.length).toBeGreaterThan(0);
  expect(result.provenanceId).toBeTruthy();
  expect(
    response.request().postDataJSON().filters.containerQuantity,
  ).toBeUndefined();
  await expect(
    page.getByText(result.schedules[0].vesselName, { exact: true }).first(),
  ).toBeVisible();
  await expect(page.locator("#planner-containerQuantity")).toHaveValue("");
  await expect(
    page.getByText("Chưa có số lượng container", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Tạo báo giá gửi khách", exact: true }),
  ).toHaveCount(0);
  await noOverflow(page);
  expect(priceRequests).toEqual([]);
  await page.screenshot({ path: info.outputPath("schedule-only.png") });
  await page
    .getByText(result.schedules[0].vesselName, { exact: true })
    .first()
    .scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("schedule-only-results.png") });
  await page.getByRole("button", { name: "So sánh", exact: true }).first().click();
  const compareAction = page.getByRole("button", { name: "So sánh lịch & giá", exact: true });
  await expect(compareAction).toBeVisible();
  const comparison = await compareAction.locator("..").boundingBox();
  const launcher = page.getByRole("banner").getByRole("button", { name: "Mở Trợ lý GFL", exact: true });
  await expect(launcher).toBeVisible();
  const launcherBox = (await launcher.boundingBox())!;
  expect(await mainContentBottom(page)).toBeLessThanOrEqual(comparison!.y);
  expect(launcherBox.y + launcherBox.height).toBeLessThanOrEqual(comparison!.y);
  await page.screenshot({ path: info.outputPath("planner-compare-clearance.png") });
  await page.getByRole("button", { name: "Bỏ chọn", exact: true }).click();
  await page.locator("main").evaluate((el) => el.scrollTo(0, 0));
  await nav(page, "Tổng quan");
  await expect(page.getByTestId("operational-overview")).toBeVisible();
  await expect(
    page.getByText("Lô hàng gần đây", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("Ghi nhận lô hàng mới", { exact: true }),
  ).toHaveCount(0);
  const ships = await page.request
    .get("/api/operations/shipments")
    .then((r) => r.json());
  await expect(
    page.getByRole("button", { name: /Lô hàng đã lưu/ }),
  ).toContainText(String(ships.length));
  await page.screenshot({
    path: info.outputPath("overview.png"),
    fullPage: true,
  });
  for (const label of [
    "Yêu cầu khách hàng",
    "Báo giá khách hàng",
    "Booking & lô hàng",
    "Theo dõi & Cảnh báo",
  ]) {
    await nav(page, label);
    await noOverflow(page);
    if (label === "Booking & lô hàng" || label === "Theo dõi & Cảnh báo") {
      const detail = page.getByTestId(
        label === "Booking & lô hàng" ? "shipment-detail" : "monitor-detail",
      );
      await expect(detail).toBeVisible();
      const chosen = page.locator(
        "main .gfl-list-detail nav [aria-current=true]",
      );
      await expect(chosen).toHaveCount(1);
      await expect(detail.getByRole("heading").first()).toContainText(
        (await chosen.innerText()).split("\n")[0],
      );
      if (info.project.name === "desktop") {
        const box = await detail.boundingBox();
        expect(box!.width).toBeGreaterThan(500);
        expect(box!.height).toBeGreaterThan(250);
      }
    }
    const filename: Record<string, string> = {
      "Yêu cầu khách hàng": "rfq",
      "Báo giá khách hàng": "quotations",
      "Booking & lô hàng": "shipments",
      "Theo dõi & Cảnh báo": "monitoring",
    };
    await page.screenshot({
      path: info.outputPath(filename[label] + ".png"),
      fullPage: true,
    });
    if (
      info.project.name === "mobile" &&
      ["Booking & lô hàng", "Theo dõi & Cảnh báo"].includes(label)
    ) {
      await page
        .getByTestId(
          label === "Booking & lô hàng" ? "shipment-detail" : "monitor-detail",
        )
        .scrollIntoViewIfNeeded();
      await noOverflow(page);
      await page.screenshot({
        path: info.outputPath(filename[label] + "-detail.png"),
      });
      await page.locator("main").evaluate((el) => el.scrollTo(0, 0));
    }
  }
  await expect(
    page.getByRole("heading", { name: "Theo dõi & Cảnh báo", exact: true }),
  ).toBeVisible();
  await nav(page, "Booking & lô hàng");
  await expect(
    page.getByRole("heading", { name: "Booking & lô hàng", exact: true }),
  ).toBeVisible();
  await page.screenshot({
    path: info.outputPath("shipping.png"),
    fullPage: true,
  });
  const monitors = await page.request
    .get("/api/operations/monitoring")
    .then((r) => r.json());
  await page.goto("/#monitor=" + monitors[0].id);
  await page.reload();
  await expect(page.getByTestId("monitor-" + monitors[0].id)).toHaveAttribute(
    "aria-current",
    "true",
  );
  await page.setViewportSize({ width: 768, height: 1024 });
  await nav(page, "Tổng quan");
  await noOverflow(page);
});
test("shared overlays contain keyboard focus and restore it while docked Copilot stays non-modal", async ({
  page,
}, info) => {
  await login(page);
  const notifications = page.getByRole("button", {
    name: "Thông báo & Chuyến đang theo dõi",
    exact: true,
  });
  await notifications.click();
  await expect(notifications).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(notifications).toHaveAttribute("aria-expanded", "false");
  await expect(notifications).toBeFocused();
  const search = page.getByRole("button", { name: "Tìm nhanh", exact: true });
  await search.click();
  const dialog = page.getByRole("dialog", { name: "Tìm nhanh", exact: true });
  await expect(dialog).toHaveAttribute("aria-modal", "true");
  await dialog.getByRole("textbox").fill("bao gia");
  await expect(
    dialog.getByRole("button", { name: /Mở Báo giá khách hàng/ }),
  ).toBeVisible();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  expect(
    await dialog.evaluate((el) => el.contains(document.activeElement)),
  ).toBe(true);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(search).toBeFocused();
  const launcher = page.getByRole("button", { name: "Mở Trợ lý GFL", exact: true });
  await launcher.focus();
  await page.keyboard.press("Enter");
  await expect(launcher).toHaveCount(0);
  const panel = page.getByLabel("Trợ lý GFL", { exact: true });
  await expect(panel).toBeVisible();
  const title = panel.getByText("GFL AI", { exact: true });
  await expect(title).toBeVisible();
  expect(await title.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
  await expect(panel.getByLabel("Chọn nhà cung cấp AI")).toHaveCount(0);
  if (info.project.name === "mobile") {
    await expect(panel).toHaveAttribute("role", "dialog");
    await page.screenshot({ path: info.outputPath("copilot-mobile.png") });
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await expect(
      page.getByRole("button", { name: "Mở Trợ lý GFL", exact: true }),
    ).toBeFocused();
  } else {
    await expect(panel).not.toHaveAttribute("aria-modal", "true");
    await noOverflow(page);
    await page.screenshot({ path: info.outputPath("copilot-docked.png") });
    await panel.getByRole("button",{name:"Lịch sử hội thoại"}).focus();
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
  }
});

test("quotation drafts survive cancelled navigation and source links open the intended RFQ", async ({
  page,
}) => {
  await login(page);
  // Open a quotation made from an RFQ (Planner journeys also create RFQ-less quotes).
  const quotes = await page.request.get("/api/operations/quotes").then((r) => r.json());
  const fromRfq = quotes.find((q: any) => q.evidence?.rfqId);
  expect(fromRfq).toBeTruthy();
  await page.goto("/#quote=" + fromRfq.id);
  await nav(page, "Báo giá khách hàng");
  const markup = page.getByLabel("Cộng thêm mỗi container", { exact: true });
  await expect(markup).toBeVisible();
  // The focused case also works when the existing quotation is already issued.
  if (await markup.isDisabled())
    await page
      .getByRole("button", { name: "Tạo phiên bản mới", exact: true })
      .click();
  await expect(markup).toBeEnabled();
  const original = await markup.inputValue();
  await markup.fill("12.34");
  await page.getByRole("button", { name: "Tài khoản: browser@gfl.test", exact: true }).click();
  page.once("dialog", d => d.dismiss());
  await page.getByRole("button", { name: "Đăng xuất", exact: true }).click();
  await expect(markup).toHaveValue("12.34");
  expect((await page.request.get("/api/operations/quotes")).status()).toBe(200);
  await page.keyboard.press("Escape");
  page.once("dialog", (dialog) => dialog.dismiss());
  await nav(page, "Yêu cầu khách hàng");
  await expect(
    page.getByRole("heading", { name: "Báo giá khách hàng", exact: true }),
  ).toBeVisible();
  await expect(markup).toHaveValue("12.34");
  const originalRoute = page.url();
  const dispatched: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/api/carriers/") && r.method() === "POST")
      dispatched.push(r.url());
  });
  // Let pre-existing automatic cache requests settle before measuring cancellation.
  await page.waitForTimeout(700);
  dispatched.length = 0;
  await page.getByRole("button", { name: "Tìm nhanh", exact: true }).click();
  const palette = page.getByRole("dialog", { name: "Tìm nhanh", exact: true });
  await palette.getByRole("textbox").fill("Cát Lái đi Los Angeles 3x20GP");
  page.once("dialog", (d) => d.dismiss());
  await palette.getByRole("button", { name: /^Tìm phương án/ }).click();
  await expect(
    page.getByRole("heading", { name: "Báo giá khách hàng", exact: true }),
  ).toBeVisible();
  await expect(markup).toHaveValue("12.34");
  expect(page.url()).toBe(originalRoute);
  // The search effect debounces for 350ms; no immediate or delayed dispatch is allowed.
  await page.waitForTimeout(700);
  expect(dispatched).toEqual([]);
  // Accept a plain screen transition and verify the canceled search did not alter cargo/route.
  page.once("dialog", (d) => d.accept());
  await nav(page, "Tìm phương án");
  await expect(page.getByLabel("Cảng đi (POL)", { exact: true })).toHaveValue(
    "",
  );
  await expect(page.getByLabel("Cảng đến (POD)", { exact: true })).toHaveValue(
    "",
  );
  await expect(page.locator("#planner-containerQuantity")).toHaveValue("");
  await nav(page, "Báo giá khách hàng");
  // Reloading discards only the explicitly accepted local edit; stored history is unchanged.
  await markup.fill(original);
  const source = page.getByRole("link", { name: /Yêu cầu nguồn phiên bản/ });
  const url = await source.getAttribute("href");
  await source.click();
  await expect(
    page.getByRole("heading", { name: "Yêu cầu khách hàng", exact: true }),
  ).toBeVisible();
  expect(page.url()).toContain(new URL(url!, page.url()).hash);
  await page.goBack();
  await expect(
    page.getByRole("heading", { name: "Báo giá khách hàng", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByLabel("Cộng thêm mỗi container", { exact: true }),
  ).toHaveValue(original);
});

test("operational details preserve deep links and show intentional empty or invalid selection states", async ({
  page,
}, info) => {
  await login(page);
  const ships = await page.request
    .get("/api/operations/shipments")
    .then((r) => r.json());
  const monitors = await page.request
    .get("/api/operations/monitoring")
    .then((r) => r.json());
  expect(ships.length).toBeGreaterThan(1);
  expect(monitors.length).toBeGreaterThan(1);
  await page.goto("/#shipment=" + ships[1].id);
  await expect(
    page.getByTestId("shipment-detail").getByRole("heading").first(),
  ).toHaveText(ships[1].reference);
  await page.reload();
  await expect(
    page.getByTestId("shipment-detail").getByRole("heading").first(),
  ).toHaveText(ships[1].reference);
  await page.goto("/#monitor=" + monitors[1].id);
  await expect(page.getByTestId("monitor-" + monitors[1].id)).toHaveAttribute(
    "aria-current",
    "true",
  );
  await page.reload();
  await expect(page.getByTestId("monitor-" + monitors[1].id)).toHaveAttribute(
    "aria-current",
    "true",
  );
  await expect(page.getByTestId("monitor-detail")).toBeVisible();
  await page.goto("/#monitor=00000000-0000-4000-8000-000000000000");
  await expect(page.getByRole("alert")).toContainText(
    "Không tìm thấy mục theo dõi đã chọn.",
  );
  await expect(page.getByTestId("monitor-detail")).toHaveCount(0);
  await expect(
    page.locator("main .gfl-list-detail nav [aria-current=true]"),
  ).toHaveCount(0);
  // The list screen reads the bounded index endpoint (the full-array API is unchanged).
  await page.route("**/api/operations/shipments/index?*", (r) =>
    r.fulfill({ json: { items: [], nextCursor: null, total: 0, overall: 0 } }),
  );
  // Watch lists are paged/filtered by query string; every list read is empty here.
  await page.route("**/api/operations/monitoring?*", (r) =>
    r.fulfill({ json: [] }),
  );
  await page.goto("/");
  await nav(page, "Booking & lô hàng");
  await expect(
    page.getByText("Chọn hoặc ghi nhận lô hàng", { exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId("shipment-detail")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("shipping-empty.png") });
  await nav(page, "Theo dõi & Cảnh báo");
  await expect(
    page.getByText("Chọn hoặc thêm theo dõi", { exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId("monitor-detail")).toHaveCount(0);
  await noOverflow(page);
});

test("one account header preserves identity, keyboard access and toolbar launcher clearance", async ({ page }, info) => {
  // Its own tracked shipment (stored T&T evidence): the detail assertions never depend on which
  // shipment other specs left first in the list.
  const { tag } = await seed(info.project.name);
  await login(page);
  const banner = page.getByRole("banner");
  const workspace = page.locator("main");
  const profile = page.getByRole("button", { name: "Tài khoản: browser@gfl.test", exact: true });
  await expect(banner).toHaveCount(1);
  await expect(page.getByText("Chuyên viên điều vận", { exact: true })).toHaveCount(0);
  await profile.focus();
  await page.keyboard.press("Enter");
  const account = page.getByRole("region", { name: "Tài khoản nhân viên" });
  await expect(account.getByText("browser@gfl.test", { exact: true })).toBeVisible();
  await expect(account).toContainText("Môi trường: TEST");
  await expect(account).toContainText("Nguồn hãng tàu · Lịch: MOCK · Giá: MOCK");
  await page.screenshot({ path: info.outputPath("profile.png") });
  await page.keyboard.press("Escape");
  await expect(profile).toBeFocused();
  await expect(account).toHaveCount(0);
  await profile.click();
  await workspace.click({ position: { x: 5, y: 5 } });
  await expect(account).toHaveCount(0);
  const launcherName = { name: "Mở Trợ lý GFL", exact: true };
  const launcher = banner.getByRole("button", launcherName);
  for (const label of ["Tổng quan", "Yêu cầu khách hàng", "Tìm phương án", "Báo giá khách hàng", "Booking & lô hàng", "Theo dõi & Cảnh báo"]) {
    await nav(page, label);
    // Measure the settled page: workspaces render their records asynchronously.
    await page.waitForLoadState("networkidle");
    await noOverflow(page);
    await expect(page.getByRole("button", launcherName)).toHaveCount(1);
    await expect(launcher).toBeVisible();
    const header = (await banner.boundingBox())!;
    const button = (await launcher.boundingBox())!;
    const content = (await workspace.boundingBox())!;
    expect(button.width).toBeGreaterThanOrEqual(40);
    expect(button.height).toBeGreaterThanOrEqual(40);
    expect(button.x).toBeGreaterThanOrEqual(header.x);
    expect(button.y).toBeGreaterThanOrEqual(header.y);
    expect(button.x + button.width).toBeLessThanOrEqual(header.x + header.width);
    expect(button.y + button.height).toBeLessThanOrEqual(header.y + header.height);
    expect(button.y + button.height).toBeLessThanOrEqual(content.y);
    await workspace.evaluate(el => el.scrollTo(0, el.scrollHeight));
    const lastAction = workspace.locator("button:visible").last();
    if (await lastAction.count()) {
      const action = await lastAction.boundingBox();
      expect(action!.x < button.x + button.width && action!.x + action!.width > button.x && action!.y < button.y + button.height && action!.y + action!.height > button.y).toBe(false);
    }
    await workspace.evaluate(el => el.scrollTo(0, 0));
    expect(await launcher.evaluate(el => {
      const b = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2));
    })).toBe(true);
  }
  await nav(page, "Booking & lô hàng");
  await page.getByRole("button", { name: new RegExp(`T&T ${tag}`) }).click();
  const selected = page.locator("main .gfl-list-detail nav [aria-current=true]");
  const detail = page.getByTestId("shipment-detail");
  // Identity and lifecycle lines are identical in list and detail. The list's one-line
  // T&T summary is not repeated in the detail header: the T&T panel carries it in full.
  const situationLine = selected.getByTestId("shipment-situation-line");
  await expect(situationLine).toHaveCount(1); // summaries load after the list
  await expect(situationLine).toContainText("ETA cảng đích"); // the seeded shipment's evidenced summary, not a loading line
  const summary = await situationLine.innerText();
  const exceptionLine = selected.getByTestId("shipment-exception-line");
  const exception = (await exceptionLine.count()) ? await exceptionLine.innerText() : "";
  const lines = (await selected.innerText()).split("\n").filter((l) => l && l !== summary && !exception.split("\n").includes(l));
  for (const line of lines) await expect(detail).toContainText(line);
  await expect(detail.getByTestId("shipment-situation")).toBeVisible();
  const shipments = await page.request.get("/api/operations/shipments").then(r => r.json());
  const record = shipments.find((s: { reference: string }) => s.reference === lines[0]);
  expect(record).toBeTruthy();
  await expect(detail).toContainText(record.booking_reference || "Chưa có mã booking");
  await page.screenshot({ path: info.outputPath("identity-and-header.png") });
  await profile.click();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Đăng xuất", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Mật khẩu")).toBeVisible();
  expect((await page.request.get("/api/operations/shipments")).status()).toBe(401);
});
