/**
 * Shipment Index (TEST/MOCK, desktop + mobile): bounded search/filter/pagination,
 * page-aligned stored T&T, stable selection and deep links, stale/failed requests,
 * and no carrier calls. Rows are seeded with SQL (unique tag per run and project).
 */
import { randomUUID } from "node:crypto";
import { test, expect, type Page } from "@playwright/test";
import { openDatabase } from "../backend/db.ts";

const COUNT = 60;
const booking = { carrierCode: "HLCU", kind: "BOOKING", value: "97000003" };

async function seed(project: string) {
  const pool = openDatabase(process.env.TEST_DATABASE_URL!);
  try {
    const customer = (
      await pool.query("SELECT id FROM gfl_customers WHERE data_kind='TEST' ORDER BY name LIMIT 1")
    ).rows[0].id;
    // Alphabetic tag: a numeric row token (e.g. 012) must not also match the random prefix.
    const tag = `IDX${project[0].toUpperCase()}${randomUUID().slice(0, 5).replace(/[0-9a-f]/g, c=>String.fromCharCode(65+parseInt(c,16)))}`;
    // Old timestamps keep these rows behind the rows other specs create "now" (they must
    // stay on the first page of the shared test database); every three rows share one
    // timestamp (ties). Rows 1..COUNT, then DEEP last, always beyond the first page.
    await pool.query(
      `INSERT INTO gfl_shipments(id,customer_id,reference,pol_code,pod_code,status,data_kind,created_at,updated_at)
       SELECT gen_random_uuid(),$1,$2||' '||lpad(n::text,3,'0'),'VNHPH',(ARRAY['DEHAM','NLRTM'])[1+n%2],
              CASE WHEN n=7 THEN 'COMPLETED' ELSE 'BOOKED' END,'TEST',
              timestamptz '2001-01-01' - ((n/3)||' seconds')::interval, timestamptz '2001-01-01'
       FROM generate_series(1,$3) n`,
      [customer, tag, COUNT],
    );
    const deep = randomUUID(),
      foreign = randomUUID(),
      liveCustomer = randomUUID();
    await pool.query(
      "INSERT INTO gfl_shipments(id,customer_id,reference,pol_code,pod_code,data_kind,created_at) VALUES($1,$2,$3,'VNSGN','USLAX','TEST',timestamptz '2000-01-01')",
      [deep, customer, `${tag} DEEP`],
    );
    // A shipment of another data kind: never listed, never openable.
    await pool.query("INSERT INTO gfl_customers(id,name,data_kind) VALUES($1,$2,'LIVE')", [liveCustomer, `Live ${tag}`]);
    await pool.query(
      "INSERT INTO gfl_shipments(id,customer_id,reference,pol_code,pod_code,data_kind) VALUES($1,$2,$3,'VNHPH','DEHAM','LIVE')",
      [foreign, liveCustomer, `${tag} LIVE`],
    );
    // Row 3 has an attached reference whose latest refresh failed: stored attention.
    const flagged = (
      await pool.query("SELECT id FROM gfl_shipments WHERE reference=$1", [`${tag} 003`])
    ).rows[0].id;
    const ref = { ...booking, value: `IDX${tag.slice(3)}` };
    await pool.query("UPDATE gfl_shipments SET tracking_references=$2 WHERE id=$1", [flagged, JSON.stringify([ref])]);
    await pool.query(
      "INSERT INTO gfl_tracking_refreshes(shipment_id,data_kind,source_mode,reference,full_refresh,received_at,http_status,config_fingerprint,current_events,outcome,message) VALUES($1,'TEST','MOCK',$2,true,now(),503,'e2e-seed','[]','FAILED','Dịch vụ T&T tạm thời không phản hồi')",
      [flagged, JSON.stringify(ref)],
    );
    return { tag, deep, foreign };
  } finally {
    await pool.end();
  }
}

async function login(page: Page) {
  await page.goto("/");
  await page.getByLabel("Email", { exact: true }).fill("browser@gfl.test");
  await page.getByLabel("Mật khẩu").fill("B1-browser-test-password");
  await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
  await expect(page.getByRole("button", { name: "Tài khoản: browser@gfl.test", exact: true })).toBeVisible();
}
async function openShipments(page: Page) {
  const toggle = page.getByRole("button", { name: "Mở menu", exact: true });
  if (await toggle.isVisible()) await toggle.click();
  await page.getByRole("button", { name: "Booking & lô hàng", exact: true }).first().click();
}
const noOverflow = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
// Result rows only: the selected shipment may additionally be pinned above them.
const rows = (page: Page) => page.getByTestId("shipment-results").locator("[data-shipment-id]");
const rowIds = async (page: Page) =>
  rows(page).evaluateAll((els) => els.map((e) => e.getAttribute("data-shipment-id")!));

test("Shipment Index: search, filters, keyset pages, page-aligned T&T, selection and deep links", async ({ page }, info) => {
  test.setTimeout(120_000);
  const { tag, deep, foreign } = await seed(info.project.name);
  const refreshPosts: string[] = [];
  const summaryRequests: string[][] = [];
  const listed = new Set<string>(); // every id an index page returned
  page.on("response", async (r) => {
    if (new URL(r.url()).pathname === "/api/operations/shipments/index" && r.ok())
      for (const item of (await r.json().catch(() => ({ items: [] }))).items) listed.add(item.id);
  });
  page.on("request", (r) => {
    const url = new URL(r.url());
    if (r.method() === "POST" && /\/tracking\/refresh$/.test(url.pathname)) refreshPosts.push(r.url());
    if (url.pathname === "/api/shipments/tracking/situations")
      summaryRequests.push((url.searchParams.get("ids") || "").split(",").filter(Boolean));
  });
  const index = page.getByTestId("shipment-index");
  const search = page.getByRole("searchbox", { name: "Tìm lô hàng" });
  const count = page.getByTestId("shipment-index-count");

  await login(page);
  await openShipments(page);

  // First page is bounded; the rest is one explicit action away.
  await expect(index).toBeVisible();
  await expect(rows(page).first()).toBeVisible();
  expect(await rows(page).count()).toBeLessThanOrEqual(25);
  await expect(index.getByRole("button", { name: "Tải thêm lô hàng" })).toBeVisible();
  // The header count is the stored total, never the page size.
  const all = await page.request.get("/api/operations/shipments").then((r) => r.json());
  await expect(page.getByRole("group", { name: "Chỉ số" })).toContainText(`${all.length} lô hàng đã lưu`);

  // Search is server-side: only this run's rows, three pages of results.
  await search.fill(tag);
  await expect(count).toHaveText(`${COUNT + 1} kết quả / ${all.length} lô hàng`);
  await expect(rows(page)).toHaveCount(25);
  const more = index.getByRole("button", { name: "Tải thêm lô hàng" });
  await more.click();
  await expect(rows(page)).toHaveCount(50);
  await more.click();
  await expect(rows(page)).toHaveCount(COUNT + 1);
  await expect(more).toHaveCount(0);
  const ids = await rowIds(page);
  expect(new Set(ids).size, "no row repeated across pages").toBe(ids.length);
  // Newest-first with ties: deterministic, the oldest seeded row (DEEP) last.
  await expect(rows(page).last()).toContainText(`${tag} DEEP`);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  // T&T summaries are page-aligned: only ids of pages the list returned, in bounded
  // requests, covering every row on screen; and no carrier call.
  const requested = summaryRequests.flat();
  expect(summaryRequests.every((r) => r.length >= 1 && r.length <= 30)).toBe(true);
  for (const id of requested) expect(listed, "no summary for an id the list never returned").toContain(id);
  for (const id of ids) expect(requested, "every visible row got its summary").toContain(id);
  expect(refreshPosts).toHaveLength(0);

  // Lifecycle filter, route search and the stored needs-attention filter.
  await page.getByLabel("Lọc theo trạng thái").selectOption("CLOSED");
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page).first()).toContainText(`${tag} 007`);
  await expect(rows(page).first()).toContainText("Hoàn thành");
  await page.getByLabel("Lọc theo trạng thái").selectOption("ALL");
  await expect(rows(page)).toHaveCount(25);
  await search.fill(`${tag} nlrtm`);
  await expect(count).toContainText(`${COUNT / 2} kết quả`);
  await search.fill(tag);
  await page.getByRole("button", { name: "Cần xử lý", exact: true }).click();
  await expect(rows(page)).toHaveCount(1);
  const attention = rows(page).first();
  await expect(attention).toContainText(`${tag} 003`);
  await expect(attention.getByTestId("shipment-exception-line").or(attention.getByTestId("shipment-attention-line"))).toBeVisible();
  await page.getByRole("button", { name: "Cần xử lý", exact: true }).click();

  // Empty result: explicit state, one action to recover.
  await search.fill(`${tag} không-có-lô-này`);
  // A previous debounce commit must not replace a newer typed draft.
  await expect(search).toHaveValue(`${tag} không-có-lô-này`);
  await expect(page.getByText("Không có lô hàng phù hợp")).toBeVisible();
  await page.getByRole("button", { name: "Xóa bộ lọc" }).click();
  await expect(search).toHaveValue("");
  await expect(rows(page).first()).toBeVisible();

  // Selection: reachable by keyboard, readable, mirrored in the URL; survives a filter change.
  await search.fill(`${tag} 011`);
  await expect(rows(page)).toHaveCount(1);
  const row = rows(page).first();
  await row.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("shipment-detail").getByRole("heading", { level: 2 })).toHaveText(`${tag} 011`);
  await expect(row).toHaveAttribute("aria-current", "true");
  await expect(page).toHaveURL(/#shipment=[0-9a-f-]{36}$/);
  await search.fill(`${tag} 012`);
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page).first()).toContainText(`${tag} 012`);
  await expect(page.getByTestId("shipment-detail").getByRole("heading", { level: 2 })).toHaveText(`${tag} 011`);
  await expect(page.getByTestId("shipment-pinned")).toContainText(`${tag} 011`);

  // Deep link to a shipment on a later page: resolved by id, never replaced by the first result.
  await page.goto(`/#shipment=${deep}`);
  await page.reload();
  await expect(page.getByTestId("shipment-detail").getByRole("heading", { level: 2 })).toHaveText(`${tag} DEEP`);
  await expect(page.getByTestId("shipment-pinned")).toContainText(`${tag} DEEP`);
  expect(await rowIds(page)).not.toContain(deep);
  await expect(page).toHaveURL(new RegExp(`#shipment=${deep}$`));
  // An id of another data kind is not openable and does not fall back to another shipment.
  await page.goto(`/#shipment=${foreign}`);
  await page.reload();
  await expect(page.getByRole("alert").filter({ hasText: "Không tìm thấy lô hàng" })).toBeVisible();
  await expect(page.getByTestId("shipment-detail")).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`#shipment=${foreign}$`));
  await expect(rows(page).filter({ hasText: `${tag} LIVE` })).toHaveCount(0);

  expect(refreshPosts, "browsing, searching and selecting never call the carrier").toHaveLength(0);
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath("shipment-index-deep-link.png") });
});

test("Shipment Index: stale responses are dropped; list, load-more and summary failures are independent and recoverable", async ({ page }, info) => {
  test.setTimeout(120_000);
  const { tag } = await seed(info.project.name);
  await login(page);
  const index = page.getByTestId("shipment-index");
  const search = page.getByRole("searchbox", { name: "Tìm lô hàng" });
  await openShipments(page);
  await expect(rows(page).first()).toBeVisible();

  // A slow response for an old query must never overwrite the newer query's list.
  await page.route("**/api/operations/shipments/index?*", async (route) => {
    if (route.request().url().includes("q=stale-slow")) await new Promise((r) => setTimeout(r, 2000));
    await route.continue();
  });
  await search.fill("stale-slow");
  await expect(page.getByTestId("shipment-index-count")).toHaveText("Đang tải…", { timeout: 5000 });
  await search.fill(`${tag} 02`);
  await expect(rows(page).first()).toContainText(tag);
  await page.waitForTimeout(2600);
  await expect(page.getByText("Không có lô hàng phù hợp")).toHaveCount(0);
  await expect(rows(page).first()).toContainText(tag);
  await page.unroute("**/api/operations/shipments/index?*");

  // Failed list read: explicit error, nothing stale shown, retry recovers.
  await page.route("**/api/operations/shipments/index?*", (route) => route.fulfill({ status: 500, body: "{}" }), { times: 1 });
  await search.fill(`${tag} 003`);
  const failure = page.getByTestId("shipment-index-error");
  await expect(failure).toContainText("Chưa tải được danh sách lô hàng");
  await expect(rows(page)).toHaveCount(0);
  await failure.getByRole("button", { name: "Thử lại" }).click();
  await expect(rows(page)).toHaveCount(1);

  // Failed load-more keeps the rows already shown and can be retried.
  await search.fill(tag);
  await expect(rows(page)).toHaveCount(25);
  await page.route("**/api/operations/shipments/index?*cursor=*", (route) => route.fulfill({ status: 500, body: "{}" }), { times: 1 });
  await index.getByRole("button", { name: "Tải thêm lô hàng" }).click();
  await expect(index.getByRole("alert")).toBeVisible();
  await expect(rows(page)).toHaveCount(25);
  await index.getByRole("button", { name: "Tải thêm lô hàng" }).click();
  await expect(rows(page)).toHaveCount(50);

  // Summary outage: rows stay, the outage is explicit, retry reads stored data only.
  await page.route("**/api/shipments/tracking/situations?*", (route) => route.fulfill({ status: 500, body: "{}" }), { times: 1 });
  await page.getByRole("button", { name: "Làm mới dữ liệu" }).click();
  await expect(page.getByTestId("tracking-summary-unavailable")).toContainText("Chưa tải được tình hình T&T");
  await expect(rows(page).first()).toBeVisible();
  await page.getByTestId("tracking-summary-unavailable").getByRole("button", { name: "Tải lại T&T" }).click();
  await expect(page.getByTestId("tracking-summary-unavailable")).toHaveCount(0);
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath("shipment-index-states.png") });
});
