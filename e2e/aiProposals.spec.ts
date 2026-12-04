/**
 * GFL AI Agent cards in the chat (browser protocol fixture for the AI and the proposal API;
 * the Planner search behind "Mở Planner" is the real MOCK backend). Server rules — evidence,
 * revisions, single execution, watch creation — are covered by integration/aiProposals.test.ts.
 */
import { test, expect, type Page } from "@playwright/test";
import { mockCopilot, attachCurrentContext } from "./copilotMock";
import { pickPort } from "./ports";

// Install protocol routes before login, which immediately loads conversation history.
async function login(page: Page) {
  await page.goto("/");
  await page.getByLabel("Email", { exact: true }).fill("browser@gfl.test");
  await page.getByLabel("Mật khẩu").fill("B1-browser-test-password");
  await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
  await expect(page.getByRole("button", { name: "Tài khoản: browser@gfl.test", exact: true })).toBeVisible();
}
const noOverflow = async (page: Page, label: string) =>
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
    `${label}: no horizontal overflow`,
  ).toBe(true);

const option = (position: number, price: number | null) => ({
  position,
  scheduleId: `OPT-${position}`,
  carrierName: "Hapag-Lloyd",
  vessel: `DEMO VESSEL ${position}`,
  voyage: `0${position}W`,
  etd: `2026-12-0${position}T10:00:00+07:00`,
  eta: `2027-01-1${position}T10:00:00+01:00`,
  transitDays: 34 + position,
  transshipments: position - 1,
  source: price ? "MATCHED" : "SCHEDULES_ONLY",
  price: price ? { product: "QUICK_QUOTES", amount: price, currency: "USD", equipment: "40HC", validTo: "2099-01-01T00:00:00Z" } : null,
});
const base = {
  dataKind: "TEST",
  edited: [] as string[],
  expiresAt: "2099-01-01T00:00:00Z",
  updatedAt: "2026-11-18T00:00:00Z",
};

test("global chat shows discovered source links and the confirmed proposal target", async ({ page }) => {
  const id = "73111111-1111-4111-8111-111111111110";
  const proposal = {
    ...base, id: "73111111-1111-4111-8111-111111111111", kind: "WATCH_EDIT",
    revision: 1, status: "PROPOSED", evidence: {}, blockers: [],
    params: { monitorId: id, pause: true }, target: { id, label: "Hải Phòng → Hamburg · ACTIVE" },
  };
  const { requests } = await mockCopilot(page, () => ({
    replyText: "Đã tìm thấy mục theo dõi tuyến Hải Phòng – Hamburg.",
    grounding: {
      toolEvidence: [
        { tool: "FIND_RECORDS", query: "Hải Phòng Hamburg", source: "PostgreSQL · TEST", items: [proposal.target.label], hasMore: false },
        { tool: "FIND_RECORDS", query: "Hồ sơ đi Hamburg", source: "PostgreSQL · TEST", items: ["Yêu cầu 1", "Yêu cầu 2", "Yêu cầu 3"], hasMore: true, totalMatches: 4 },
      ],
      navigation: [{ label: "Xem theo dõi", href: `#monitor=${id}` }],
    },
    proposal,
  }));
  let confirmed = 0;
  await page.route(`**/api/copilot/proposals/${proposal.id}/confirm`, async (route) => {
    expect(route.request().postDataJSON()).toEqual({ revision: 1 });
    confirmed++;
    await route.fulfill({ json: { ...proposal, status: "CONFIRMED", result: { monitorId: id, state: "PAUSED" } } });
  });
  await login(page);
  await page.getByRole("button", { name: "Mở Trợ lý GFL", exact: true }).click();
  await page.getByRole("button", { name: "Hội thoại mới", exact: true }).click();
  await expect(page.getByRole("button", { name: "Ngữ cảnh hội thoại", exact: true })).toHaveText(/Hỏi chung/);
  await page.getByRole("textbox", { name: "Tin nhắn GFL AI" }).fill("Tìm rồi tạm dừng theo dõi tuyến Hải Phòng đi Hamburg");
  await page.getByRole("button", { name: "Gửi tin nhắn", exact: true }).click();
  await expect(page.getByText("Hồ sơ đích · Hải Phòng → Hamburg · ACTIVE")).toBeVisible();
  expect(requests).toHaveLength(1);
  expect(requests[0].context).toEqual({});
  await page.getByText("Nguồn tra cứu", { exact: true }).click();
  await expect(page.getByText("Hiển thị 3 trong 4 kết quả phù hợp.")).toBeVisible();
  await page.getByText("Tham chiếu hồ sơ", { exact: true }).click();
  await expect(page.getByRole("link", { name: "Xem theo dõi", exact: true })).toHaveAttribute("href", `#monitor=${id}`);
  expect(confirmed).toBe(0);
  await page.getByRole("button", { name: "Xác nhận lưu" }).click();
  await expect.poll(() => confirmed).toBe(1);
  await noOverflow(page, "global discovery");
});

test("route watch confirmations show the target and disclose the LIVE discovery limit", async ({ page }) => {
  const actions = ["PAUSE", "RESUME", "STOP"] as const;
  const cards = actions.map((action, i) => ({
    ...base, dataKind: i === 1 ? "TEST" : "LIVE", id: `17111111-1111-4111-8111-11111111111${i}`,
    kind: "WATCH_ROUTE", revision: 1, status: "PROPOSED", evidence: {}, blockers: [],
    params: { action, monitorId: "mon-route", targetRoute: { polCode: "VNHPH", podCode: "DEHAM" } },
  }));
  await mockCopilot(page, (_req, index) => ({ replyText: "Xem đề xuất bên dưới.", proposal: cards[index - 1] }));
  const confirmations: string[] = [];
  await page.context().route("**/api/copilot/proposals/*/confirm", async (route) => {
    const card = cards.find((c) => route.request().url().includes(c.id))!;
    confirmations.push(card.params.action);
    expect(route.request().postDataJSON()).toEqual({ revision: 1 });
    await route.fulfill({ json: { ...card, status: "CONFIRMED", result: card.params } });
  });
  await login(page);
  await page.getByRole("button", { name: "Mở Trợ lý GFL", exact: true }).click();
  await attachCurrentContext(page);
  for (const [i, text] of ["Tạm dừng theo dõi tuyến", "Tiếp tục theo dõi tuyến", "Bỏ theo dõi tuyến"].entries()) {
    await page.getByRole("textbox", { name: "Tin nhắn GFL AI" }).fill(text);
    await page.getByRole("button", { name: "Gửi tin nhắn", exact: true }).click();
    const card = page.getByRole("region", { name: "Đề xuất theo dõi tuyến" }).nth(i);
    await expect(card).toContainText(text);
    await expect(card).toContainText("Tuyến VNHPH → DEHAM");
    const warning = card.getByText("Tự động tìm chuyến theo tuyến hiện chỉ dùng dữ liệu TEST/MOCK.");
    await expect(warning).toHaveCount(cards[i].dataKind === "LIVE" ? 1 : 0);
    expect(confirmations).toEqual(actions.slice(0, i));
    await card.getByRole("button", { name: "Xác nhận áp dụng" }).click();
    await expect(card).toContainText("Đã cập nhật");
  }
  expect(confirmations).toEqual(actions);
});

test("legacy search proposal defaults to prices and can switch to schedules", async ({ page }) => {
  const proposal = {
    ...base,
    id: "11111111-1111-4111-8111-111111111112",
    kind: "SEARCH_OPTIONS",
    revision: 1,
    status: "PROPOSED",
    params: { polCode: "VNHPH", podCode: "DEHAM" },
    evidence: {},
    blockers: ["Tra giá cần loại cont, số lượng và trọng lượng (kg) hợp lệ."],
  };
  await mockCopilot(page, () => ({ replyText: "Kiểm tra thẻ tra cứu.", proposal }));
  const revised = {
    ...proposal,
    params: { ...proposal.params, searchMode: "SCHEDULES_ONLY" },
    revision: 2,
    blockers: [],
  };
  await page.route(`**/api/copilot/proposals/${proposal.id}`, async (route) => {
    expect(route.request().method()).toBe("PATCH");
    expect(route.request().postDataJSON()).toMatchObject({ revision: 1, patch: { searchMode: "SCHEDULES_ONLY" } });
    await route.fulfill({ json: revised });
  });
  await page.route(`**/api/copilot/proposals/${proposal.id}/confirm`, async (route) => {
    expect(route.request().postDataJSON()).toEqual({ revision: 2 });
    await route.fulfill({ json: { ...revised, status: "CONFIRMED" } });
  });

  await login(page);
  await page.getByRole("button", { name: "Mở Trợ lý GFL", exact: true }).click();
  await attachCurrentContext(page);
  await page.getByRole("textbox", { name: "Tin nhắn GFL AI" }).fill("Tra cứu VNHPH đi DEHAM");
  await page.getByRole("button", { name: "Gửi tin nhắn", exact: true }).click();
  const card = page.getByRole("region", { name: "Đề xuất tra cứu phương án" });
  const scope = card.getByLabel("Phạm vi tra cứu");
  await expect(scope).toHaveValue("WITH_PRICES");
  await expect(card.getByRole("button", { name: "Xác nhận tra cứu" })).toBeDisabled();

  await scope.selectOption("SCHEDULES_ONLY");
  await expect(card.getByRole("spinbutton", { name: "Số lượng" })).toHaveCount(0);
  await card.getByRole("button", { name: "Lưu & tra cứu" }).click();
  await expect(card).toContainText("Đã tra");
  await expect(scope).toHaveCount(0);
});

test("AI proposals: check and edit, confirm a search, open it in the Planner, watch option 2", async ({ page }, info) => {
  const searchProposal: any = {
    ...base,
    id: "11111111-1111-4111-8111-111111111111",
    kind: "SEARCH_OPTIONS",
    revision: 1,
    status: "PROPOSED",
    params: { searchMode: "WITH_PRICES", polCode: "VNHPH", podCode: "DEHAM", equipmentType: "40HC", containerQuantity: 2, cargoGrossWeightKg: 18000, isHazardous: false },
    evidence: {
      polCode: { source: "VERIFIED_TEXT", quote: "Hai Phong VNHPH" },
      podCode: { source: "VERIFIED_TEXT", quote: "DEHAM" },
      equipmentType: { source: "AI_UNVERIFIED", quote: "1x40HC" },
      containerQuantity: { source: "AI_UNVERIFIED" },
    },
    blockers: ["Kiểm tra lại: Loại cont, Số lượng (AI đọc từ tệp, chưa xác minh)."],
  };
  const watchProposal: any = {
    ...base,
    id: "22222222-2222-4222-8222-222222222222",
    kind: "WATCH_OPTION",
    revision: 1,
    status: "PROPOSED",
    params: { searchProposalId: searchProposal.id, searchId: "s", position: 2, scheduleId: "OPT-2", option: option(2, 1990), watchPrice: true },
    evidence: {},
    blockers: [],
  };
  const replies = [
    {
      replyText: "Tôi đọc được yêu cầu VNHPH → DEHAM. Kiểm tra thẻ bên dưới rồi xác nhận.",
      proposal: searchProposal,
      grounding: { toolEvidence: [{ tool: "FIND_LOCATION", query: "Hai Phong", source: "GFL_CUSTOMS_REFERENCE", items: ["VNHPH · Hải Phòng"], hasMore: false }] },
    },
    { replyText: "Thẻ bên dưới để theo dõi phương án 2.", proposal: watchProposal },
  ];
  await mockCopilot(page, (_request, index) => replies[index - 1]);
  const calls: { path: string; body: any }[] = [];
  await page.context().route("**/api/copilot/proposals/**", async (route) => {
    const url = new URL(route.request().url());
    const body = route.request().method() === "GET" ? null : route.request().postDataJSON();
    calls.push({ path: url.pathname.replace("/api/copilot/proposals/", ""), body });
    const [id, action] = url.pathname.split("/").slice(4);
    const card = id === searchProposal.id ? searchProposal : watchProposal;
    if (route.request().method() === "PATCH") {
      Object.assign(card.params, body.patch);
      card.revision++;
      card.edited = Object.keys(body.patch);
      for (const f of Object.keys(body.patch)) if (f !== "cargoChecked") card.evidence[f] = { source: "STAFF" };
      card.blockers = card.params.cargoChecked ? [] : card.blockers;
    } else if (action === "confirm") {
      expect(body.revision).toBe(card.revision);
      card.status = "CONFIRMED";
      card.result = card === searchProposal
        ? {
            searchId: "s",
            searchedAt: new Date().toISOString(),
            order: ["OPT-1", "OPT-2", "OPT-3", "OPT-4"],
            options: [option(1, 1850), option(2, 1990), option(3, null)],
            total: 4,
            filters: { polCode: "VNHPH", podCode: "DEHAM", equipmentType: "40HC", containerQuantity: card.params.containerQuantity, priority: "SHORTEST_TRANSIT" },
            dataSourceMode: "MOCK",
          }
        : {
            monitorId: "33333333-3333-4333-8333-333333333333",
            created: true,
            priceWatched: true,
            delivery: {
              saved: "Đã lưu theo dõi",
              background: { on: true, textVi: "Kiểm tra nền bằng dữ liệu MOCK (TEST)." },
              notification: "Thông báo trong ứng dụng.",
            },
          };
    }
    await route.fulfill({ json: card });
  });

  await login(page);
  await page.getByRole("button", { name: "Mở Trợ lý GFL", exact: true }).click();
  await attachCurrentContext(page);
  const input = page.getByRole("textbox", { name: "Tin nhắn GFL AI" });
  await input.fill("Khách hỏi Hai Phong VNHPH đi DEHAM, xem tệp đính kèm");
  await page.getByRole("button", { name: "Gửi tin nhắn", exact: true }).click();
  const card = page.getByRole("region", { name: "Đề xuất tra cứu phương án" });
  await expect(card).toContainText("Chờ xác nhận");
  await expect(card.getByText("AI trích, chưa xác minh")).toHaveCount(2);
  await expect(card.getByText("✓ có trong nội dung")).toHaveCount(2);
  await expect(card.getByRole("button", { name: "Xác nhận tra cứu" })).toBeDisabled();
  await page.getByText("Nguồn tra cứu", { exact: true }).click();
  await expect(page.getByText("VNHPH · Hải Phòng", { exact: true })).toBeVisible();
  const scope = card.getByLabel("Phạm vi tra cứu");
  await scope.selectOption("SCHEDULES_ONLY");
  await expect(card.getByRole("spinbutton", { name: "Số lượng" })).toHaveCount(0);
  await expect(card.getByLabel("Khởi hành từ")).toBeVisible();
  await scope.selectOption("WITH_PRICES");
  await expect(card.getByRole("spinbutton", { name: "Số lượng" })).toHaveValue("2");
  expect(calls).toHaveLength(0);
  for (const width of info.project.name === "desktop" ? [1440, 1280] : []) {
    await page.setViewportSize({ width, height: 1000 });
    await noOverflow(page, `proposal card ${width}`);
  }
  await noOverflow(page, "proposal card");
  await page.screenshot({ path: info.outputPath("ai-search-proposal.png") });

  // Staff edits the quantity and confirms the cargo check: one PATCH, then confirm at the new revision.
  await card.getByRole("spinbutton", { name: "Số lượng" }).fill("1");
  await card.getByRole("checkbox", { name: /Tôi đã kiểm tra thông tin hàng/ }).check();
  await card.getByRole("button", { name: "Lưu & tra cứu" }).click();
  await expect(card).toContainText("Đã tra");
  expect(calls.map((c) => c.path)).toEqual([searchProposal.id, `${searchProposal.id}/confirm`]);
  expect(calls[0].body).toEqual({ revision: 1, patch: { containerQuantity: 1, cargoChecked: true } });
  expect(calls[1].body).toEqual({ revision: 2 });
  await expect(card.getByRole("listitem")).toHaveCount(3);
  await expect(card).toContainText("1,850 USD/40HC (QQ)");
  await expect(card).toContainText("Chưa có giá cho chuyến này");
  await expect(card).toContainText("4 phương án, hiển thị 3 đầu tiên");
  await noOverflow(page, "search result card");
  await page.screenshot({ path: info.outputPath("ai-search-result.png") });

  await input.fill("Theo dõi chuyến thứ hai");
  await page.getByRole("button", { name: "Gửi tin nhắn", exact: true }).click();
  const watch = page.getByRole("region", { name: "Đề xuất theo dõi phương án" });
  await expect(watch).toContainText("2. Hapag-Lloyd · DEMO VESSEL 2");
  await expect(watch.getByRole("checkbox", { name: /Theo dõi cả giá/ })).toBeChecked();
  await watch.getByRole("button", { name: "Xác nhận theo dõi" }).click();
  await expect(watch).toContainText("Đã theo dõi");
  await expect(watch).toContainText("Đã lưu theo dõi");
  await expect(watch).toContainText("Kiểm tra nền bằng dữ liệu MOCK (TEST).");
  await expect(watch).toContainText("Thông báo trong ứng dụng.");
  await expect(watch.getByRole("button", { name: "Mở mục theo dõi" })).toBeVisible();
  await noOverflow(page, "watch card");
  await page.screenshot({ path: info.outputPath("ai-watch-confirmed.png") });

  // "Mở Planner" shows the same conditions in the Planner (real MOCK search).
  await card.getByRole("button", { name: "Mở Planner" }).click();
  await expect(page.locator("#planner-polCode")).toHaveValue(/VNHPH/);
  await expect(page.getByTestId("option-card").first()).toBeVisible();
});

test("AI proposals: pause a watch, assign a customer, resolve an alert — all staff-confirmed", async ({ page }, info) => {
  await page.route("**/api/operations/customers", (route) =>
    route.fulfill({ json: [{ id: "cust-1", name: "Example Shipper 03" }, { id: "cust-2", name: "Example Shipper 02" }] }),
  );
  const watchEdit: any = {
    ...base,
    id: "44444444-4444-4444-8444-444444444444",
    kind: "WATCH_EDIT",
    revision: 1,
    status: "PROPOSED",
    params: { monitorId: "mon-1", pause: true },
    evidence: {},
    blockers: [],
  };
  const assignCustomer: any = {
    ...base,
    id: "55555555-5555-4555-8555-555555555555",
    kind: "RFQ_ASSIGN_CUSTOMER",
    revision: 1,
    status: "PROPOSED",
    params: { rfqId: "rfq-1", customerNameHint: "Example Shipper 03" },
    evidence: {},
    blockers: ["Chọn khách hàng cho yêu cầu này."],
  };
  const alertResolve: any = {
    ...base,
    id: "66666666-6666-4666-8666-666666666666",
    kind: "ALERT_RESOLVE",
    revision: 1,
    status: "PROPOSED",
    params: { alertId: "alert-1", state: "RESOLVED", note: "Đã gọi khách xác nhận lịch mới." },
    evidence: {},
    blockers: [],
  };
  const replies = [
    { replyText: "Thẻ bên dưới để tạm dừng mục theo dõi.", proposal: watchEdit },
    { replyText: "Thẻ bên dưới để gán khách hàng.", proposal: assignCustomer },
    { replyText: "Thẻ bên dưới để xử lý cảnh báo.", proposal: alertResolve },
  ];
  await mockCopilot(page, (_request, index) => replies[index - 1]);
  await page.context().route("**/api/copilot/proposals/**", async (route) => {
    const url = new URL(route.request().url());
    const body = route.request().method() === "GET" ? null : route.request().postDataJSON();
    const [id, action] = url.pathname.split("/").slice(4);
    const card = [watchEdit, assignCustomer, alertResolve].find((c) => c.id === id)!;
    if (route.request().method() === "PATCH") {
      Object.assign(card.params, body.patch);
      card.revision++;
      card.edited = Object.keys(body.patch);
      card.blockers = card.kind === "RFQ_ASSIGN_CUSTOMER" && !card.params.customerId ? card.blockers : [];
    } else if (action === "confirm") {
      expect(body.revision).toBe(card.revision);
      card.status = "CONFIRMED";
      card.result =
        card.kind === "WATCH_EDIT"
          ? {
              monitorId: card.params.monitorId,
              state: "PAUSED",
              ...(card.params.priceThresholdPct !== undefined || card.params.priceAlertMode
                ? { priceThresholdPct: card.params.priceThresholdPct, priceAlertMode: card.params.priceAlertMode }
                : {}),
            }
          : card.kind === "RFQ_ASSIGN_CUSTOMER"
            ? { rfqId: card.params.rfqId, companyName: "Example Shipper 03" }
            : { alertId: card.params.alertId, state: "RESOLVED" };
    }
    await route.fulfill({ json: card });
  });

  await login(page);
  await page.getByRole("button", { name: "Mở Trợ lý GFL", exact: true }).click();
  await attachCurrentContext(page);
  const input = page.getByRole("textbox", { name: "Tin nhắn GFL AI" });

  await input.fill("Tạm dừng mục theo dõi này giúp tôi");
  await page.getByRole("button", { name: "Gửi tin nhắn", exact: true }).click();
  const watchCard = page.getByRole("region", { name: "Đề xuất sửa mục theo dõi" });
  await expect(watchCard).toContainText("Chờ xác nhận");
  await expect(watchCard.getByLabel("Trạng thái theo dõi")).toHaveValue("pause");
  await watchCard.getByLabel("Chế độ cảnh báo giá").selectOption("PERCENT_THRESHOLD");
  await watchCard.getByLabel("Ngưỡng báo giá (%)").fill("5");
  await noOverflow(page, "watch edit card");
  await watchCard.getByRole("button", { name: "Lưu & lưu" }).click();
  await expect(watchCard).toContainText("Đã lưu");
  await expect(watchCard).toContainText("Đã tạm dừng theo dõi.");
  await expect(watchCard).toContainText("Cảnh báo giá: Theo ngưỡng phần trăm (5%).");

  await input.fill("Khách là Example Shipper 03");
  await page.getByRole("button", { name: "Gửi tin nhắn", exact: true }).click();
  const assignCard = page.getByRole("region", { name: "Đề xuất gán khách hàng" });
  await expect(assignCard).toContainText("AI đọc được tên khách");
  await expect(assignCard.getByRole("button", { name: /Xác nhận gán khách/ })).toBeDisabled();
  await assignCard.getByLabel("Khách hàng").selectOption("cust-1");
  await noOverflow(page, "rfq assign card");
  await assignCard.getByRole("button", { name: "Lưu & gán khách" }).click();
  await expect(assignCard).toContainText("Đã gán khách");
  await expect(assignCard).toContainText("Đã gán khách hàng: Example Shipper 03.");

  await input.fill("Đã gọi khách xác nhận lịch mới, xử lý xong cảnh báo này");
  await page.getByRole("button", { name: "Gửi tin nhắn", exact: true }).click();
  const alertCard = page.getByRole("region", { name: "Đề xuất xử lý cảnh báo" });
  await expect(alertCard.getByLabel("Ghi chú")).toHaveValue("Đã gọi khách xác nhận lịch mới.");
  await noOverflow(page, "alert resolve card");
  await alertCard.getByRole("button", { name: "Xác nhận xử lý" }).click();
  await expect(alertCard).toContainText("Đã xử lý");
  await expect(alertCard).toContainText("Đã đánh dấu đã xử lý xong.");
  await page.screenshot({ path: info.outputPath("ai-watchedit-assign-alert.png") });
});

test("AI proposals: create a customer, edit it, add a contact, hide/restore a request, refresh T&T, review a request", async ({ page }, info) => {
  const customerCreate: any = {
    ...base,
    id: "77777777-7777-4777-8777-777777777777",
    kind: "CUSTOMER_CREATE",
    revision: 1,
    status: "PROPOSED",
    params: { name: "Pacific Trading JSC", notes: "Khách mới qua chat" },
    evidence: {},
    blockers: [],
  };
  const recordVisibility: any = {
    ...base,
    id: "88888888-8888-4888-8888-888888888888",
    kind: "RECORD_VISIBILITY",
    revision: 1,
    status: "PROPOSED",
    params: { entityType: "REQUEST", entityId: "req-1", hidden: true },
    evidence: {},
    blockers: [],
  };
  const trackingRefresh: any = {
    ...base,
    id: "99999999-9999-4999-9999-999999999999",
    kind: "TRACKING_REFRESH",
    revision: 1,
    status: "PROPOSED",
    params: { shipmentId: "ship-1" },
    evidence: {},
    blockers: [],
  };
  const reviewConfirm: any = {
    ...base,
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    kind: "RFQ_REVIEW_CONFIRM",
    revision: 1,
    status: "PROPOSED",
    params: { rfqId: "rfq-1" },
    evidence: {},
    blockers: [],
  };
  const replies = [
    { replyText: "Thẻ bên dưới để tạo khách hàng mới.", proposal: customerCreate },
    { replyText: "Thẻ bên dưới để ẩn yêu cầu này.", proposal: recordVisibility },
    { replyText: "Thẻ bên dưới để làm mới T&T.", proposal: trackingRefresh },
    { replyText: "Thẻ bên dưới để rà soát yêu cầu.", proposal: reviewConfirm },
  ];
  await mockCopilot(page, (_request, index) => replies[index - 1]);
  await page.context().route("**/api/copilot/proposals/**", async (route) => {
    const url = new URL(route.request().url());
    const body = route.request().method() === "GET" ? null : route.request().postDataJSON();
    const [id, action] = url.pathname.split("/").slice(4);
    const card = [customerCreate, recordVisibility, trackingRefresh, reviewConfirm].find((c) => c.id === id)!;
    if (route.request().method() === "PATCH") {
      Object.assign(card.params, body.patch);
      card.revision++;
      card.edited = Object.keys(body.patch);
    } else if (action === "confirm") {
      expect(body.revision).toBe(card.revision);
      card.status = "CONFIRMED";
      card.result =
        card.kind === "CUSTOMER_CREATE"
          ? { customerId: "cust-new", name: card.params.name }
          : card.kind === "RECORD_VISIBILITY"
            ? { entityType: card.params.entityType, entityId: card.params.entityId, hidden: card.params.hidden }
            : card.kind === "TRACKING_REFRESH"
              ? { shipmentId: card.params.shipmentId, outcome: "COMPLETE" }
              : { rfqId: card.params.rfqId, companyName: "Example Shipper 03" };
    }
    await route.fulfill({ json: card });
  });

  await login(page);
  await page.getByRole("button", { name: "Mở Trợ lý GFL", exact: true }).click();
  await attachCurrentContext(page);
  const input = page.getByRole("textbox", { name: "Tin nhắn GFL AI" });

  await input.fill("Tạo khách hàng mới Pacific Trading JSC");
  await page.getByRole("button", { name: "Gửi tin nhắn", exact: true }).click();
  const createCard = page.getByRole("region", { name: "Đề xuất tạo khách hàng mới" });
  await expect(createCard.getByLabel("Tên khách hàng")).toHaveValue("Pacific Trading JSC");
  await noOverflow(page, "customer create card");
  await createCard.getByRole("button", { name: "Xác nhận tạo" }).click();
  await expect(createCard).toContainText("Đã lưu khách hàng: Pacific Trading JSC.");

  await input.fill("Ẩn yêu cầu này giúp tôi");
  await page.getByRole("button", { name: "Gửi tin nhắn", exact: true }).click();
  const visibilityCard = page.getByRole("region", { name: "Đề xuất ẩn hoặc khôi phục bản ghi" });
  await expect(visibilityCard.getByLabel("Hành động")).toHaveValue("hide");
  await noOverflow(page, "record visibility card");
  await visibilityCard.getByRole("button", { name: "Xác nhận lưu" }).click();
  await expect(visibilityCard).toContainText("Đã ẩn yêu cầu khách hàng.");

  await input.fill("Làm mới T&T giúp tôi");
  await page.getByRole("button", { name: "Gửi tin nhắn", exact: true }).click();
  const trackingCard = page.getByRole("region", { name: "Đề xuất làm mới T&T" });
  await noOverflow(page, "tracking refresh card");
  await trackingCard.getByRole("button", { name: "Xác nhận làm mới" }).click();
  await expect(trackingCard).toContainText("Đã làm mới.");

  await input.fill("Yêu cầu này đủ rồi, đánh dấu đã rà soát");
  await page.getByRole("button", { name: "Gửi tin nhắn", exact: true }).click();
  const reviewCard = page.getByRole("region", { name: "Đề xuất đánh dấu đã rà soát yêu cầu" });
  await noOverflow(page, "rfq review card");
  await reviewCard.getByRole("button", { name: "Xác nhận rà soát" }).click();
  await expect(reviewCard).toContainText("Đã rà soát yêu cầu của Example Shipper 03.");
  await page.screenshot({ path: info.outputPath("ai-customer-visibility-tracking-review.png") });
});

test("AI proposals: lập báo giá khách hàng từ thẻ kết quả, ghi nhận lô hàng mới, sửa lô hàng đang mở", async ({ page }, info) => {
  await page.route("**/api/operations/customers", (route) =>
    route.fulfill({ json: [{ id: "cust-1", name: "Example Shipper 03" }, { id: "cust-2", name: "Example Shipper 02" }] }),
  );
  const quoteCustomer: any = {
    ...base,
    id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    kind: "QUOTE_CUSTOMER",
    revision: 1,
    status: "PROPOSED",
    params: { searchProposalId: "search-1", searchId: "s", position: 1, scheduleId: "OPT-1", option: option(1, 1850) },
    evidence: {},
    blockers: ["Chọn khách hàng cho báo giá này."],
  };
  const shipmentCreate: any = {
    ...base,
    id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    kind: "SHIPMENT_CREATE",
    revision: 1,
    status: "PROPOSED",
    params: { reference: "AI-SHIP-001", customerNameHint: "Example Shipper 03" },
    evidence: {},
    blockers: ["Chọn khách hàng cho lô hàng này.", "Cần cảng đi và cảng đến."],
  };
  const shipmentUpdate: any = {
    ...base,
    id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    kind: "SHIPMENT_UPDATE",
    revision: 1,
    status: "PROPOSED",
    params: { shipmentId: "ship-1", status: "ARRIVED", note: "Cập nhật theo email hãng tàu." },
    evidence: {},
    blockers: [],
  };
  const replies = [
    { replyText: "Thẻ bên dưới để lập báo giá.", proposal: quoteCustomer },
    { replyText: "Thẻ bên dưới để ghi nhận lô hàng mới.", proposal: shipmentCreate },
    { replyText: "Thẻ bên dưới để sửa lô hàng.", proposal: shipmentUpdate },
  ];
  await mockCopilot(page, (_request, index) => replies[index - 1]);
  await page.context().route("**/api/copilot/proposals/**", async (route) => {
    const url = new URL(route.request().url());
    const body = route.request().method() === "GET" ? null : route.request().postDataJSON();
    const [id, action] = url.pathname.split("/").slice(4);
    const card = [quoteCustomer, shipmentCreate, shipmentUpdate].find((c) => c.id === id)!;
    if (route.request().method() === "PATCH") {
      Object.assign(card.params, body.patch);
      card.revision++;
      card.edited = Object.keys(body.patch);
      card.blockers =
        card.kind === "QUOTE_CUSTOMER"
          ? card.params.customerId ? [] : card.blockers
          : card.kind === "SHIPMENT_CREATE"
            ? card.params.customerId && card.params.polCode && card.params.podCode ? [] : card.blockers
            : card.blockers;
    } else if (action === "confirm") {
      expect(body.revision).toBe(card.revision);
      card.status = "CONFIRMED";
      card.result =
        card.kind === "QUOTE_CUSTOMER"
          ? { quoteId: "quote-1", sellUnit: "1900.00", total: "3800.00", currency: "USD" }
          : card.kind === "SHIPMENT_CREATE"
            ? { shipmentId: "ship-new", reference: card.params.reference }
            : { shipmentId: card.params.shipmentId, status: card.params.status };
    }
    await route.fulfill({ json: card });
  });

  await login(page);
  await page.getByRole("button", { name: "Mở Trợ lý GFL", exact: true }).click();
  await attachCurrentContext(page);
  const input = page.getByRole("textbox", { name: "Tin nhắn GFL AI" });

  await input.fill("Lập báo giá cho khách từ phương án 1 giúp tôi");
  await page.getByRole("button", { name: "Gửi tin nhắn", exact: true }).click();
  const quoteCard = page.getByRole("region", { name: "Đề xuất lập và phát hành báo giá khách hàng" });
  await expect(quoteCard.getByRole("button", { name: /Xác nhận phát hành báo giá/ })).toBeDisabled();
  await quoteCard.getByLabel("Khách hàng").selectOption("cust-1");
  await quoteCard.getByLabel("Phụ thu (tuỳ chọn)").fill("50");
  await noOverflow(page, "quote customer card");
  await quoteCard.getByRole("button", { name: "Lưu & phát hành báo giá" }).click();
  await expect(quoteCard).toContainText("Đã phát hành");
  await expect(quoteCard).toContainText("Đã phát hành báo giá: 1900.00 USD/đơn vị · tổng 3800.00 USD.");

  await input.fill("Ghi nhận lô hàng mới AI-SHIP-001 cho Example Shipper 03");
  await page.getByRole("button", { name: "Gửi tin nhắn", exact: true }).click();
  const shipmentCard = page.getByRole("region", { name: "Đề xuất ghi nhận lô hàng mới" });
  await expect(shipmentCard).toContainText("AI đọc được tên khách");
  await expect(shipmentCard.getByLabel("Mã tham chiếu")).toHaveValue("AI-SHIP-001");
  await shipmentCard.getByLabel("Khách hàng").selectOption("cust-1");
  await pickPort(shipmentCard.getByLabel("Cảng đi", { exact: true }), "VNHPH");
  await pickPort(shipmentCard.getByLabel("Cảng đến", { exact: true }), "DEHAM");
  await noOverflow(page, "shipment create card");
  await shipmentCard.getByRole("button", { name: "Lưu & ghi nhận lô hàng" }).click();
  await expect(shipmentCard).toContainText("Đã ghi nhận");
  await expect(shipmentCard).toContainText("Đã ghi nhận lô hàng: AI-SHIP-001.");

  await input.fill("Lô hàng này đã đến cảng rồi, cập nhật giúp tôi");
  await page.getByRole("button", { name: "Gửi tin nhắn", exact: true }).click();
  const updateCard = page.getByRole("region", { name: "Đề xuất sửa lô hàng" });
  await expect(updateCard.getByLabel("Trạng thái")).toHaveValue("ARRIVED");
  await expect(updateCard.getByLabel("Ghi chú")).toHaveValue("Cập nhật theo email hãng tàu.");
  await noOverflow(page, "shipment update card");
  await updateCard.getByRole("button", { name: "Xác nhận lưu" }).click();
  await expect(updateCard).toContainText("Đã lưu lô hàng — trạng thái: Đã đến cảng.");
  await page.screenshot({ path: info.outputPath("ai-quote-shipment-create-update.png") });
});
