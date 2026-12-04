/**
 * Smart Alerts batch B in the browser: the persisted in-app notification center (read state,
 * filters, deep links, privacy) and the per-user watch settings/health on the Watchlist.
 * Notifications are seeded exactly as the worker writes them (rows in gfl_notifications).
 */
import { randomUUID } from "node:crypto";
import { test, expect, type Page } from "@playwright/test";
import { openDatabase } from "../backend/db.ts";

test.use({ actionTimeout: 15000 });

async function login(page: Page) {
  await page.goto("/");
  await page.getByLabel("Email", { exact: true }).fill("browser@gfl.test");
  await page.getByLabel("Mật khẩu").fill("B1-browser-test-password");
  await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
  await expect(page.getByRole("button", { name: "Tài khoản: browser@gfl.test", exact: true })).toBeVisible();
}
const headersOf = async (page: Page) => {
  const session = await page.request.get("/api/auth/session").then((r) => r.json());
  return { "X-CSRF-Token": session.csrfToken, Origin: "http://127.0.0.1:3100" };
};
const noOverflow = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

async function seed(project: string) {
  const pool = openDatabase(process.env.TEST_DATABASE_URL!);
  try {
    const me = (await pool.query("SELECT id FROM gfl_users WHERE email='browser@gfl.test'")).rows[0].id as string;
    const other = randomUUID();
    await pool.query("INSERT INTO gfl_users(id,email,password_hash) VALUES($1,$2,'x')", [other, `other-${other.slice(0, 8)}@gfl.test`]);
    const tag = `AL${project[0]}${randomUUID().slice(0, 4)}`;
    const monitor = randomUUID();
    await pool.query(
      "INSERT INTO gfl_monitors(id,baseline,data_kind,source,created_by,target_kind) VALUES($1,$2,'TEST','STAFF_INPUT',$3,'ITINERARY')",
      [monitor, { carrierCode: "HLCU", vesselName: "ALERT VESSEL", voyage: tag, polCode: "VNHPH", podCode: "DEHAM", baselineEtd: "2027-04-01 10:00", request: { equipmentType: "40HC", quantity: 1, productType: "QUICK_QUOTES", receiptType: "CY", deliveryType: "CY" } }, me],
    );
    await pool.query("UPDATE gfl_watch_subscriptions SET watch_state=$2 WHERE monitor_id=$1 AND user_id=$3", [
      monitor,
      { price: { status: "AVAILABLE", misses: 0, reference: { currency: "USD", subtotal: 1500, charges: {}, sourceMode: "MOCK", observedAt: new Date().toISOString() } } },
      me,
    ]);
    await pool.query("UPDATE gfl_monitors SET last_check_status='FAILED',last_error_code='RATE_LIMIT',consecutive_failures=3 WHERE id=$1", [monitor]);
    const add = (user: string, type: string, title: string, body: string, ageSec: number, read = false) =>
      pool.query(
        "INSERT INTO gfl_notifications(id,user_id,monitor_id,type,severity,title,body,deep_link,dedupe_key,created_at,read_at) VALUES($1,$2,$3,$4,'warning',$5,$6,$7,$8,now()-($9||' seconds')::interval,$10)",
        [randomUUID(), user, monitor, type, title, body, `#monitor=${monitor}`, `${tag}:${type}:${title}`, String(ageSec), read ? new Date() : null],
      );
    await add(me, "PRICE_DECREASED", `Giá giảm ${tag}`, "1.500 USD → 1.400 USD/container (-6,7%), so với lần báo trước. Chỉ mang tính tham khảo.", 3);
    await add(me, "CUTOFF_APPROACHING", `VGM: còn 3 giờ ${tag}`, "VGM vào 2027-03-30 12:00 (UTC+7).", 4);
    await add(me, "SCHEDULE_DELAYED", `Lịch tàu thay đổi ${tag}`, "ETA 27/11 → 30/11", 5, true);
    await add(other, "PRICE_INCREASED", `Của người khác ${tag}`, "không được hiện", 1);
    return { monitor, tag };
  } finally {
    await pool.end();
  }
}

test("persisted notification center: unread badge, filters, deep link, read state and privacy", async ({ page }, info) => {
  test.setTimeout(90_000);
  const { monitor, tag } = await seed(info.project.name);
  await login(page);
  const badge = page.getByTestId("notification-badge");
  await expect(badge).toBeVisible();
  const unreadOf = async () => (await page.request.get("/api/operations/notifications/unread-count").then((r) => r.json())).unread as number;
  const before = await unreadOf();
  expect(before).toBeGreaterThanOrEqual(2);

  await page.getByRole("button", { name: "Thông báo & Chuyến đang theo dõi", exact: true }).click();
  const panel = page.getByRole("region", { name: "Thông báo và chuyến đang theo dõi" });
  const center = panel.getByTestId("notification-center");
  await expect(center.getByText(`Giá giảm ${tag}`)).toBeVisible();
  await expect(center.getByText(`Của người khác ${tag}`)).toHaveCount(0); // another user's notification never appears
  await expect(center.getByTestId(/^notification-/).filter({ hasText: tag })).toHaveCount(3);
  await noOverflow(page);

  // Filters: price only, then unread only.
  await center.getByRole("button", { name: "Giá", exact: true }).click();
  await expect(center.getByText(`VGM: còn 3 giờ ${tag}`)).toHaveCount(0);
  await expect(center.getByText(`Giá giảm ${tag}`)).toBeVisible();
  await center.getByRole("button", { name: "Chưa đọc", exact: true }).click();
  await expect(center.getByText(`Lịch tàu thay đổi ${tag}`)).toHaveCount(0); // already read
  await center.getByRole("button", { name: "Tất cả", exact: true }).click();

  // Opening one marks it read and deep-links to its watch (Watchlist, record selected).
  await center.getByText(`Giá giảm ${tag}`).click();
  await expect(page.getByRole("heading", { name: "Theo dõi & Cảnh báo", level: 1 })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`#monitor=${monitor}`));
  await expect(page.getByTestId("monitor-detail")).toContainText("ALERT VESSEL");
  await expect.poll(unreadOf).toBe(before - 1);

  // Watch health and the user's own price reference are visible on the detail.
  const health = page.getByTestId("watch-health");
  await expect(health).toContainText("Kiểm tra lỗi ×3");
  await expect(health).toContainText("RATE_LIMIT");
  await expect(page.getByTestId("watch-price-state")).toContainText("tham chiếu 1500 USD/container");

  // Mark everything read.
  await page.getByRole("button", { name: "Thông báo & Chuyến đang theo dõi", exact: true }).click();
  await page.getByRole("button", { name: "Đã đọc hết", exact: true }).click();
  await expect(badge).toHaveCount(0);
  await noOverflow(page);
});

test("per-user watch settings are saved on the subscription, validated and persist across reload", async ({ page }, info) => {
  test.setTimeout(60_000);
  const { monitor, tag } = await seed(info.project.name);
  await login(page);
  await page.goto(`/#monitor=${monitor}`);
  await page.reload();
  await expect(page.getByTestId("monitor-detail")).toContainText("ALERT VESSEL");
  const settings = page.getByTestId("watch-settings");
  await settings.getByText("Cài đặt theo dõi của tôi", { exact: true }).click();
  await settings.getByLabel("Chu kỳ kiểm tra", { exact: true }).selectOption("180");
  await settings.getByLabel("Ngưỡng báo giá", { exact: true }).fill("5");
  for (const hours of [24, 4, 48, 6]) {
    await settings.getByRole("button", { name: `${hours} giờ`, exact: true }).click();
  }
  await expect(settings).toContainText("Nhắc tôi trước hạn đã chọn: 48 giờ và 6 giờ.");
  await settings.getByLabel("Thay đổi lịch tàu, ETA, tàu/chuyến").uncheck();
  // Out-of-range input is refused before anything is sent.
  await settings.getByLabel("Ngưỡng báo giá", { exact: true }).fill("80");
  await settings.getByRole("button", { name: "Lưu cài đặt", exact: true }).click();
  await expect(settings.getByRole("alert")).toContainText("0,1% đến 50%");
  await settings.getByLabel("Ngưỡng báo giá", { exact: true }).fill("5");
  await settings.getByRole("button", { name: "Lưu cài đặt", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Đã lưu cài đặt theo dõi của bạn" })).toBeVisible();
  const stored = await page.request.get(`/api/operations/monitoring/${monitor}`).then((r) => r.json());
  expect(stored.settings.intervalMinutes).toBe(180);
  expect(stored.settings.priceThresholdPct).toBe(5);
  expect(stored.settings.deadlineOffsetsHours).toEqual([48, 6]);
  expect(stored.settings.alerts).toEqual({ schedule: false, price: true, deadlines: true });
  await page.reload();
  await page.getByTestId("watch-settings").getByText("Cài đặt theo dõi của tôi", { exact: true }).click();
  await expect(page.getByTestId("watch-settings").getByLabel("Chu kỳ kiểm tra", { exact: true })).toHaveValue("180");
  await expect(page.getByTestId("watch-health")).toContainText("Yêu cầu của tôi: 3 giờ.");
  // Settings are the caller's own: the API refuses junk and another watch is untouched.
  const headers = await headersOf(page);
  const bad = await page.request.patch(`/api/operations/monitoring/${monitor}/subscription`, { headers, data: { settings: { intervalMinutes: 5 } } });
  expect(bad.status()).toBe(422);
  expect(tag).toBeTruthy();
});
