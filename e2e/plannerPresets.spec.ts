import { test, expect } from "@playwright/test";
import { pickPort } from "./ports";

test.afterEach(async ({ page }) => {
  const session = await page.request
    .get("/api/auth/session")
    .then((r) => r.json());
  if (!session.user) return;
  const rows = await page.request
    .get("/api/operations/planner-presets")
    .then((r) => r.json());
  for (const p of rows.filter(
    (p: any) =>
      p.name.startsWith("Hàng nguy hiểm ·") ||
      p.name === "Hàng nguy hiểm · Mẫu gốc" ||
      p.name.startsWith("DG preset "),
  ))
    await page.request.delete(`/api/operations/planner-presets/${p.id}`, {
      headers: {
        "X-CSRF-Token": session.csrfToken,
        Origin: "http://127.0.0.1:3100",
      },
    });
});

test("named presets persist, apply without search, rename, override and explicit search", async ({
  page,
}, info) => {
  await page.goto("/");
  await page.getByLabel("Email", { exact: true }).fill("browser@gfl.test");
  await page
    .getByLabel("Mật khẩu", { exact: true })
    .fill("B1-browser-test-password");
  await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
  const planner = async () => {
    await page.getByRole("button", { name: /Tài khoản:/ }).waitFor();
    const menu = page.getByRole("button", { name: "Mở menu", exact: true });
    if (await menu.isVisible()) await menu.click();
    await page
      .getByRole("button", { name: /^Tìm phương án/ })
      .first()
      .click();
    await expect(
      page.getByRole("region", { name: "Mẫu tìm kiếm" }),
    ).toBeVisible();
  };
  await planner();
  const session = await page.request
    .get("/api/auth/session")
    .then((r) => r.json());
  const headers = {
    "X-CSRF-Token": session.csrfToken,
    Origin: "http://127.0.0.1:3100",
  };
  const name = "Hàng nguy hiểm · 40HC · 28 tấn";
  // Populate actual Planner inputs via a saved preset; exercise UI create/save with that cargo.
  const input = {
    name: "Hàng nguy hiểm · Mẫu gốc",
    isDefault: false,
    cargo: {
      equipmentType: "40HC",
      containerQuantity: 1,
      cargoGrossWeightKg: 28000,
      cargoGrossWeightUnit: "KG",
      commodityTypeGroup: "FAK",
      isHazardous: true,
      imoClass: "4.2",
      unNumber: "1361",
      serviceMode: "CY/CY",
      priority: "BEST_BALANCE",
      maxTransshipments: 1,
    },
    departure: { days: 0 },
  };
  test.info().annotations.push({
    type: "evidence",
    description:
      "MOCK only; screenshots at test-results/presets-desktop.png and presets-mobile.png",
  });
  const response = await page.request.post("/api/operations/planner-presets", {
    headers,
    data: input,
  });
  expect(response.status()).toBe(201);
  await page.reload();
  await planner();
  await page.getByLabel("Mẫu đã lưu").selectOption({
    label:
      input.name +
      ((await response.json()).find((p: any) => p.name === input.name).isDefault
        ? " · Mặc định"
        : ""),
  });
  let calls = 0;
  page.on("request", (r) => {
    if (r.url().endsWith("/api/carriers/search")) calls++;
  });
  await page.getByRole("button", { name: "Áp dụng", exact: true }).click();
  await expect(
    page.getByRole("region", { name: "Mẫu tìm kiếm" }),
  ).toContainText("Từ hôm nay");
  await page.waitForTimeout(700);
  expect(calls).toBe(0);
  const dirty = await page.request.post("/api/operations/planner-presets", {
    headers,
    data: {
      ...input,
      name: "Hàng nguy hiểm · SOC",
      cargo: {
        ...input.cargo,
        shippersOwnedContainer: true,
        quoteProductFilter: "QUICK_QUOTES_SPOT",
        carrierFilter: "MAEU",
        maxBudgetPerContainerUsd: 500,
      },
    },
  });
  expect(dirty.status()).toBe(201);
  await page.reload();
  await planner();
  await page
    .getByLabel("Mẫu đã lưu")
    .selectOption({ label: "Hàng nguy hiểm · SOC" });
  await page.getByRole("button", { name: "Áp dụng", exact: true }).click();
  await page.getByRole("button", { name: /^Nâng cao/ }).click();
  await expect(page.getByLabel(/^Container SOC/)).toBeChecked();
  await page
    .getByLabel("Mẫu đã lưu")
    .selectOption({ label: input.name + " · Mặc định" });
  await page.getByRole("button", { name: "Áp dụng", exact: true }).click();
  await expect(
    page.getByLabel(/^Container SOC/),
  ).not.toBeChecked();
  await expect(
    page
      .locator("select")
      .filter({ has: page.locator('option[value="QUICK_QUOTES_SPOT"]') }),
  ).toHaveValue("ALL");
  await expect(page.getByText(/Ngân sách: ≤/)).toHaveCount(0);
  await page.getByRole("button", { name: "Tạo mẫu", exact: true }).click();
  await page.getByLabel("Tên mẫu", { exact: true }).fill(name);
  await page.getByLabel("Mặc định", { exact: true }).check();
  const manager = page.getByRole("region", { name: "Mẫu tìm kiếm" });
  await expect(
    manager.getByLabel("Ngày khởi hành sớm nhất", { exact: true }),
  ).toHaveValue("0");
  await expect(manager).not.toContainText(/UTC|Today|ETD|ETA/);
  await page.screenshot({
    path: `test-results/presets-editor-${info.project.name}.png`,
    fullPage: true,
  });
  await page.getByRole("button", { name: "Lưu mẫu", exact: true }).click();
  await expect(page.getByLabel("Mẫu đã lưu")).toContainText(name);
  await page.reload();
  await planner();
  await expect(page.getByLabel("Mẫu đã lưu")).toContainText(
    name + " · Mặc định",
  );
  await page.getByRole("button", { name: "Áp dụng", exact: true }).click();
  await page.getByRole("button", { name: "Chỉnh sửa", exact: true }).click();
  await page.getByLabel("Tên mẫu", { exact: true }).fill(name + " · Xuất khẩu");
  await page.getByRole("button", { name: "Lưu mẫu", exact: true }).click();
  await expect(page.getByLabel("Mẫu đã lưu")).toContainText(
    name + " · Xuất khẩu",
  );
  await pickPort(page.getByLabel("Cảng đi (POL)", { exact: true }), "VNHPH");
  await pickPort(page.getByLabel("Cảng đến (POD)", { exact: true }), "DEHAM");
  await page.screenshot({
    path: `test-results/presets-${info.project.name}.png`,
    fullPage: true,
  });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page.locator("#planner-containerQuantity").selectOption("2");
  await page.waitForTimeout(500);
  expect(calls).toBe(0);
  const nextRequest = page.waitForRequest((r) =>
    r.url().endsWith("/api/carriers/search"),
  );
  const search = page
    .getByRole("main")
    .getByRole("button", { name: "Tìm phương án", exact: true })
    .first();
  await search.click();
  const payload = (await nextRequest).postDataJSON();
  expect(payload.filters.containerQuantity).toBe(2);
  expect(payload.filters.shippersOwnedContainer).toBe(false);
  expect(payload.filters.carrierFilter).toBe("ALL");
  expect(payload.filters.quoteProductFilter).toBe("ALL");
  expect(payload.filters.maxBudgetPerContainerUsd).toBe(null);
  expect(payload.filters.etdTo).toBe("");
  expect(payload.filters.latestEta).toBe("");
  expect(payload.filters.imoClass).toBe("4.2");
  expect(payload.filters.unNumber).toBe("1361");
  await expect.poll(() => calls).toBeGreaterThan(0);
  await page.getByRole("button", { name: "Chỉnh sửa", exact: true }).click();
  await page.getByRole("button", { name: "Nhân bản", exact: true }).click();
  await expect(page.getByLabel("Mẫu đã lưu")).toContainText("(bản sao)");
  await page.getByRole("button", { name: "Chỉnh sửa", exact: true }).click();
  await page.getByRole("button", { name: "Xóa mẫu", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Xác nhận xóa", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Giữ lại", exact: true }).click();
  await expect(page.getByLabel("Mẫu đã lưu")).toContainText("(bản sao)");
  await page.getByRole("button", { name: "Xóa mẫu", exact: true }).click();
  await page.getByRole("button", { name: "Xác nhận xóa", exact: true }).click();
  await expect(page.getByLabel("Mẫu đã lưu")).not.toContainText("(bản sao)");
  // Simulate only the displayed Prices mode; the test server and providers stay MOCK.
  await page.route("**/api/carriers/status", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    data.hapagLloyd.pricesMode = "LIVE";
    await route.fulfill({ response, json: data });
  });
  const beforeWarning = calls;
  await page.reload();
  await planner();
  // Per-API date rule (B2): the "Từ hôm nay" date is kept for Schedules; only the
  // Prices part asks for today + 4, and nothing is shifted until the user clicks.
  const notice = page.getByTestId("planner-prices-date-notice");
  await expect(notice).toContainText("Giá cần khởi hành từ");
  const etdBefore = await page.locator("#planner-etdFrom").inputValue();
  await page.waitForTimeout(700);
  expect(calls).toBe(beforeWarning);
  await notice.getByRole("button", { name: /^Dùng \d{2}\/\d{2}\/\d{4} cho giá$/ }).click();
  await expect(notice).toContainText("Lịch tàu:");
  expect(await page.locator("#planner-etdFrom").inputValue()).toBe(etdBefore);
  await page.screenshot({
    path: `test-results/presets-live-warning-${info.project.name}.png`,
    fullPage: true,
  });
  const rows = await page.request
    .get("/api/operations/planner-presets")
    .then((r) => r.json());
  for (const p of rows.filter((p: any) =>
    [input.name, name + " · Xuất khẩu"].includes(p.name),
  ))
    await page.request.delete(`/api/operations/planner-presets/${p.id}`, {
      headers,
    });
});

test("Planner cargo region: aligned labelled fields, DG group, advanced dates, no client identity", async ({
  page,
}, info) => {
  const widths = info.project.name === "mobile" ? [375] : [1440, 1280];
  await page.setViewportSize({ width: widths[0], height: 900 });
  await page.goto("/");
  await page.getByLabel("Email", { exact: true }).fill("browser@gfl.test");
  await page
    .getByLabel("Mật khẩu", { exact: true })
    .fill("B1-browser-test-password");
  await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
  await page.getByRole("button", { name: /Tài khoản:/ }).waitFor();
  const menu = page.getByRole("button", { name: "Mở menu", exact: true });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole("button", { name: /^Tìm phương án/ }).first().click();
  const region = page.getByRole("region", { name: "Điều kiện tìm kiếm" });
  await expect(region).toBeVisible();
  let searches = 0;
  page.on("request", (r) => {
    if (/\/api\/carriers\/(search|rates|quotations)/.test(r.url())) searches++;
  });
  const baseline = searches;

  // Everyday date: earliest departure only. B2 per-API rule: `min` = today
  // (Schedules may search earlier); the Prices lead (today + 4) is a hint/notice.
  const etdFrom = region.getByLabel("Khởi hành sớm nhất", { exact: true });
  await expect(etdFrom).toHaveAttribute("min", new Date().toISOString().slice(0, 10));
  await expect(region.getByLabel(/Khởi hành đến ngày/)).toHaveCount(0);
  await expect(region.getByLabel(/Hạn cập cảng/)).toHaveCount(0);
  await region.getByRole("button", { name: /^Nâng cao/ }).click();
  await expect(region.getByLabel("Khởi hành đến ngày (ETD)")).toBeVisible();
  await expect(region.getByLabel("Hạn cập cảng (ETA)")).toBeVisible();
  await expect(region.getByLabel("Container SOC (chủ hàng sở hữu)")).toBeVisible();
  // No customer email / customerIdentifier anywhere in the Planner.
  await expect(page.locator('main input[type="email"]')).toHaveCount(0);
  await expect(page.getByRole("main")).not.toContainText(/customerIdentifier|Email tài khoản khách hàng/);

  const dg = region.getByLabel("Hàng nguy hiểm (DG)", { exact: true });
  const layoutChecks = async (label: string) => {
    expect(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth <=
          document.documentElement.clientWidth,
      ),
      `${label}: no horizontal overflow`,
    ).toBe(true);
    // Fields on one visual line share label and control tops (±2 px).
    const misaligned = await region.evaluate((root) => {
      const issues: string[] = [];
      for (const row of root.querySelectorAll(".gfl-field-row")) {
        const lines = new Map<number, Element[]>();
        for (const field of row.querySelectorAll(":scope > .gfl-field")) {
          const top = Math.round(field.getBoundingClientRect().top);
          const key = [...lines.keys()].find((k) => Math.abs(k - top) <= 2) ?? top;
          lines.set(key, [...(lines.get(key) || []), field]);
        }
        for (const fields of lines.values()) {
          for (const part of [".gfl-field-label", ".gfl-field-control"]) {
            const tops = fields.map((f) =>
              f.querySelector(part)!.getBoundingClientRect().top,
            );
            if (Math.max(...tops) - Math.min(...tops) > 2)
              issues.push(`${part}: ${tops.join(",")} in ${fields.map((f) => f.textContent?.slice(0, 20)).join(" | ")}`);
          }
        }
      }
      return issues;
    });
    expect(misaligned, `${label}: aligned rows`).toEqual([]);
    // Every control has an accessible name.
    const unnamed = await region
      .locator("input, select, button")
      .evaluateAll((els) =>
        els
          .filter((el) => {
            const e = el as HTMLInputElement;
            return !(
              (e.labels && e.labels.length > 0) ||
              e.getAttribute("aria-label") ||
              (el.tagName === "BUTTON" && el.textContent?.trim())
            );
          })
          .map((el) => el.outerHTML.slice(0, 80)),
      );
    expect(unnamed, `${label}: accessible names`).toEqual([]);
  };

  // The app scrolls an inner container, so grow the viewport for a full-height capture.
  const shoot = async (width: number, name: string) => {
    const extra = await page.evaluate(() => {
      const scroller = [...document.querySelectorAll<HTMLElement>("*")].find(
        (e) =>
          e.clientHeight > 300 &&
          e.scrollHeight > e.clientHeight + 4 &&
          /(auto|scroll)/.test(getComputedStyle(e).overflowY),
      );
      return scroller ? scroller.scrollHeight - scroller.clientHeight : 0;
    });
    await page.setViewportSize({ width, height: 900 + extra });
    await page.screenshot({ path: info.outputPath(name), fullPage: true });
    await page.setViewportSize({ width, height: 900 });
  };
  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 });
    await dg.uncheck();
    await expect(region.getByLabel("IMO class")).toHaveCount(0);
    await expect(region.getByLabel("UN number")).toHaveCount(0);
    await layoutChecks(`${width} DG off`);
    await shoot(width, `planner-cargo-${width}-dg-off.png`);
    await dg.check();
    await expect(region.getByLabel("IMO class", { exact: true })).toBeVisible();
    await expect(region.getByLabel("UN number", { exact: true })).toBeVisible();
    await layoutChecks(`${width} DG on`);
    await shoot(width, `planner-cargo-${width}-dg-on.png`);
  }

  // Keyboard order follows visual order through the advanced cargo region.
  await region.getByRole("button", { name: /^Nâng cao/ }).focus();
  const order: string[] = [];
  const positions: Array<{ top: number; left: number }> = [];
  // Date inputs expose one tab stop per segment; consecutive stops are collapsed.
  while (order.at(-1) !== "planner-shippersOwnedContainer" && order.length < 20) {
    await page.keyboard.press("Tab");
    const cur = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement;
      const r = el.getBoundingClientRect();
      return {
        id: el.id || el.getAttribute("aria-label") || el.textContent?.trim() || "",
        // Relative to the search region: the app scrolls an inner container.
        top: r.top - el.closest("section")!.getBoundingClientRect().top,
        left: r.left,
      };
    });
    if (cur.id === order.at(-1)) continue;
    order.push(cur.id);
    positions.push(cur);
  }
  expect(order).toEqual([
    "Tìm phương án",
    "Theo dõi tuyến này",
    "planner-etdTo",
    "planner-latestEta",
    "planner-maxTransshipments",
    "planner-quoteProductFilter",
    "planner-cargoGrossWeightKg",
    "Đơn vị trọng lượng",
    "planner-commodityTypeGroup",
    "planner-isHazardous",
    "planner-imoClass",
    "planner-unNumber",
    "planner-shippersOwnedContainer",
  ]);
  for (let i = 1; i < order.length; i++) {
    const [a, b] = [positions[i - 1], positions[i]];
    expect(
      b.top > a.top + 2 || (Math.abs(b.top - a.top) <= 2 && b.left > a.left) ||
        // Side-by-side groups (DG | Equipment) read left column first.
        (order[i] === "planner-shippersOwnedContainer" && b.left > a.left),
      `tab ${order[i - 1]} → ${order[i]} follows visual order`,
    ).toBe(true);
  }

  if (info.project.name === "mobile") {
    const small = await region
      .locator("input:not([type=checkbox]), select, button, label.gfl-check")
      .evaluateAll((els) =>
        els
          .map((el) => ({ h: el.getBoundingClientRect().height, html: el.outerHTML.slice(0, 60) }))
          .filter((x) => x.h > 0 && x.h < 40),
      );
    expect(small, "touch targets ≥ 40 px").toEqual([]);
  }

  // Unchecking DG clears IMO/UN; nothing above triggered a carrier call.
  await region.getByLabel("IMO class", { exact: true }).selectOption("3");
  await region.getByLabel("UN number", { exact: true }).fill("1263");
  await dg.uncheck();
  await dg.check();
  await expect(region.getByLabel("IMO class", { exact: true })).toHaveValue("");
  await expect(region.getByLabel("UN number", { exact: true })).toHaveValue("");
  await dg.uncheck();
  await page.waitForTimeout(500);
  expect(searches - baseline, "editing filters makes no carrier call").toBe(0);
  test.info().annotations.push({
    type: "evidence",
    description: `screenshots: ${widths.map((w) => `planner-cargo-${w}-dg-{off,on}.png`).join(", ")}`,
  });
});
