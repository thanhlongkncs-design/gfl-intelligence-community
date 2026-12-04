import { attachCurrentContext } from './copilotMock';
import { testLabel } from "./testLabels";
import { demoShiftDaysFor, shiftDateText } from "../backend/carriers/demoPlannerData.ts";
import { test, expect, type Page } from "@playwright/test";
import fs from "node:fs/promises";
import { openDatabase } from "../backend/db.ts";
import { insertCarrierEvidence } from "../backend/carrierCatalog.ts";

test.use({ actionTimeout: 15000 });

async function nav(page: Page, label: string) {
  const menu = page.getByRole("button", { name: "Mở menu", exact: true });
  if (await menu.isVisible()) await menu.click();
  await page
    .getByRole("button", { name: new RegExp("^" + label) })
    .first()
    .click();
}
test("database-first Planner, source changes, route-only monitoring, legacy export and honest outages", async ({
  page,
}, info) => {
  test.setTimeout(120000);
  await page.addInitScript(() =>
    localStorage.setItem(
      "gfl_ocean_smart_requests_v2",
      JSON.stringify([
        { id: "OFFLINE-DO-NOT-USE", subject: "OFFLINE-DO-NOT-USE" },
      ]),
    ),
  );
  await page.goto("/");
  await page.getByLabel("Email", { exact: true }).fill("browser@gfl.test");
  await page.getByLabel("Mật khẩu").fill("B1-browser-test-password");
  await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
  await expect(page.getByRole("button", { name: "Tài khoản: browser@gfl.test", exact: true })).toBeVisible();
  await expect(
    page.getByText("OFFLINE-DO-NOT-USE", { exact: true }),
  ).toHaveCount(0);
  const download = page.waitForEvent("download");
  await page
    .getByRole("button", { name: "Xuất dữ liệu cũ để đối soát" })
    .click();
  const file = await (await download).path();
  expect(await fs.readFile(file!, "utf8")).toContain("OFFLINE-DO-NOT-USE");
  // Closing the notice is remembered: it does not come back after a reload (the old data stays untouched).
  await page.getByRole("button", { name: "Đóng thông báo" }).click();
  await page.reload();
  await expect(page.getByRole("button", { name: "Tài khoản: browser@gfl.test", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Xuất dữ liệu cũ để đối soát" })).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem("gfl_ocean_smart_requests_v2"))).toContain("OFFLINE-DO-NOT-USE");
  await nav(page, "Tìm phương án");
  await expect(page.getByLabel("Cảng đi (POL)", { exact: true })).toHaveValue(
    "",
  );
  await expect(page.getByLabel("Cảng đến (POD)", { exact: true })).toHaveValue(
    "",
  );
  const rows = await page.request
    .get("/api/operations/requests")
    .then((r) => r.json());
  const source = rows.find((r: any) =>
    r.fixtureOrigin?.endsWith("REQ-2026-104"),
  );
  const session = await page.request
    .get("/api/auth/session")
    .then((r) => r.json());
  const headers = {
    "X-CSRF-Token": session.csrfToken,
    Origin: "http://127.0.0.1:3100",
  };
  const created = await page.request.post("/api/operations/requests", {
    headers,
    data: {
      customerId: source.customerId,
      subject: testLabel("RFQ tra cứu Hamburg", info.project.name),
      emailBody: source.emailBody,
      status: "SAVED",
      // Dates on the MOCK demo timeline: an untouched seeded RFQ is already shown there
      // (demoShiftDays); a staff-saved one keeps its stored dates and is moved here.
      extracted: source.demoShiftDays
        ? source.extracted
        : Object.fromEntries(
            Object.entries(source.extracted).map(([k, v]) => [
              k,
              typeof v === "string" ? shiftDateText(v, demoShiftDaysFor()) : v,
            ]),
          ),
      confirmations: {
        originLocode: true,
        destinationLocode: true,
        equipment: true,
        quantity: true,
        ...(source.extracted.cargoWeightKg ? { cargoWeightKg: true } : {}),
      },
    },
  });
  expect(created.status()).toBe(201);
  const rfq = await created.json();
  await page.goto("/#request=" + rfq.id);
  await page.reload();
  await page.getByRole('button',{name:'Xác nhận & mở Planner',exact:true}).click();
  const firstSearch = page.waitForResponse(
    (r) =>
      r.url().endsWith("/api/carriers/search") &&
      r.request().method() === "POST",
  );
  await page
    .getByRole("button", { name: /Tìm phương án/ }).last()
    .click();
  expect((await firstSearch).status()).toBe(200);
  await expect(
    page.getByRole("button", { name: "Tạo báo giá gửi khách", exact: true }).first(),
  ).toBeVisible();
  const url = process.env.TEST_DATABASE_URL!;
  expect(new URL(url).pathname).toMatch(/_test$/);
  const pool = openDatabase(url);
  const marker = testLabel("Bằng chứng lịch Hamburg", info.project.name);
  let stored: any;
  try {
    stored = (
      await pool.query(
        "SELECT payload FROM gfl_schedule_snapshots WHERE data_kind='TEST' AND variant='current' AND payload->>'id'='HL-VNHPH-DEHAM-OPT-A' ORDER BY imported_at DESC LIMIT 1",
      )
    ).rows[0].payload;
    await insertCarrierEvidence(pool, "schedule_snapshots", {
      key: "browser:" + marker,
      originalId: stored.id,
      provider: stored.sourceProvider,
      mode: "MOCK",
      dataKind: "TEST",
      payload: { ...stored, vesselName: marker, motherVessel: marker },
    });
    const refresh = page.waitForResponse(
      (r) =>
        r.url().endsWith("/api/carriers/search") &&
        r.request().method() === "POST",
    );
    await page
      .getByRole("button", { name: /Tìm phương án/ })
      .last()
      .click();
    expect((await refresh).status()).toBe(200);
    await expect(page.getByText(marker, { exact: true }).first()).toBeVisible();
    const priceAction = page
      .getByRole("button", { name: "Chi tiết giá", exact: true })
      .first();
    await priceAction.click();
    await expect(
      page.getByRole("button", { name: /^Chi tiết giá \(/ }),
    ).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Escape");
    await expect(
      page.getByRole("dialog", { name: "Chi tiết phương án", exact: true }),
    ).toHaveCount(0);
    await expect(priceAction).toBeFocused();
    await page.getByText(marker, { exact: true }).first().click();
    await page.getByRole("button", { name: /^Chi tiết giá \(/ }).click();
    const prepareQuotation = page.getByRole("button", {
      name: /^(Yêu cầu Quotation chính thức tại hãng|Tạo thêm Quotation)$/,
    });
    // Creating a first quotation uses the primary token. Reopening a saved
    // quotation shows its evidence and a secondary action to prepare another.
    const primary = await page.evaluate(() => {
      const probe = document.createElement("span");
      probe.style.backgroundColor = "var(--color-primary-600)";
      document.body.append(probe);
      const colour = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return colour;
    });
    await expect(prepareQuotation).toBeEnabled();
    if ((await prepareQuotation.textContent())?.trim() === "Tạo thêm Quotation") {
      await expect(page.getByTestId("quotation-created").getByTestId("quotation-number")).toBeVisible();
    } else {
      expect(await prepareQuotation.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(primary);
    }
    await prepareQuotation.click();
    await page.screenshot({
      path: info.outputPath("commercial-quotation.png"),
    });
    // Carrier identity is server-owned: the form offers no customer account field.
    await expect(
      page.getByRole("dialog").getByText(/Email tài khoản khách hàng/),
    ).toHaveCount(0);
    await expect(
      page.getByRole("dialog").getByLabel("Email nhận bản sao", { exact: true }),
    ).toBeVisible();
    // Step 1 only reviews: the server validates, nothing is created yet.
    const reviewed = page.waitForResponse((r) =>
      r.url().endsWith("/api/carriers/quotations/prepare"),
    );
    await page
      .getByRole("button", { name: "Tiếp tục: xem lại thông tin", exact: true })
      .click();
    const review = await reviewed;
    const { selectedValueAddedServices = [], ...prepareBody } =
      review.request().postDataJSON();
    expect(prepareBody).toEqual({ offerId: "RATE-VNHPH-DEHAM-OPT-A" });
    expect(selectedValueAddedServices).toEqual([]);
    expect(review.status()).toBe(200);
    const preview = (await review.json()).items[0];
    expect(preview.productType).toBe("QUICK_QUOTES");
    expect(preview).not.toHaveProperty("customerIdentifier");
    await expect(page.getByTestId("review-product")).toContainText("Quick Quotes");
    await expect(page.getByTestId("review-account")).toHaveCount(0);
    await expect(page.getByTestId("review-email")).toContainText("Không chỉ định");
    const confirmButton = page.getByRole("button", {
      name: "Xác nhận yêu cầu báo giá hãng",
      exact: true,
    });
    // The previous step's click can leave the pointer over this button.
    // Check the default primary token without the intentional :hover state.
    await page.mouse.move(0, 0);
    // The button transitions from :hover to its default token; wait for
    // the transition to settle instead of sampling an intermediate colour.
    await expect.poll(
      () => confirmButton.evaluate((el) => getComputedStyle(el).backgroundColor),
    ).toBe(primary);
    const acknowledgement = page.waitForResponse((r) =>
      r.url().endsWith("/api/carriers/quotations/confirm"),
    );
    await confirmButton.click();
    const ack = await acknowledgement;
    expect(Object.keys(ack.request().postDataJSON())).toEqual(["confirmationId"]);
    expect(ack.status()).toBe(201);
    const created = (await ack.json()).items[0];
    expect(created.sourceMode).toBe("MOCK");
    expect(created).not.toHaveProperty("customerIdentifier");
    await expect(page.getByTestId("quotation-number")).toBeVisible();
    await page.getByLabel("Đóng", { exact: true }).click();
  } finally {
    if (stored)
      await insertCarrierEvidence(pool, "schedule_snapshots", {
        key: "browser:restore:" + marker,
        originalId: stored.id,
        provider: stored.sourceProvider,
        mode: "MOCK",
        dataKind: "TEST",
        payload: stored,
      });
    await pool.end();
  }
  const monitorSaved = page.waitForResponse(
    (r) =>
      r.url().endsWith("/api/operations/monitoring") &&
      r.request().method() === "POST",
  );
  await page
    .getByRole("button", { name: "Theo dõi tuyến này", exact: true })
    .click();
  await expect(page.getByRole("heading", { name: "Theo dõi tuyến", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Lưu theo dõi tuyến", exact: true }).click();
  const monitored = await monitorSaved;
  expect(monitored.status()).toBe(201);
  const monitor = await monitored.json();
  expect(monitor.target_kind).toBe("ROUTE_REQUIREMENT");
  expect(monitor.baseline.vesselName).toBeUndefined();
  await nav(page, "Theo dõi & Cảnh báo");
  await page.getByTestId("monitor-" + monitor.id).click();
  await page.getByText("Sửa theo dõi tuyến", { exact: true }).click();
  await page.getByRole("radio", { name: /^Có chuyến mới đáp ứng điều kiện/ }).check();
  await page.getByRole("checkbox", { name: "Ngày đến (ETA)", exact: true }).check();
  await expect(page.getByLabel("ETA đến", { exact: true })).toBeVisible();
  await expect(page.getByLabel("IMO (nếu có)", { exact: true })).toHaveCount(0);
  const check = page.waitForResponse((r) =>
    r.url().includes(`/monitoring/${monitor.id}/check`),
  );
  await page
    .getByRole("button", { name: "Kiểm tra ngay", exact: true })
    .click();
  expect((await check).status()).toBe(202);
  await expect(page.getByTestId("observation").first()).toBeVisible({
    timeout: 20000,
  });
  await page
    .getByRole("button", { name: "Hỏi GFL AI về theo dõi", exact: true })
    .click();
  const sidebar = page.getByLabel("Trợ lý GFL", { exact: true });
  await attachCurrentContext(page);
  await sidebar
    .getByPlaceholder(
      "Hỏi về lô hàng, hoặc hỏi bất kỳ vấn đề XNK, Incoterms, soạn email...",
    )
    .fill("Tóm tắt hồ sơ đã chọn");
  const chat = page.waitForResponse((r) =>
    r.url().includes("/api/copilot/threads/") && r.url().endsWith("/messages"),
  );
  await sidebar
    .getByRole("button", { name: "Gửi tin nhắn", exact: true })
    .click();
  const chatResponse = await chat;
  const refs = (await chatResponse.json()).response.grounding.operationalReferences;
  expect(refs.monitorId).toBe(monitor.id);
  expect(refs.observationId).toBeTruthy();
  const activeThread = await page.request.get(chatResponse.url().replace(/\/messages$/, ""));
  const { thread } = await activeThread.json();
  expect(thread.context.monitorId).toBe(monitor.id);
  expect(thread.context).not.toHaveProperty("observationId");
  await page
    .getByRole("button", { name: "Đóng Trợ lý GFL", exact: true })
    .click();
  await nav(page, "Tìm phương án");
  await page.route("**/api/carriers/search", (r) =>
    r.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: "Database unavailable" }),
    }),
  );
  const failed = page.waitForResponse((r) =>
    r.url().endsWith("/api/carriers/search"),
  );
  await page
    .getByRole("button", { name: /Tìm phương án/ })
    .last()
    .click();
  expect((await failed).status()).toBe(503);
  await expect(
    page.getByRole("button", { name: "Tạo báo giá gửi khách", exact: true }),
  ).toHaveCount(0);
  await expect(page.getByText(marker, { exact: true })).toHaveCount(0);
  expect(
    await page.evaluate(
      () =>
        JSON.parse(localStorage.getItem("gfl_ocean_smart_requests_v2")!)[0].id,
    ),
  ).toBe("OFFLINE-DO-NOT-USE");
});
