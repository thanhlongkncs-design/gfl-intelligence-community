/**
 * B4b on the stubbed-LIVE harness (e2e/liveStubServer.ts): a LIVE shipment's
 * Track & Trace is fetched only by the explicit button, spends exactly one
 * quota call, renders the carrier's ACT/PLN evidence as LIVE, and a repeat
 * click inside the authorized 60 s gap is refused without calling the carrier.
 */
import { test, expect, type Page } from "@playwright/test";

const trackingCalls = async (page: Page) =>
  (await (await page.request.get("/__stub/tracking-calls")).json()) as { tracking: number; references: string[] };

test("LIVE stub: manual T&T refresh, LIVE evidence labels and repeat-refresh quota refusal", async ({ page }, info) => {
  test.setTimeout(120_000);
  await page.goto("/");
  await page.getByLabel("Email", { exact: true }).fill("live@gfl.test");
  await page.getByLabel("Mật khẩu", { exact: true }).fill("b2-live-browser-password");
  await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
  await page.getByRole("button", { name: /Tài khoản:/ }).waitFor();

  // Records via the same authenticated API the UI uses (CSRF + Origin).
  const csrf = (await (await page.request.get("/api/auth/session")).json()).csrfToken as string;
  const headers = { "X-CSRF-Token": csrf, Origin: "http://127.0.0.1:3300" };
  const customer = await (
    await page.request.post("/api/operations/customers", { headers, data: { name: "LIVE stub T&T customer" } })
  ).json();
  const shipment = await (
    await page.request.post("/api/operations/shipments", {
      headers,
      data: { customerId: customer.id, reference: "LIVE stub T&T", polCode: "VNHPH", podCode: "SAJED" },
    })
  ).json();
  const attach = await page.request.put(`/api/shipments/${shipment.id}/tracking/references`, {
    headers,
    data: { version: shipment.version, references: [{ carrierCode: "HLCU", kind: "BOOKING", value: "97000003" }] },
  });
  expect(attach.status()).toBe(200);

  await page.goto(`/#shipment=${shipment.id}`);
  await page.reload();
  const panel = page.getByTestId("shipment-tracking");
  await expect(panel).toContainText("Hồ sơ: LIVE");
  await expect(panel).toContainText("Nguồn T&T: LIVE");
  await expect(panel).toContainText("Chưa có quan sát T&T");
  await expect(panel).toContainText("Còn 40/40 lượt T&T trong 24 giờ");
  expect((await trackingCalls(page)).tracking, "opening the shipment never calls the carrier").toBe(0);

  await panel.getByRole("button", { name: "Cập nhật T&T" }).click();
  await expect(panel.getByRole("status").last()).toContainText("Đã cập nhật T&T");
  await expect(panel.getByRole("status").last()).toContainText("Đã dùng 1 lượt T&T");
  expect(await trackingCalls(page)).toEqual({ tracking: 1, references: ["97000003"] });
  await expect(panel.getByTestId("timeline-milestone")).toHaveCount(3);
  await panel.getByRole("button", { name: "Xem tất cả 13 mốc (thêm 10)" }).click();
  await expect(panel.getByTestId("timeline-milestone")).toHaveCount(13);
  await expect(panel.locator('[data-classifier="ACT"]').first()).toContainText("Thực tế");
  await expect(panel.locator('[data-classifier="PLN"]').first()).toContainText("Kế hoạch");
  await expect(panel.getByTestId("shipment-situation")).toContainText("LIVE · dữ liệu hãng");
  // Real pilot shape: factual EMPTY/LADEN + facility labels, carrier PLN at POD per vessel only.
  await expect(panel.getByText("Container rỗng ra khỏi depot · VNHPH")).toBeVisible();
  await expect(panel.getByText("Container có hàng vào cảng · VNHPH")).toBeVisible();
  await expect(panel.getByTestId("destination-events")).toContainText("tàu EXAMPLE VOYAGER AM");
  await expect(panel.getByTestId("unattached-containers")).toContainText("EXREF000013");
  await expect(panel.getByTestId("shipment-situation")).toContainText("Hãng có dữ liệu cho mã booking này");
  await expect(panel).toContainText(/T&T quan sát \d+ phút trước/);
  await expect(panel).toContainText("Còn 39/40 lượt T&T trong 24 giờ");
  // The 60 s gap is its own statement and does not lower the daily count.
  await expect(panel).toContainText(/chờ .* trước lần gọi tiếp theo/);
  // The list card re-reads the same server situation after the refresh.
  // The list card shows the headline only; the qualifier (an attributed POD row, never a shipment ETA) is in the tooltip.
  const cardLine = page.getByRole("button", { name: /LIVE stub T&T/ }).getByTestId("shipment-situation-line");
  await expect(cardLine).toHaveText(/^Hãng dự kiến tại POD \d{2}\/\d{2}\/\d{4}$/);
  await expect(cardLine).toHaveAttribute("title", /không phải ETA toàn lô/);
  await page.screenshot({ path: info.outputPath("tracking-live.png"), fullPage: true });

  // Repeat inside the 60 s gap: refused locally, no carrier call, evidence kept.
  await panel.getByRole("button", { name: "Cập nhật T&T" }).click();
  await expect(panel.getByRole("status").last()).toContainText("Đã chạm giới hạn lượt gọi API");
  expect((await trackingCalls(page)).tracking).toBe(1);
  await expect(panel.getByTestId("timeline-milestone")).toHaveCount(13);
  await expect(panel.getByRole("button", { name: "Cập nhật T&T" })).toBeEnabled();
});
