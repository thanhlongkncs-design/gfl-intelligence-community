/**
 * B4b — Shipment situation & Track & Trace timeline (TEST/MOCK, desktop + mobile).
 * Evidence is seeded as a stored MOCK refresh (the same rows a manual refresh
 * writes) so the page renders the real server situation. Opening a shipment must
 * never call the carrier; only the explicit button does.
 */
import { test, expect, type Page, type Request, type Locator } from "@playwright/test";
import { seed } from "./trackingSeed.ts";
import { openDatabase } from "../backend/db.ts";
import type { ShipmentSituation } from "../shared/tracking.ts";
import { trackingEventLabel, formatTrackingTime, TRACKING_CLASSIFIER_LABELS } from "../shared/trackingPresentation.ts";

async function login(page: Page) {
  await page.goto("/");
  await page.getByLabel("Email", { exact: true }).fill("browser@gfl.test");
  await page.getByLabel("Mật khẩu").fill("B1-browser-test-password");
  await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
  await expect(page.getByRole("button", { name: "Tài khoản: browser@gfl.test", exact: true })).toBeVisible();
}
// The fixture is between its first actual departure and its first planned
// arrival at this instant, so all three compact milestone roles are distinct.
const compactTimelineTime = new Date("2026-11-12T12:00:00Z");

const noOverflow = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

/** The stored fixture spans real calendar dates; its next event changes with time.
 * Verify the rendered event/scope against the server, never a fixed vessel name. */
async function expectStoredNextMilestone(
  page: Page,
  card: Locator,
  shipment: string,
) {
  const response = await page.request.get(
    `/api/shipments/${shipment}/tracking`,
  );
  expect(response.status()).toBe(200);
  const { situation } = (await response.json()) as {
    situation: ShipmentSituation;
  };
  const next = situation.nextMilestone;
  const row = card
    .locator("dl > div")
    .filter({ hasText: /^Mốc tiếp theo/ })
    .locator("dd");
  if (!next) {
    await expect(row).toContainText("Chưa có mốc sắp tới");
    return;
  }
  await expect(row).toContainText(
    trackingEventLabel(next.code, next.emptyIndicator, next.facilityType),
  );
  await expect(row).toContainText(formatTrackingTime(next.at));
  await expect(row).toContainText(TRACKING_CLASSIFIER_LABELS[next.classifier]);
  if (next.location) await expect(row).toContainText(next.location);
  if (next.type === "TRANSPORT") {
    expect(next.vesselName).toBeTruthy();
    await expect(row).toContainText(`tàu ${next.vesselName}`);
  } else if (next.type === "EQUIPMENT") {
    expect(next.equipment).toBeTruthy();
    await expect(row).toContainText(`container ${next.equipment}`);
  } else await expect(row).toContainText("chứng từ");
}

test("shipment situation, reusable timeline, references and explicit manual T&T refresh", async ({ page }, info) => {
  test.setTimeout(90_000);
  const { tracked, untracked, tag, noPlan } = await seed(info.project.name);
  await page.clock.setFixedTime(compactTimelineTime);
  const refreshes: Request[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && /\/tracking\/refresh$/.test(new URL(r.url()).pathname)) refreshes.push(r);
  });
  await login(page);
  await page.goto(`/#shipment=${tracked}`);
  await page.reload();

  // List card: concise, evidenced situation (same server object). Without an issued
  // quotation the container total is unknown, so no shipment-wide location is claimed.
  const card = page.getByRole("button", { name: new RegExp(`T&T ${tag}`) });
  // List and detail share one primary ETA: the destination arrival (leg 2/2), with its source;
  // never the next leg's arrival (14/11 at MYTPP), and no coverage prose in the list.
  const line = card.getByTestId("shipment-situation-line");
  await expect(line).toHaveText("ETA cảng đích 06/12/2026 00:30 (UTC+3) (PLN · T&T)");
  await expect(card).not.toContainText("TEST");
  await expect(card).not.toContainText("Đang vận chuyển");
  await expect(
    page.getByRole("button", { name: new RegExp(`Chưa gắn mã ${tag}`) }).getByTestId("shipment-situation-line"),
  ).toHaveText("Chưa có T&T");

  // Detail: situation grid, source/freshness, timeline with ACT/PLN evidence labels.
  const panel = page.getByTestId("shipment-tracking");
  await expect(panel.getByTestId("shipment-situation")).toContainText("Chưa xác định cho toàn lô");
  await expect(panel.getByTestId("shipment-situation")).toContainText("Hãng có dữ liệu cho mã booking này");
  // Coverage is explained once, with its specific reason, in the always-visible attention list.
  await expect(panel.getByTestId("tracking-attention")).toContainText(/Chưa xác nhận vị trí\/trạng thái toàn lô|không tính vào trạng thái toàn lô/);
  await expect(panel).toContainText("TEST/MOCK · không phải dữ liệu hãng thật");
  await expect(panel).toContainText(/T&T quan sát \d+ phút trước/);
  // Same destination ETA and provenance as the list card; the leg-1 ETA only on its labelled port.
  const situationCard = panel.getByTestId("shipment-situation");
  await expect(situationCard).toContainText(/ETA cảng đích\s*06\/12\/2026 00:30 \(UTC\+3\)/);
  await expect(situationCard).toContainText("Kế hoạch từ T&T hãng (PLN)");
  await expect(situationCard).not.toContainText("chặng 1/2");
  await expect(panel.getByTestId("route-progress").getByRole("listitem").nth(1)).toContainText(/MYTPP.*ETA 14\/11\/2026 13:00 \(UTC\+8\)/);
  await expect(panel.getByTestId("timeline-leg")).toHaveCount(2);
  await expect(panel.getByTestId("timeline-leg").first()).toContainText("VNHPH → MYTPP");
  // Compact by default: latest movement ACT, next milestone, destination arrival.
  const milestones = panel.getByTestId("timeline-milestone");
  await expect(milestones).toHaveCount(3);
  // Status, ETA, attention and the explicit action sit in the first screen of the detail.
  const detailTop = (await page.getByTestId("shipment-detail").boundingBox())!.y;
  const actionTop = (await panel.getByRole("button", { name: "Cập nhật T&T" }).boundingBox())!.y;
  expect(actionTop - detailTop, "primary action within one viewport of the detail top").toBeLessThan(page.viewportSize()!.height);
  await expect(panel.getByTestId("tracking-attention")).toBeVisible();
  const expand = panel.getByRole("button", { name: "Xem tất cả 13 mốc (thêm 10)" });
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  await expand.click();
  await expect(milestones).toHaveCount(13);
  await expect(panel.getByRole("button", { name: "Thu gọn mốc sự kiện" })).toHaveAttribute("aria-expanded", "true");
  // Source is stated once for the panel; rows of the same mode do not repeat it.
  await expect(panel.locator('[data-testid="timeline-milestone"][data-classifier="ACT"]').first()).toContainText("Thực tế");
  await expect(panel.getByTestId("shipment-situation")).toContainText("TEST/MOCK · không phải dữ liệu hãng thật");
  await expect(panel.getByTestId("route-progress")).toContainText("MYTPP");
  await expect(panel).toContainText("10/11/2026 07:38 (UTC+7)");
  await expect(panel.getByText("Container chưa gắn vào lô").first()).toBeVisible();
  expect(refreshes, "opening a shipment never calls the carrier").toHaveLength(0);

  // Evidence utilization: factual EMPTY/LADEN labels, expandable carrier facts,
  // next-milestone source/scope, per-container rows and unattached containers.
  await expect(panel.getByText("Container rỗng ra khỏi depot · VNHPH")).toBeVisible();
  const loadMilestone = panel.getByTestId("timeline-milestone").filter({ hasText: "Xếp lên tàu · VNHPH" });
  await loadMilestone.getByText("Chi tiết").click();
  await expect(loadMilestone).toContainText("HHIT · cảng · HAIPHONG");
  await expect(loadMilestone).toContainText("có hàng · 45GP");
  await expect(loadMilestone).toContainText("Hãng tạo lúc");
  await expectStoredNextMilestone(page, situationCard, tracked);
  await expect(panel.getByTestId("container-row")).toHaveCount(1);
  await expect(panel.getByTestId("container-row")).toBeHidden(); // secondary evidence, collapsed with a count
  await panel.getByText(/^Trạng thái từng container \(1\)/).click();
  await expect(panel.getByTestId("container-row")).toContainText("Chưa có sự kiện thực tế (ACT) của container này");
  await expect(panel.getByTestId("container-row")).toBeVisible();
  await expect(panel.getByTestId("destination-events")).toHaveCount(0); // a saved plan exists
  const puts: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "PUT") puts.push(r.url());
  });
  await panel.getByRole("button", { name: "Điền mã container EXREF000013 vào biểu mẫu gắn mã" }).click();
  await expect(panel.getByLabel("Loại mã (Hapag-Lloyd)")).toHaveValue("EQUIPMENT");
  await expect(panel.getByLabel("Mã", { exact: true })).toHaveValue("EXREF000013");
  await expect(panel.getByLabel("Mã", { exact: true })).toBeFocused();
  expect(puts, "pre-fill never saves").toHaveLength(0);
  await panel.getByLabel("Mã", { exact: true }).fill("");

  // Keyboard: the explicit button is reachable and announces its result.
  const button = panel.getByRole("button", { name: "Cập nhật T&T" });
  await expect(panel).toContainText("MOCK: không dùng lượt API LIVE.");
  await button.focus();
  await page.keyboard.press("Enter");
  await expect(panel.getByRole("status").last()).toContainText(/Đã cập nhật T&T|Không có dữ liệu mới|không có sự kiện mới/);
  expect(refreshes).toHaveLength(1);
  expect(refreshes[0].postDataJSON()).toMatchObject({ includeScheduleEstimates: false });
  await expect(milestones).toHaveCount(13);

  // References: client hint for length, server-validated save, then removal.
  // The pre-fill above already opened "Mã theo dõi"; keep it open.
  await expect(panel.getByRole("list", { name: "Mã theo dõi đã gắn" })).toBeVisible();
  const kind = panel.getByLabel("Loại mã (Hapag-Lloyd)");
  const value = panel.getByLabel("Mã", { exact: true });
  await kind.selectOption("EQUIPMENT");
  await value.fill("ABCD12345678901X");
  await expect(panel.getByRole("button", { name: "Gắn mã", exact: true })).toBeDisabled();
  await expect(panel).toContainText("Tối đa 15 ký tự.");
  const added = `E2EU${tag.replace(/[^A-Za-z0-9]/g, "").slice(-7).toUpperCase()}`;
  await value.fill(added);
  await panel.getByRole("button", { name: "Gắn mã", exact: true }).click();
  await expect(panel.getByRole("status").last()).toContainText("Đã lưu mã theo dõi");
  await expect(panel.getByRole("list", { name: "Mã theo dõi đã gắn" })).toContainText(added);
  await panel.getByRole("button", { name: `Gỡ mã Container ${added}` }).click();
  await expect(panel.getByRole("list", { name: "Mã theo dõi đã gắn" })).not.toContainText(added);
  expect(refreshes, "editing references never calls the carrier").toHaveLength(1);
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath("shipment-tracking.png"), fullPage: true });

  // A shipment without references: explicit empty states, no refresh button.
  await page.getByRole("button", { name: new RegExp(`Chưa gắn mã ${tag}`) }).click();
  // Minimal low-data state: one clear action, no empty facts or empty timeline.
  await expect(panel).toContainText("Chưa có dữ liệu T&T");
  await expect(panel).toContainText("Chưa gắn mã booking / B/L / container.");
  await expect(panel.getByRole("button", { name: "Cập nhật T&T" })).toHaveCount(0);
  await expect(panel.getByTestId("shipment-timeline")).toHaveCount(0);
  await expect(panel.getByTestId("shipment-situation")).toHaveCount(0);
  await expect(panel.getByRole("list", { name: "Mã theo dõi đã gắn" })).toBeHidden();
  await panel.getByRole("button", { name: "Gắn mã theo dõi" }).click();
  await expect(panel.getByLabel("Mã", { exact: true })).toBeFocused();
  await expect(page).toHaveURL(new RegExp(`#shipment=${untracked}`));
  // No verified plan: carrier PLN at POD shown per vessel, never as a shipment ETA.
  await page.getByRole("button", { name: new RegExp(`Chưa có kế hoạch ${tag}`) }).click();
  await expect(page).toHaveURL(new RegExp(`#shipment=${noPlan}`));
  const destination = panel.getByTestId("destination-events");
  await expect(destination).toContainText("không phải ETA toàn lô");
  await expect(destination).toContainText("Tàu đến cảng · SAJED · 06/12/2026 00:30 (UTC+3)");
  await expect(destination).toContainText("tàu EXAMPLE VOYAGER AM · 417X");
  await expect(panel.getByTestId("shipment-situation")).toContainText("Chưa có ETA");
  await expect(panel.getByTestId("container-row")).toHaveCount(0);
  await expect(panel.getByTestId("unattached-containers")).toContainText("EXREF000013");
  // A finished shipment: the explicit refresh is disabled and references are read-only.
  await page.getByRole("button", { name: new RegExp(`Đã kết thúc ${tag}`) }).click();
  await expect(panel.getByRole("button", { name: "Cập nhật T&T" })).toBeDisabled();
  await expect(panel).toContainText("Lô hàng đã kết thúc; không gọi hãng để làm mới.");
  await panel.getByText(/^Mã theo dõi \(1\)/).click();
  await expect(panel.getByRole("button", { name: "Gắn mã", exact: true })).toHaveCount(0);
  await expect(panel.getByRole("button", { name: /^Gỡ mã/ })).toHaveCount(0);
  expect(refreshes).toHaveLength(1);
  await noOverflow(page);
});

test("identity-safe switching with delayed requests, failed refresh sync and T&T summary outage", async ({ page }, info) => {
  test.setTimeout(90_000);
  const { tracked, untracked, tag } = await seed(info.project.name);
  await page.clock.setFixedTime(compactTimelineTime);
  const refreshPosts: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && /\/tracking\/refresh$/.test(new URL(r.url()).pathname)) refreshPosts.push(r.url());
  });
  await login(page);
  await page.goto(`/#shipment=${untracked}`);
  await page.reload();
  const detail = page.getByTestId("shipment-detail");
  const panel = page.getByTestId("shipment-tracking");
  const cardX = page.getByRole("button", { name: new RegExp(`T&T ${tag}`) });
  const cardY = page.getByRole("button", { name: new RegExp(`Chưa gắn mã ${tag}`) });
  const showsY = async () => {
    await expect(detail.getByRole("heading", { level: 2 })).toHaveText(`Chưa gắn mã ${tag}`);
    await expect(page).toHaveURL(new RegExp(`#shipment=${untracked}$`));
    await expect(panel).toContainText("Chưa gắn mã booking / B/L / container.");
    await expect(panel.getByText(/Đã cập nhật T&T|chưa trả được dữ liệu|chưa sẵn sàng/)).toHaveCount(0);
  };
  await showsY();
  const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

  // 1. A slow read of X must not win over a later click on Y.
  await page.route(`**/api/operations/shipments/${tracked}`, async (route) => {
    await delay(1500);
    await route.continue();
  }, { times: 1 });
  await cardX.click();
  await cardY.click();
  await delay(2000);
  await showsY();

  // 2. A slow successful refresh of X completes on the server but never shows under Y.
  await cardX.click();
  await expect(detail.getByRole("heading", { level: 2 })).toHaveText(`T&T ${tag}`);
  const refreshUrl = `**/api/shipments/${tracked}/tracking/refresh`;
  await page.route(refreshUrl, async (route) => {
    await delay(1500);
    await route.continue();
  }, { times: 1 });
  await panel.getByRole("button", { name: "Cập nhật T&T" }).click();
  await cardY.click();
  await delay(2500);
  await showsY();
  const xTracking = await (await page.request.get(`/api/shipments/${tracked}/tracking`)).json();
  expect(xTracking.refreshes.length, "the write that completed is preserved").toBe(2);

  // 3. A slow failed refresh of X: no error feedback leaks into Y either.
  await cardX.click();
  await expect(detail.getByRole("heading", { level: 2 })).toHaveText(`T&T ${tag}`);
  await page.route(refreshUrl, async (route) => {
    await delay(1500);
    await route.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ error: "Kết nối API theo dõi không thành công; chưa xác nhận dữ liệu mới." }) });
  }, { times: 1 });
  await panel.getByRole("button", { name: "Cập nhật T&T" }).click();
  await cardY.click();
  await delay(2500);
  await showsY();

  // 4. A failed refresh on the shipment in view: explicit error, then list/detail re-read the server.
  await cardX.click();
  await expect(detail.getByRole("heading", { level: 2 })).toHaveText(`T&T ${tag}`);
  await page.route(refreshUrl, (route) =>
    route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Chưa cấu hình thông tin truy cập API theo dõi." }) }),
    { times: 1 },
  );
  // Wait for the re-read to complete, so step 5's one-shot failure cannot be consumed by it.
  const summariesReread = page.waitForResponse((r) => r.url().includes("/api/shipments/tracking/situations?"));
  await panel.getByRole("button", { name: "Cập nhật T&T" }).click();
  await expect(panel.getByRole("status").last()).toContainText("Dịch vụ T&T chưa sẵn sàng: Chưa cấu hình thông tin truy cập API theo dõi.");
  await summariesReread;
  await expect(panel.getByTestId("timeline-milestone")).toHaveCount(3);
  expect(refreshPosts).toHaveLength(3);

  await page.waitForLoadState("networkidle");
  // 5. The list summary fails before the deep-linked detail finishes loading.
  // A later pinned selection must not automatically retry that failed summary.
  await page.addInitScript((id) => {
    const gate = new Promise<void>((resolve) => {
      (window as any).__releaseTrackingSelection = resolve;
    });
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const response = await originalFetch(...args);
      const input = args[0];
      const url = new URL(input instanceof globalThis.Request ? input.url : String(input), location.href);
      if (url.pathname === `/api/operations/shipments/${id}`) await gate;
      return response;
    };
  }, tracked);
  const summaryReads: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/api/shipments/tracking/situations?")) summaryReads.push(r.url());
  });
  await page.route("**/api/shipments/tracking/situations?*", (route) => route.fulfill({ status: 500, body: "{}" }), { times: 1 });
  await page.reload();
  const outage = page.getByTestId("tracking-summary-unavailable");
  await expect(outage).toContainText("Chưa tải được tình hình T&T");
  expect(new URL(summaryReads[0]).searchParams.get("ids")!.split(",")).toEqual(
    expect.arrayContaining([tracked, untracked]),
  );
  await page.evaluate(() => (window as any).__releaseTrackingSelection());
  await expect(detail.getByRole("heading", { level: 2 })).toHaveText(`T&T ${tag}`);
  await page.waitForLoadState("networkidle");
  await expect(cardX.getByTestId("shipment-situation-line")).toHaveText("T&T tạm chưa tải được");
  await expect(cardY.getByTestId("shipment-situation-line")).toHaveText("T&T tạm chưa tải được");
  expect(summaryReads, "no automatic retry after a failed list summary").toHaveLength(1);
  await cardY.click();
  await showsY();
  await outage.getByRole("button", { name: "Tải lại T&T" }).click();
  await expect(outage).toHaveCount(0);
  await expect(cardY.getByTestId("shipment-situation-line")).toHaveText("Chưa có T&T");
  await expect(cardX.getByTestId("shipment-situation-line")).toContainText("ETA cảng đích 06/12/2026 00:30 (UTC+3)");
  expect(summaryReads, "one stored-data read on explicit retry").toHaveLength(2);
  expect(refreshPosts, "no automatic carrier call anywhere in the journey").toHaveLength(3);
});

test("Monitoring reuses the compact situation card: source, freshness, ETA, next milestone and warnings", async ({ page }, info) => {
  test.setTimeout(60_000);
  const { monitor, tag, tracked } = await seed(info.project.name);
  // The monitor's shipment is also the one-row index result. Monitoring disables
  // list summaries and must still read this selected shipment's stored T&T.
  const pool = openDatabase(process.env.TEST_DATABASE_URL!);
  try { await pool.query("UPDATE gfl_shipments SET created_at=now() WHERE id=$1", [tracked]); }
  finally { await pool.end(); }
  const refreshes: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && /\/tracking\/refresh$/.test(new URL(r.url()).pathname)) refreshes.push(r.url());
  });
  await login(page);
  const firstPage = await page.request.get("/api/operations/shipments/index?limit=1");
  expect((await firstPage.json()).items[0].id).toBe(tracked);
  await page.goto(`/#monitor=${monitor}`);
  await page.reload();
  const detail = page.getByTestId("monitor-detail");
  await expect(detail.getByRole("heading", { level: 2 })).toContainText(`T&T ${tag}`);
  const card = detail.getByTestId("monitor-shipment-situation");
  const situation = card.getByTestId("shipment-situation");
  await expect(situation).toBeVisible();
  await expect(situation).toContainText("TEST/MOCK · không phải dữ liệu hãng thật");
  await expect(situation).toContainText(/T&T quan sát \d+ phút trước/);
  await expect(situation).toContainText("Chưa xác định cho toàn lô");
  await expect(situation).toContainText("ETA cảng đích");
  await expect(situation).toContainText("06/12/2026 00:30 (UTC+3)");
  await expect(situation).toContainText("Kế hoạch từ T&T hãng (PLN)");
  await expectStoredNextMilestone(page, situation, tracked);
  // Warnings are visible without expanding anything; read-only (no attach action here).
  await expect(card.getByTestId("tracking-attention")).toBeVisible();
  await expect(card.getByTestId("unattached-containers")).toContainText("EXREF000013");
  await expect(card.getByRole("button", { name: /Điền mã container/ })).toHaveCount(0);
  await expect(card.locator("details")).toHaveCount(0);
  await expect(card).not.toContainText("Container & booking");
  await expect(card.getByRole("button", { name: "Cập nhật T&T" })).toHaveCount(0);
  expect(refreshes, "Monitoring never calls the carrier").toHaveLength(0);
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath("monitoring-compact.png") });
});

test("delayed workspace initialization never overrides a newer user selection", async ({ page }, info) => {
  test.setTimeout(60_000);
  const { tracked, untracked, tag } = await seed(info.project.name);
  await login(page);
  // The shipment list becomes interactive before quotation details finish loading;
  // make that tail of load(true) slow and deterministic.
  const quoteId = "00000000-0000-4000-8000-0000000000b4";
  await page.route("**/api/operations/quotes", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([{ id: quoteId }]) }),
  );
  await page.route(`**/api/operations/quotes/${quoteId}`, async (route) => {
    await new Promise((r) => setTimeout(r, 2500));
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ id: quoteId, revisions: [], evidence: { customerName: "" } }),
    });
  });
  const quoteDetail = page.waitForRequest(`**/api/operations/quotes/${quoteId}`);
  await page.goto(`/#shipment=${tracked}`);
  await page.reload();
  const cardY = page.getByRole("button", { name: new RegExp(`Chưa gắn mã ${tag}`) });
  await quoteDetail; // initialization is now waiting on the slow tail
  // The user's own selection is still loading when initialization completes.
  await page.route(`**/api/operations/shipments/${untracked}`, async (route) => {
    await new Promise((r) => setTimeout(r, 4000));
    await route.continue();
  }, { times: 1 });
  await cardY.click();
  const detail = page.getByTestId("shipment-detail");
  await page.waitForTimeout(5000); // initialization and the user's read both finish
  await expect(detail.getByRole("heading", { level: 2 })).toHaveText(`Chưa gắn mã ${tag}`);
  await expect(page).toHaveURL(new RegExp(`#shipment=${untracked}$`));
  await expect(page.getByTestId("shipment-tracking")).toContainText("Chưa gắn mã booking / B/L / container.");

  // Monitoring has no slow initialization tail any more (it reads only the caller's own watches);
  // the first-record auto-selection still never overrides a selection made right away.
  const menu = page.getByRole("button", { name: "Mở menu", exact: true });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole("navigation", { name: "Điều hướng chính" }).getByRole("button", { name: /^Theo dõi & Cảnh báo/ }).click();
  const monitors = page.locator('nav [data-testid^="monitor-"]');
  await expect(monitors.nth(1)).toBeVisible();
  await monitors.nth(1).click();
  await page.waitForTimeout(1000);
  await expect(monitors.nth(1)).toHaveAttribute("aria-current", "true");
  await expect(monitors.first()).not.toHaveAttribute("aria-current", "true");
});
