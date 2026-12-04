import { attachCurrentContext } from './copilotMock';
import { testLabel } from "./testLabels";
import { test, expect, type Page } from "@playwright/test";
import { INITIAL_SMART_EMAIL_REQUESTS } from '../tests/fixtures/oceanDomain.ts';
import { demoShiftDaysFor, shiftDateText } from '../backend/carriers/demoPlannerData.ts';

async function login(page: Page) {
  await page.goto("/");
  await page.getByLabel("Email", { exact: true }).fill("browser@gfl.test");
  await page.getByLabel("Mật khẩu").fill("B1-browser-test-password");
  await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
  await expect(page.getByRole("button", { name: "Tài khoản: browser@gfl.test", exact: true })).toBeVisible();
}
test("shared customer/RFQ, confirmations, Planner, reload, conflict and logout", async ({
  page,
  browser,
}, info) => {
  test.setTimeout(90000);
  await login(page);
  await page.getByText("Khách hàng & liên hệ", { exact: true }).click();
  const customerName = testLabel("Khách hàng Hải Phòng", info.project.name);
  await page.getByLabel("Tên khách hàng", { exact: true }).fill(customerName);
  await page
    .getByRole("button", { name: "Tạo khách hàng", exact: true })
    .click();
  await expect(page.getByLabel("Khách hàng cho yêu cầu mới")).toHaveValue(/.+/);
  await expect(
    page.getByLabel("Khách hàng cho yêu cầu mới").locator("option:checked"),
  ).toContainText(customerName);
  await page
    .getByLabel("Tên liên hệ", { exact: true })
    .fill("Synthetic test person");
  await page.getByLabel("Email liên hệ").fill("synthetic@gfl.test");
  await page.getByRole("button", { name: "Thêm liên hệ", exact: true }).click();
  await expect(
    page.getByLabel("Liên hệ cho yêu cầu mới").locator("option"),
  ).toHaveCount(2);
  await page
    .getByLabel("Liên hệ cho yêu cầu mới")
    .selectOption({ label: "Synthetic test person synthetic@gfl.test" });
  await page
    .getByRole("button", { name: /Thêm yêu cầu/ })
    .first()
    .click();
  const subject = testLabel("RFQ Hải Phòng – Hamburg", info.project.name);
  await page
    .getByPlaceholder("VD: Xin lịch tàu 2x40HC Hải Phòng đi Hamburg")
    .fill(subject);
  await page
    .getByPlaceholder("Ví dụ: Nhờ kiểm tra lịch tàu", { exact: false })
    .fill(INITIAL_SMART_EMAIL_REQUESTS[0].emailBody);
  await page
    .getByRole("button", { name: "Phân tích yêu cầu", exact: true })
    .click();
  await expect(page.getByRole("region", { name: "Rà soát thông tin" })).toBeVisible();
  await expect(page.getByLabel("Tiêu đề yêu cầu", { exact: true })).toHaveValue(subject);
  // The demo email's dates (Oct–Dec 2026) moved onto the MOCK demo timeline, as staff would edit them.
  const demoShift = demoShiftDaysFor();
  for (const [label, day] of [
    ["Ngày hàng sẵn sàng (CRD)", "2026-10-22"],
    ["ETD dự kiến từ", "2026-10-22"],
    ["ETD đến ngày", "2026-11-10"],
    ["ETA muộn nhất", "2026-12-05"],
  ])
    await page.getByLabel(label, { exact: true }).fill(shiftDateText(day, demoShift));
  await page.getByRole("button", {name:"Xác nhận & mở Planner",exact:true}).click();
  await expect(page.getByRole('region',{name:'Điều kiện tìm kiếm'})).toBeVisible();
  const requestUrl = page.url();
  const saved = (await page.request.get('/api/operations/requests').then(r=>r.json())).find((r:any)=>r.subject===subject);
  expect(saved.confirmations.quantity).toBe(true);
  await page.goto('/#request='+saved.id);
  await page.reload();
  await expect(page.getByLabel('Số lượng container',{exact:true})).toHaveValue(saved.extracted.quantity);
  await page.getByRole('button',{name:'Xác nhận & mở Planner',exact:true}).click();
  const searching = page.waitForResponse(
    (r) =>
      r.url().endsWith("/api/carriers/search") &&
      r.request().method() === "POST",
  );
  await page
    .getByRole("button", { name: /Tìm phương án/ }).last()
    .click();
  const searched = await searching;
  expect(searched.status()).toBe(200);
  // The search navigates into Planner; Chromium may release the old document's
  // response body. Verify the schedules rendered in the destination instead.
  // B2.2: "Tạo báo giá" sits on each priced option (customer from the linked RFQ).
  await expect(
    page.getByRole("button", { name: "Tạo báo giá gửi khách", exact: true }).first(),
  ).toBeVisible();
  await expect(
    page
      .getByText(customerName, { exact: true })
      .filter({ visible: true })
      .first(),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: /Tìm phương án/ }).last(),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({ path: info.outputPath("planner.png") });
  // B2: save this Planner evidence, edit/issue/revise, and export immutable history.
  // Quote the option whose mother vessel the TEST vessel publications carry (FE3 · EXAMPLE VOYAGER AK).
  await page
    .locator('[data-option-id="HL-VNHPH-DEHAM-OPT-A"]')
    .getByRole("button", { name: "Tạo báo giá gửi khách", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Báo giá khách hàng", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: /Yêu cầu nguồn phiên bản/ }),
  ).toHaveAttribute(
    "href",
    new URL(requestUrl).pathname + new URL(requestUrl).hash,
  );
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Báo giá khách hàng", exact: true }),
  ).toBeVisible();
  await page
    .getByLabel("Cộng thêm mỗi container", { exact: true })
    .fill("0.20");
  await page
    .getByLabel("Ghi chú báo giá")
    .fill("Synthetic TEST quotation scope");
  await page.getByRole("button", { name: "Lưu bản nháp", exact: true }).click();
  await expect(page.getByTestId("quote-total")).toContainText("USD");
  page.once("dialog", (dialog) => dialog.accept());
  await page
    .getByRole("button", { name: "Ghi nhận phát hành", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Tạo phiên bản mới", exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel("Ghi chú báo giá")).toBeDisabled();
  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "Tải báo giá", exact: true }).click();
  const downloaded = await downloading;
  expect(downloaded.suggestedFilename()).toContain("-v1.txt");
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page
    .getByRole("button", { name: "Sao chép báo giá", exact: true })
    .click();
  await expect(page.getByRole("status")).toContainText("Đã sao chép");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(
    "DEMO",
  );
  await page
    .getByRole("button", { name: "Tạo phiên bản mới", exact: true })
    .click();
  await expect(page.getByLabel("Phiên bản báo giá")).toHaveValue("2");
  await page.getByLabel("Ghi chú báo giá").fill("Revised TEST scope");
  await page.getByRole("button", { name: "Lưu bản nháp", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Lưu bản nháp", exact: true }),
  ).toBeEnabled();
  await page.getByLabel("Phiên bản báo giá").selectOption("1");
  await expect(page.getByLabel("Ghi chú báo giá")).toHaveValue(
    "Synthetic TEST quotation scope",
  );
  await expect(page.getByLabel("Ghi chú báo giá")).toBeDisabled();
  // B5: continue the same saved RFQ/quotation into shipping, monitoring history and Copilot.
  const quoteId = new URLSearchParams(new URL(page.url()).hash.slice(1)).get(
    "quote",
  );
  const quote = await page.request
    .get(`/api/operations/quotes/${quoteId}`)
    .then((r) => r.json());
  const issuedRevision = quote.revisions.find((r: any) => r.revision === 1);
  const menu = page.getByRole("button", { name: "Mở menu", exact: true });
  if (await menu.isVisible()) await menu.click();
  await page
    .getByRole("button", { name: "Booking & lô hàng", exact: true })
    .first()
    .click();
  await page.getByText("Ghi nhận lô hàng mới", { exact: true }).click();
  await page
    .getByLabel("Khách hàng lô hàng", { exact: true })
    .selectOption(quote.customer_id);
  await page
    .getByLabel("Báo giá liên kết", { exact: true })
    .selectOption(issuedRevision.id);
  const shippingReference = testLabel("Lô hàng liên kết Hamburg", info.project.name);
  await page.getByLabel("Mã lô hàng", { exact: true }).fill(shippingReference);
  await page.getByRole("button", { name: "Lưu lô hàng", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: shippingReference, exact: true }),
  ).toBeVisible();
  const shipmentId = new URLSearchParams(new URL(page.url()).hash.slice(1)).get(
    "shipment",
  );
  await page
    .getByRole("button", { name: "Mở theo dõi lô hàng", exact: true })
    .click();
  // Two days before the published (demo-timeline) ETA → a schedule-change alert.
  await page.getByText("Nâng cao: sửa mốc theo dõi", { exact: true }).click();
  const etaInput = page.getByLabel("ETA đã lưu", { exact: true });
  const publishedEta = await etaInput.inputValue();
  await etaInput.fill(
    new Date(Date.parse(`${publishedEta.replace(" ", "T")}:00Z`) - 2 * 86_400_000)
      .toISOString()
      .slice(0, 16)
      .replace("T", " "),
  );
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
    .getByLabel("Ghi chú cảnh báo")
    .first()
    .fill("B5 integrated staff review");
  await page
    .getByTestId("shipping-alert")
    .first()
    .locator("select")
    .selectOption("REVIEWED");
  await page
    .getByRole("button", { name: "Lưu xử lý cảnh báo", exact: true })
    .first()
    .click();
  await expect(page.getByTestId("shipping-alert").first()).toContainText(
    "Đã xem xét",
  );
  await page
    .getByTestId("shipping-alert")
    .first()
    .getByRole("button", { name: "Hỏi GFL AI về cảnh báo", exact: true })
    .click();
  const sidebar = page.getByLabel("Trợ lý GFL", { exact: true });
  await attachCurrentContext(page);
  await sidebar
    .getByPlaceholder(
      "Hỏi về lô hàng, hoặc hỏi bất kỳ vấn đề XNK, Incoterms, soạn email...",
    )
    .fill("Tóm tắt hồ sơ đã chọn");
  const copilot = page.waitForResponse(
    (r) =>
      r.url().includes("/api/copilot/threads/") && r.url().endsWith("/messages") && r.request().method() === "POST",
  );
  await sidebar
    .getByRole("button", { name: "Gửi tin nhắn", exact: true })
    .click();
  const evidence = (await (await copilot).json()).response;
  expect(evidence.grounding.operationalReferences.shipmentId).toBe(shipmentId);
  expect(evidence.grounding.operationalReferences.quoteRevisionId).toBe(
    issuedRevision.id,
  );
  expect(evidence.grounding.operationalReferences.rfqId).toBe(
    new URLSearchParams(new URL(requestUrl).hash.slice(1)).get("request"),
  );
  expect(evidence.grounding.provider).toBe("mock");
  await page
    .getByRole("button", { name: "Đóng Trợ lý GFL", exact: true })
    .click();
  const overviewMenu = page.getByRole("button", {
    name: "Mở menu",
    exact: true,
  });
  if (await overviewMenu.isVisible()) await overviewMenu.click();
  await page
    .getByRole("button", { name: "Tổng quan", exact: true })
    .first()
    .click();
  await page.getByText("Tình trạng vận hành", { exact: true }).click();
  await expect(
    page.getByText("Cơ sở dữ liệu: kết nối được · Schema đã cập nhật.", {
      exact: true,
    }),
  ).toBeVisible();
  const other = await browser.newContext({
    viewport: info.project.use.viewport,
  });
  const second = await other.newPage();
  await login(second);
  await second.goto(requestUrl);
  await expect(
    second.getByText(subject, { exact: true }).first(),
  ).toBeVisible();
  await second.getByText("Thông tin & lịch sử yêu cầu", { exact: true }).click();
  await second
    .getByRole("button", { name: "Xem lịch sử", exact: true })
    .click();
  await expect(
    second.getByText("browser@gfl.test", { exact: false }).last(),
  ).toBeVisible();
  // Two authenticated browser sessions retain the same revision; only one save may win.
  await page.goto(requestUrl);
  await page.reload();
  await page.getByRole('button',{name:'Xác nhận & mở Planner',exact:true}).click();
  await expect(page.getByRole('region',{name:'Điều kiện tìm kiếm'})).toBeVisible();
  await second.getByRole('button',{name:'Xác nhận & mở Planner',exact:true}).click();
  await expect(second.getByRole('region',{name:'Email Intelligence'}).getByRole('alert')).toContainText('Dữ liệu đã được cập nhật');
  await page.goto(requestUrl);
  await page.reload();
  const confirmation = page.getByLabel('Tiêu đề yêu cầu',{exact:true});
  await confirmation.fill(subject+' edited');
  await page.getByRole("button", { name: "Tài khoản: browser@gfl.test", exact: true }).click();
  page.once("dialog", d => d.dismiss());
  await page.getByRole("button", { name: "Đăng xuất" }).click();
  await expect(confirmation).toBeVisible();
  expect((await page.request.get("/api/operations/requests")).status()).toBe(200);
  page.once("dialog", d => d.accept());
  await page.getByRole("button", { name: "Đăng xuất" }).click();
  await expect(page.getByLabel("Mật khẩu")).toBeVisible();
  expect((await page.request.get("/api/operations/requests")).status()).toBe(
    401,
  );
  await other.close();
  expect(
    await page.evaluate(() =>
      [
        "gfl_ocean_smart_requests_v2",
        "gfl_ocean_monitoring_records_v4",
        "gfl_ocean_operational_alerts_v4",
      ].some((k) => localStorage.getItem(k)),
    ),
  ).toBe(false);
});
