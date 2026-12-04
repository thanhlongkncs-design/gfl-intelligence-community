import { testLabel } from "./testLabels";
import { test, expect, type Page } from "@playwright/test";
import { pickPort } from "./ports";
async function login(page: Page) {
  await page.goto("/");
  await page.getByLabel("Email", { exact: true }).fill("browser@gfl.test");
  await page.getByLabel("Mật khẩu").fill("B1-browser-test-password");
  await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
  await expect(page.getByRole("button", { name: "Tài khoản: browser@gfl.test", exact: true })).toBeVisible();
}
async function nav(page: Page) {
  await expect(page.getByRole('button',{name:'Tài khoản: browser@gfl.test',exact:true})).toBeVisible();
  const toggle = page.getByRole("button", { name: "Mở menu", exact: true });
  if (await toggle.isVisible()) await toggle.click();
  await page
    .getByRole("button", { name: "Booking & lô hàng", exact: true })
    .first()
    .click();
}
test("B3 standalone and issued-quote journeys with durable worker monitoring", async ({
  page,
  browser,
}, info) => {
  await login(page);
  await nav(page);
  await page.getByText("Ghi nhận lô hàng mới", { exact: true }).click();
  const reference = testLabel("Lô hàng độc lập Hamburg", info.project.name);
  await page.getByLabel("Mã lô hàng", { exact: true }).fill(reference);
  await page
    .getByLabel("Mã booking đã có", { exact: true })
    .fill("TEST-MANUAL-" + info.project.name);
  // Pick an existing fixture itinerary; no carrier call is made by monitoring jobs.
  const catalog = await page.request
    .get("/api/operations/monitoring/options")
    .then((r) => r.json());
  const option = catalog.find(
    (o: any) =>
      o.baseline.carrierCode === "HLCU" &&
      o.baseline.carrierServiceCode === "FE3",
  ).id;
  await page.getByLabel("Mốc lịch TEST", { exact: true }).selectOption(option!);
  await page.getByRole("button", { name: "Lưu lô hàng", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: reference, exact: true }),
  ).toBeVisible();
  const url = page.url();
  // Status editing is collapsed by default behind one explicit action.
  await page.getByText("Cập nhật thông tin & trạng thái lô hàng", { exact: true }).click();
  await page.getByLabel('Sửa mã booking',{exact:true}).fill('TEST-CORRECTED-'+info.project.name);
  await page
    .getByLabel("Trạng thái lô hàng", { exact: true })
    .selectOption("IN_TRANSIT");
  await page
    .getByLabel("Ghi nhận vòng đời", { exact: true })
    .fill("TEST staff status update");
  await page
    .getByRole("button", { name: "Lưu trạng thái", exact: true })
    .click();
  await expect(
    page.getByLabel("Trạng thái lô hàng", { exact: true }),
  ).toHaveValue("IN_TRANSIT");
  await page.reload();
  await expect(
    page.getByRole("heading", { name: reference, exact: true }),
  ).toBeVisible();
  await expect(
    page.getByLabel("Trạng thái lô hàng", { exact: true }),
  ).toHaveValue("IN_TRANSIT");
  await expect(page.getByLabel('Sửa mã booking',{exact:true})).toHaveValue('TEST-CORRECTED-'+info.project.name);
  const context = await browser.newContext({
    viewport: info.project.use.viewport,
  });
  const other = await context.newPage();
  await login(other);
  await other.goto(url);
  await other.reload();
  await expect(
    other.getByRole("heading", { name: reference, exact: true }),
  ).toBeVisible();

  await page
    .getByRole("button", { name: "Mở theo dõi lô hàng", exact: true })
    .click();
  await page.getByText("Nâng cao: sửa mốc theo dõi", { exact: true }).click();
  await page.getByLabel("ETA đã lưu", { exact: true }).fill("2026-11-25 15:00");
  await page
    .getByRole("button", { name: "Lưu mốc theo dõi", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Lưu mốc theo dõi", exact: true }),
  ).toBeEnabled();
  await page
    .getByRole("button", { name: "Kiểm tra lịch đã lưu", exact: true })
    .click();
  await expect(page.getByTestId("observation").first()).toBeVisible({
    timeout: 20000,
  });
  await expect(page.getByTestId("shipping-alert").first()).toBeVisible();
  await page
    .getByTestId("shipping-alert")
    .first()
    .locator("select")
    .selectOption("RESOLVED");
  await page
    .getByLabel("Ghi chú cảnh báo")
    .first()
    .fill("TEST staff reviewed schedule");
  const shipId=new URL(url).hash.split('=')[1];
  const currentMonitor=(await page.request.get('/api/operations/monitoring').then(r=>r.json())).find((m:any)=>m.shipment_id===shipId);
  const currentAlert=(await page.request.get(`/api/operations/monitoring/${currentMonitor.id}/history`).then(r=>r.json())).alerts[0];
  const otherSession=await other.request.get('/api/auth/session').then(r=>r.json());
  const changed=await other.request.put(`/api/operations/alerts/${currentAlert.id}`,{headers:{Origin:'http://127.0.0.1:3100','X-CSRF-Token':otherSession.csrfToken},data:{version:currentAlert.version,state:'REVIEWED',note:'Changed by independent browser session'}});
  expect(changed.status()).toBe(200);
  await expect(page.getByRole('button',{name:'Tải bản cảnh báo mới',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Lưu xử lý cảnh báo',exact:true}).first().click();
  await expect(page.getByTestId('shipping-alert').first().getByRole('alert')).toContainText('Cảnh báo đã thay đổi');
  await expect(page.getByLabel('Ghi chú cảnh báo').first()).toHaveValue('TEST staff reviewed schedule');
  page.once('dialog',dialog=>dialog.accept());
  await page.getByRole('button',{name:'Tải bản cảnh báo mới',exact:true}).click();
  await page.getByTestId('shipping-alert').first().locator('select').selectOption('RESOLVED');
  await page.getByLabel('Ghi chú cảnh báo').first().fill('TEST staff reviewed schedule');
  await page
    .getByRole("button", { name: "Lưu xử lý cảnh báo", exact: true })
    .first()
    .click();
  await expect(page.getByTestId("shipping-alert").first()).toContainText(
    "Đã xử lý",
  );
  const before = await page.getByTestId("observation").count();
  await page
    .getByRole("button", { name: "Kiểm tra lịch đã lưu", exact: true })
    .click();
  await expect(
    page.getByRole("status").filter({ hasText: "Đã kiểm tra" }),
  ).toBeVisible({ timeout: 20000 });
  expect(await page.getByTestId("observation").count()).toBe(before);
  // Explicit TEST issuance creates a historical revision for the optional-link UI journey.
  const session = await page.request
    .get("/api/auth/session")
    .then((r) => r.json());
  const qs = await page.request
    .get("/api/operations/quotes")
    .then((r) => r.json());
  const seeded=qs.find((r:any)=>r.fixture_origin==='b2:quote:sample');
  expect(seeded,'use the canonical fixture, not another journey’s mutable RFQ quote').toBeTruthy();
  const q = await page.request
    .get(`/api/operations/quotes/${seeded.id}`)
    .then((r) => r.json());
  let rev = q.revisions.find((r: any) => r.issued_at);
  if (!rev) {
    const r = q.revisions[0];
    const issued = await page.request.post(
      `/api/operations/quotes/${q.id}/issue`,
      {
        headers: {
          Origin: "http://127.0.0.1:3100",
          "X-CSRF-Token": session.csrfToken,
        },
        data: { revisionId: r.id, version: r.version },
      },
    );
    expect(issued.status()).toBe(200);
    rev = await issued.json();
  }
  // Reloaded HTML can precede the authenticated shell; navigation must wait for hydration.
  await page.route('**/api/auth/session',async route=>{
    await new Promise(resolve=>setTimeout(resolve,150));await route.continue();
  },{times:1});
  await page.reload();
  await nav(page);
  await page.getByText("Ghi nhận lô hàng mới", { exact: true }).click();
  await page
    .getByLabel("Khách hàng lô hàng", { exact: true })
    .selectOption(q.customer_id);
  await page
    .getByLabel("Báo giá liên kết", { exact: true })
    .selectOption(rev.id);
  const linked = reference + " linked";
  await page.getByLabel("Mã lô hàng", { exact: true }).fill(linked);
  await page.getByRole("button", { name: "Lưu lô hàng", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: linked, exact: true }),
  ).toBeVisible();
  await expect(page.getByText(/Báo giá:.*phiên bản/)).toBeVisible();
  await page.reload();
  await expect(
    page.getByRole("heading", { name: linked, exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await context.close();
});

test("manual shipment route correction through the edit form keeps versioned history", async ({ page }, info) => {
  await login(page);
  await nav(page);
  await page.getByText("Ghi nhận lô hàng mới", { exact: true }).click();
  const reference = testLabel("Lô hàng nhập nhầm cảng", info.project.name);
  await page.getByLabel("Mã lô hàng", { exact: true }).fill(reference);
  // The create form starts at VNHPH → DEHAM; staff meant Jeddah.
  await page.getByRole("button", { name: "Lưu lô hàng", exact: true }).click();
  await expect(page.getByRole("heading", { name: reference, exact: true })).toBeVisible();
  await expect(page.getByText(/VNHPH → DEHAM/).locator("visible=true").first()).toBeVisible();
  await page.getByText("Cập nhật thông tin & trạng thái lô hàng", { exact: true }).click();
  await pickPort(page.getByLabel("Sửa cảng đến", { exact: true }), "SAJED");
  await page.getByLabel("Ghi nhận vòng đời", { exact: true }).fill("TEST sửa cảng đến nhập nhầm");
  await page.getByRole("button", { name: "Lưu trạng thái", exact: true }).click();
  await expect(page.getByText(/VNHPH → SAJED/).locator("visible=true").first()).toBeVisible();
  await page.reload();
  await expect(page.getByText(/VNHPH → SAJED/).locator("visible=true").first()).toBeVisible();
  // History keeps both facts: the correction row names the previous and the new route.
  await page.getByText(/^Lịch sử vòng đời/).click();
  await expect(page.getByText(/Tuyến VNHPH → DEHAM đổi thành VNHPH → SAJED/)).toBeVisible();
  // Its monitor can be stopped with one button (no need to edit the baseline form).
  await page.getByRole("button", { name: "Mở theo dõi lô hàng", exact: true }).click();
  await page.getByRole("button", { name: "Bỏ theo dõi", exact: true }).click();
  await expect(page.getByRole("button", { name: "Bỏ theo dõi", exact: true })).toHaveCount(0);
  // Unwatched: out of the active list, kept in History where it can be watched again.
  await expect(page.getByRole("button", { name: "Theo dõi lại", exact: true })).toBeVisible();
  const watchId = new URL(page.url()).hash.match(/monitor=([0-9a-f-]{36})/)?.[1];
  expect(watchId).toBeTruthy();
  await expect(page.getByTestId(`monitor-${watchId}`)).toHaveCount(0);
  await page.getByRole("button", { name: /^Lịch sử/ }).click();
  await expect(page.getByTestId(`monitor-${watchId}`)).toHaveCount(1);
});
