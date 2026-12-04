/**
 * Smart Alerts batch A: the Watchlist journey a staff member uses every day.
 * Repeated saves never duplicate, unwatch leaves the active list at once (undo-able),
 * History keeps it, and the same screen works from phone to ultra-wide widths.
 */
import { randomUUID } from "node:crypto";
import { test, expect, type Page } from "@playwright/test";
import { pickPort } from './ports';
import { openDatabase } from '../backend/db.ts';

test.use({ actionTimeout: 15000 });

async function login(page: Page) {
  await page.goto("/");
  await page.getByLabel("Email", { exact: true }).fill("browser@gfl.test");
  await page.getByLabel("Mật khẩu").fill("B1-browser-test-password");
  await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
  await expect(page.getByRole("button", { name: "Tài khoản: browser@gfl.test", exact: true })).toBeVisible();
}
async function openWatchlist(page: Page) {
  const menu = page.getByRole("button", { name: "Mở menu", exact: true });
  if (await menu.isVisible()) await menu.click();
  await page
    .getByRole("navigation", { name: "Điều hướng chính" })
    .getByRole("button", { name: /^Theo dõi & Cảnh báo/ })
    .click();
  await expect(page.getByRole("heading", { name: "Theo dõi & Cảnh báo", level: 1 })).toBeVisible();
}
const noOverflow = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

test('flexible watch settings: custom cadence, price modes, cut-off chips and durable personal preferences',async ({page},info)=>{
  await login(page);
  const session=await page.request.get('/api/auth/session').then(r=>r.json());
  const headers={'X-CSRF-Token':session.csrfToken,Origin:'http://127.0.0.1:3100'};
  const created=await page.request.post('/api/operations/monitoring',{headers,data:{
    baseline:{carrierCode:'HLCU',vesselName:`UX ${info.project.name}`,voyage:randomUUID().slice(0,8),polCode:'VNHPH',podCode:'DEHAM',baselineEtd:'2027-01-05 10:00'},
    request:{equipmentType:'40HC',quantity:1,cargoGrossWeightKg:20000,receiptType:'CY',deliveryType:'CY',productType:'QUICK_QUOTES'},
  }});
  expect(created.status()).toBe(201);const monitor=await created.json();
  await page.goto(`/#monitor=${monitor.id}`);
  await expect(page.getByTestId('monitor-detail')).toBeVisible();
  await page.getByTestId('watch-settings').locator('summary').click();
  await expect(page.getByTestId('watch-settings').locator('summary')).toHaveAccessibleName('Cài đặt theo dõi');
  await expect(page.getByTestId('watch-settings').locator('summary svg.lucide-bell')).toHaveCount(1);
  const form=page.getByRole('form',{name:'Cài đặt theo dõi',exact:true});
  await expect(form).toContainText('Nhắc tôi trước hạn đã chọn: 24 giờ và 4 giờ.');
  await expect(form).toContainText('Tự kiểm tra LIVE (admin cài đặt): đang tắt.');
  await expect(form.getByLabel('Chu kỳ kiểm tra',{exact:true})).toHaveValue('360');
  await expect(form.getByLabel('Chu kỳ kiểm tra',{exact:true}).locator('option[value="360"]')).toHaveText('Mỗi 6 giờ');
  await expect(form.getByLabel('Chu kỳ kiểm tra',{exact:true}).locator('option[value="1440"]')).toHaveText('Mỗi 24 giờ');
  await form.getByLabel('Chu kỳ kiểm tra',{exact:true}).selectOption('custom');
  await form.getByLabel('Số phút tùy chỉnh').fill('14');
  await form.getByRole('button',{name:'Lưu cài đặt',exact:true}).click();
  await expect(form.getByRole('alert')).toContainText('15 phút');
  await form.getByLabel('Số phút tùy chỉnh').fill('75');
  await expect(form).toContainText('Yêu cầu của tôi: 1 giờ 15 phút.');
  await form.getByRole('radio',{name:'Mọi thay đổi giá',exact:true}).check();
  await expect(form.getByLabel('Ngưỡng báo giá',{exact:true})).toHaveCount(0);
  for (const label of ['VGM','CY / FCL closing','Khác / Chưa phân loại']) await form.getByRole('checkbox',{name:label,exact:true}).uncheck();
  await form.getByRole('button',{name:'48 giờ',exact:true}).click();
  await form.getByRole('button',{name:'4 giờ',exact:true}).click();
  await expect(form).toContainText('Nhắc tôi trước hạn đã chọn: 48 giờ và 24 giờ.');
  // A failed Watchlist PATCH must reach the form, retaining every edit for an explicit retry.
  await page.route(`**/api/operations/monitoring/${monitor.id}/subscription`, async route => {
    if (route.request().method() !== 'PATCH') return route.continue();
    await route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'Chưa lưu được cấu hình thử nghiệm. Vui lòng thử lại.'})});
  }, {times:1});
  await form.getByRole('button',{name:'Lưu cài đặt',exact:true}).click();
  await expect(form.getByRole('alert')).toContainText('Dịch vụ tạm thời chưa sẵn sàng');
  await expect(page.getByText('Đã lưu cài đặt theo dõi của bạn (không ảnh hưởng người khác).',{exact:true})).toHaveCount(0);
  await expect(form.getByLabel('Số phút tùy chỉnh')).toHaveValue('75');
  await expect(form.getByRole('radio',{name:'Mọi thay đổi giá',exact:true})).toBeChecked();
  await expect(form.getByRole('checkbox',{name:'VGM',exact:true})).not.toBeChecked();
  await expect(form.getByRole('button',{name:'48 giờ',exact:true})).toHaveAttribute('aria-pressed','true');
  const unchanged=await page.request.get(`/api/operations/monitoring/${monitor.id}`).then(r=>r.json());
  expect(unchanged.settings).toEqual(monitor.settings);
  await form.getByRole('button',{name:'Lưu cài đặt',exact:true}).click();
  await expect(page.getByText('Đã lưu cài đặt theo dõi của bạn (không ảnh hưởng người khác).',{exact:true})).toBeVisible();
  await expect(form.getByRole('alert')).toHaveCount(0);
  const saved=await page.request.get(`/api/operations/monitoring/${monitor.id}`).then(r=>r.json());
  expect(saved.settings).toMatchObject({intervalMinutes:75,priceAlertMode:'ALL_CHANGES',cutoffCategories:['SI','DG'],deadlineOffsetsHours:[48,24]});
  // Shared SI/VGM evidence stays auditable, while only the selected SI enters personal work.
  const pool=openDatabase(process.env.TEST_DATABASE_URL!);
  try {
    const observation=randomUUID();
    await pool.query("INSERT INTO gfl_observations(id,monitor_id,baseline_version,source_hash,baseline,published,result,source_mode) SELECT $1,id,version,'ui-cutoffs',baseline,'{}','{}','MOCK' FROM gfl_monitors WHERE id=$2",[observation,monitor.id]);
    for (const key of ['DOC','VGM']) await pool.query(
      "INSERT INTO gfl_alerts(id,monitor_id,observation_id,baseline_version,result_hash,result) SELECT $1,id,$3,version,$4,$5 FROM gfl_monitors WHERE id=$2",
      [randomUUID(),monitor.id,observation,key,{kind:'WATCH',status:'CUTOFF_CHANGED',summaryVi:`${key}: hạn chót thử nghiệm thay đổi`,data:{key}}]);
  } finally { await pool.end(); }
  await page.reload();
  await expect(page.getByTestId('shipping-alert')).toHaveCount(1);
  await expect(page.getByTestId('shipping-alert')).toContainText('DOC: hạn chót thử nghiệm thay đổi');
  const audit=page.getByTestId('shared-alert-history');
  await expect(audit.getByText('VGM: hạn chót thử nghiệm thay đổi',{exact:false})).not.toBeVisible();
  await audit.locator('summary').click();
  await expect(audit).toContainText('VGM: hạn chót thử nghiệm thay đổi');
  await expect(audit.locator('form')).toHaveCount(0);
  await page.getByTestId('watch-settings').locator('summary').click();
  await expect(form.getByLabel('Số phút tùy chỉnh')).toHaveValue('75');
  await expect(form.getByRole('radio',{name:'Mọi thay đổi giá',exact:true})).toBeChecked();
  await form.getByRole('radio',{name:'Chỉ thay đổi có giá / hết giá',exact:true}).check();
  await expect(form.getByLabel('Ngưỡng báo giá',{exact:true})).toHaveCount(0);
  await form.getByRole('radio',{name:'Theo ngưỡng phần trăm',exact:true}).check();
  await expect(form.getByLabel('Ngưỡng báo giá',{exact:true})).toBeVisible();
  await form.getByRole('checkbox',{name:'SI / Chứng từ',exact:true}).uncheck();
  await form.getByRole('checkbox',{name:'DG / Hàng nguy hiểm',exact:true}).uncheck();
  await expect(form).toContainText('Chưa chọn hạn chót; không nhận cảnh báo đổi hạn hoặc nhắc hạn.');
  await expect(form.getByRole('button',{name:'24 giờ',exact:true})).toBeDisabled();
  await form.getByRole('checkbox',{name:'Thay đổi giá (có giá, tăng, giảm, hết giá, phương án rẻ hơn)',exact:true}).uncheck();
  await expect(form.getByRole('radio')).toHaveCount(0);
  await expect(form.getByLabel('Ngưỡng báo giá',{exact:true})).toHaveCount(0);
  await form.getByRole('button',{name:'Lưu cài đặt',exact:true}).click();
  await expect.poll(async()=> (await page.request.get(`/api/operations/monitoring/${monitor.id}`).then(r=>r.json())).settings.cutoffCategories).toEqual([]);
  await expect(page.getByTestId('shipping-alert')).toHaveCount(0);
  await noOverflow(page);
  await page.screenshot({path:info.outputPath('watch-settings-flexible.png')});
  // The same form and bell stay usable in Planner, including the viewport drawer.
  const menu=page.getByRole('button',{name:'Mở menu',exact:true});
  if (await menu.isVisible()) await menu.click();
  await page.getByRole('navigation',{name:'Điều hướng chính'}).getByRole('button',{name:'Tìm phương án',exact:true}).click();
  await pickPort(page.locator('#planner-polCode'),'VNHPH');
  await pickPort(page.locator('#planner-podCode'),'DEHAM');
  await page.locator('#planner-containerQuantity').selectOption('1');
  await page.locator('#planner-etdFrom').fill(new Date(Date.now()+5*86400000).toISOString().slice(0,10));
  await page.getByRole('region',{name:'Điều kiện tìm kiếm'}).getByRole('button',{name:'Tìm phương án',exact:true}).click();
  const card=page.locator('[data-option-id]').first();
  const bell=card.getByRole('button',{name:'Cài đặt theo dõi',exact:true});
  await expect(bell.locator('svg.lucide-bell')).toHaveCount(1);
  await bell.click();
  const dialog=page.getByRole('dialog',{name:'Cài đặt theo dõi',exact:true});
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAttribute('aria-modal', 'true');
  const save = dialog.getByRole('button', {name: /^(Lưu cài đặt|Theo dõi với cài đặt này)$/});
  await expect(save).toBeInViewport();
  await save.focus();
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('button', {name:'Đóng cài đặt theo dõi',exact:true})).toBeFocused();
  await expect(dialog.getByLabel('Tần suất theo dõi')).not.toBeVisible();
  await page.screenshot({path:info.outputPath('planner-watch-drawer.png')});
  await dialog.getByText('Thông tin giám sát và giới hạn nguồn', {exact:true}).click();
  await dialog.getByLabel('Chu kỳ kiểm tra',{exact:true}).selectOption('30');
  await expect(dialog.getByLabel('Tần suất theo dõi')).toContainText('Yêu cầu của tôi: 30 phút.');
  const box = (await dialog.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(page.viewportSize()!.height);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  await noOverflow(page);
  await page.screenshot({path:info.outputPath('planner-watch-settings-flexible.png')});
  await save.click();
  await expect(dialog).toHaveCount(0);
  await expect(bell).toBeFocused();
  await bell.click();
  await expect(dialog.getByLabel('Chu kỳ kiểm tra',{exact:true})).toHaveValue('30');
  await dialog.getByRole('button',{name:'Đóng cài đặt theo dõi',exact:true}).click();
  await expect(bell).toBeFocused();
  await bell.click();
  await dialog.getByLabel('Chu kỳ kiểm tra',{exact:true}).focus();
  await dialog.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(bell).toBeFocused();
});

test("watch once, unwatch to History, undo, bulk cleanup and responsive layout", async ({ page }, info) => {
  test.setTimeout(90_000);
  const voyage = `W${randomUUID().slice(0, 6)}`;
  const baseline = {
    carrierCode: "HLCU",
    vesselName: `WATCH ${info.project.name.toUpperCase()}`,
    voyage,
    polCode: "VNHPH",
    podCode: "DEHAM",
    baselineEtd: "2027-01-05 10:00",
  };
  await login(page);
  const session = await page.request.get("/api/auth/session").then((r) => r.json());
  const headers = { "X-CSRF-Token": session.csrfToken, Origin: "http://127.0.0.1:3100" };
  // Saving the same option again (as a double click or a second search would) is idempotent.
  const first = await page.request.post("/api/operations/monitoring", { headers, data: { baseline } });
  expect(first.status()).toBe(201);
  const monitor = await first.json();
  const repeated = await Promise.all(
    [1, 2, 3].map(() => page.request.post("/api/operations/monitoring", { headers, data: { baseline } })),
  );
  for (const r of repeated) expect((await r.json()).id).toBe(monitor.id);

  await openWatchlist(page);
  const row = page.getByTestId(`monitor-${monitor.id}`);
  await expect(page.getByTestId("watch-list").locator(`[data-testid^="monitor-"]`).filter({ hasText: voyage })).toHaveCount(1);
  await row.click();
  await expect(page.getByTestId("monitor-detail")).toContainText(baseline.vesselName);
  await noOverflow(page);

  // Unwatch: the row leaves the active list at once and an undo is offered.
  await page.getByRole("button", { name: "Bỏ theo dõi", exact: true }).click();
  await expect(row).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "Đã bỏ theo dõi" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Theo dõi lại", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Hoàn tác", exact: true }).click();
  await expect(row).toHaveCount(1);

  // Unwatch again: it is kept in History (searchable) and can be watched again in one click.
  await row.click();
  await page.getByRole("button", { name: "Bỏ theo dõi", exact: true }).click();
  await expect(row).toHaveCount(0);
  await page.getByRole("button", { name: /^Lịch sử/ }).click();
  await page.getByLabel("Tìm theo dõi", { exact: true }).fill(voyage);
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("Đã bỏ theo dõi");
  await row.click();
  // Hold the write until the active view has loaded without the closed watch.
  // When the write finishes, the active view must refresh, not the old History view.
  let releaseResume!: () => void;
  const allowResume = new Promise<void>((resolve) => { releaseResume = resolve; });
  await page.route(`**/api/operations/monitoring/${monitor.id}/subscription`, async (route) => {
    await allowResume;
    await route.continue();
  }, { times: 1 });
  try {
    await page.getByRole("button", { name: "Theo dõi lại", exact: true }).click();
    const activeRead = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === "/api/operations/monitoring" &&
        url.searchParams.get("view") === "active" && url.searchParams.get("q") === voyage;
    });
    await page.getByRole("button", { name: /^Đang theo dõi/ }).click();
    await page.getByLabel("Tìm theo dõi", { exact: true }).fill(voyage);
    expect(await (await activeRead).json()).toEqual([]);
    await expect(row).toHaveCount(0);
  } finally {
    releaseResume();
  }
  await expect(row).toHaveCount(1);
  // Still exactly one row for that option after all the toggling.
  const all = await page.request.get("/api/operations/monitoring?view=active&q=" + voyage).then((r) => r.json());
  expect(all.filter((m: { id: string }) => m.id === monitor.id)).toHaveLength(1);

  // Bulk: select, unwatch, then undo everything in one go.
  await page.getByRole("button", { name: "Chọn nhiều", exact: true }).click();
  await page.getByLabel("Chọn tất cả", { exact: true }).check();
  await page.getByRole("group", { name: "Thao tác hàng loạt" }).getByRole("button", { name: "Bỏ theo dõi", exact: true }).click();
  await expect(row).toHaveCount(0);
  await page.getByRole("button", { name: "Hoàn tác", exact: true }).click();
  await expect(row).toHaveCount(1);
  await noOverflow(page);
});

test("watchlist and booking layouts fit phone, laptop, Full HD and 2K widths, with Copilot open", async ({ page }, info) => {
  test.setTimeout(90_000);
  await login(page);
  const sizes =
    info.project.name === "mobile"
      ? [{ width: 390, height: 844 }]
      : [
          { width: 1366, height: 800 },
          { width: 1920, height: 1000 },
          { width: 2560, height: 1300 },
        ];
  for (const size of sizes) {
    await page.setViewportSize(size);
    for (const label of ["Theo dõi & Cảnh báo", "Booking & lô hàng"]) {
      const menu = page.getByRole("button", { name: "Mở menu", exact: true });
      if (await menu.isVisible()) await menu.click();
      await page
        .getByRole("navigation", { name: "Điều hướng chính" })
        .getByRole("button", { name: new RegExp("^" + label) })
        .click();
      await expect(page.getByRole("heading", { name: label, level: 1 })).toBeVisible();
      await noOverflow(page);
      // The page uses the wide screen: content is wider than the old 1480px cap at 2K.
      if (size.width === 2560) {
        const width = await page.locator("main .gfl-workspace").evaluate((el) => el.getBoundingClientRect().width);
        expect(width).toBeGreaterThan(1500);
      }
    }
  }
  // Docked Copilot narrows the container, never the page: no overflow either.
  const launcher = page.getByRole("button", { name: "Mở Trợ lý GFL", exact: true });
  if (await launcher.isVisible()) {
    await launcher.click();
    await noOverflow(page);
  }
});

test("active and history lists stay navigable beyond one page (Tải thêm, search narrows)", async ({ page }, info) => {
  test.setTimeout(120_000);
  await login(page);
  const session = await page.request.get("/api/auth/session").then((r) => r.json());
  const headers = { "X-CSRF-Token": session.csrfToken, Origin: "http://127.0.0.1:3100" };
  const prefix = `PG${info.project.name[0]}${randomUUID().slice(0, 4)}`;
  const created: string[] = [];
  for (let batch = 0; batch < 8; batch++) {
    const rows = await Promise.all(
      Array.from({ length: 14 }, async (_, k) => {
        const n = batch * 14 + k;
        const r = await page.request.post("/api/operations/monitoring", {
          headers,
          data: {
            baseline: {
              carrierCode: "HLCU",
              vesselName: "PAGED VESSEL",
              voyage: `${prefix}-${String(n).padStart(3, "0")}`,
              polCode: "VNHPH",
              podCode: "DEHAM",
              baselineEtd: "2027-02-01 10:00",
            },
          },
        });
        expect(r.status()).toBe(201);
        return (await r.json()).id as string;
      }),
    );
    created.push(...rows);
  }
  expect(created).toHaveLength(112);
  const rows = page.getByTestId("watch-list").locator('nav [data-testid^="monitor-"]');
  const more = page.getByRole("button", { name: "Tải thêm", exact: true });
  const loadAll = async () => {
    for (let i = 0; i < 10 && (await more.isVisible()); i++) {
      const before = await rows.count();
      await more.click();
      await expect.poll(() => rows.count()).toBeGreaterThan(before);
    }
    await expect(more).toHaveCount(0);
  };
  await openWatchlist(page);
  await expect(rows).toHaveCount(100); // first page only
  await expect(more).toBeVisible();
  await loadAll();
  expect(await rows.count()).toBeGreaterThanOrEqual(112);
  await expect(page.getByTestId(`monitor-${created.at(-1)}`)).toHaveCount(1); // beyond the first page
  // Search is server-side, so it reaches any item without paging.
  await page.getByLabel("Tìm theo dõi", { exact: true }).fill(`${prefix}-111`);
  await expect(rows).toHaveCount(1);
  await page.getByLabel("Tìm theo dõi", { exact: true }).fill("");

  // Unwatch them all (bulk is capped at 100 per request): History pages the same way.
  for (let i = 0; i < created.length; i += 100) {
    const r = await page.request.post("/api/operations/monitoring/bulk", {
      headers,
      data: { ids: created.slice(i, i + 100), action: "UNWATCH" },
    });
    expect((await r.json()).updated).toBe(Math.min(100, created.length - i));
  }
  await page.getByRole("button", { name: /^Lịch sử/ }).click();
  await expect.poll(() => rows.count()).toBe(100);
  await expect(more).toBeVisible();
  await loadAll();
  await expect(page.getByTestId(`monitor-${created[0]}`)).toHaveCount(1);
  await page.getByLabel("Tìm theo dõi", { exact: true }).fill(`${prefix}-005`);
  await expect(rows).toHaveCount(1);
  await noOverflow(page);
});

test("a slow answer for an older search never overwrites the newer result", async ({ page }, info) => {
  test.setTimeout(60_000);
  await login(page);
  const session = await page.request.get("/api/auth/session").then((r) => r.json());
  const headers = { "X-CSRF-Token": session.csrfToken, Origin: "http://127.0.0.1:3100" };
  const tag = `ST${info.project.name[0]}${randomUUID().slice(0, 4)}`;
  const ids: Record<string, string> = {};
  for (const name of ["AAA", "BBB"]) {
    const r = await page.request.post("/api/operations/monitoring", {
      headers,
      data: {
        baseline: { carrierCode: "HLCU", vesselName: "STALE VESSEL", voyage: `${tag}-${name}`, polCode: "VNHPH", podCode: "DEHAM", baselineEtd: "2027-03-01 10:00" },
      },
    });
    ids[name] = (await r.json()).id;
  }
  // The older query's answer is held back until after the newer query has already been shown.
  let releaseOld: () => void = () => {};
  const oldHeld = new Promise<void>((r) => (releaseOld = r));
  let held = 0;
  await page.route(/\/api\/operations\/monitoring\?.*q=[^&]*AAA/, async (route) => {
    held++;
    await oldHeld;
    await route.continue();
  });
  await openWatchlist(page);
  const rows = page.getByTestId("watch-list").locator('nav [data-testid^="monitor-"]');
  const search = page.getByLabel("Tìm theo dõi", { exact: true });
  await search.fill(`${tag}-AAA`);
  await page.waitForTimeout(500); // debounce passed: the AAA request is in flight (held)
  await expect.poll(() => held).toBe(1);
  await search.fill(`${tag}-BBB`);
  await expect(rows).toHaveCount(1);
  await expect(page.getByTestId(`monitor-${ids.BBB}`)).toHaveCount(1);
  releaseOld();
  await page.waitForTimeout(1500); // the late AAA answer arrives now
  // Immediate (non-retrying) checks: a later periodic refresh must not be able to hide an overwrite.
  expect(await rows.count()).toBe(1);
  expect(await page.getByTestId(`monitor-${ids.BBB}`).count()).toBe(1);
  expect(await page.getByTestId(`monitor-${ids.AAA}`).count()).toBe(0);
});
