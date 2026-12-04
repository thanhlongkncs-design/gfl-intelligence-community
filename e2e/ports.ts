import {
  test,
  expect,
  type Locator,
  type Page,
  type TestInfo,
  type Request,
} from "@playwright/test";
import { normalizeHapagDcsaError } from "../backend/carriers/hapagLloydScheduleAdapter";
import { testLabel } from "./testLabels";
import { INITIAL_SMART_EMAIL_REQUESTS } from "../tests/fixtures/oceanDomain.ts";

/** Commit a port code in a PortPicker combobox (type + Enter), as staff would. */
export async function pickPort(combobox: Locator, code: string) {
  await combobox.fill(code);
  await combobox.press("Enter");
  await expect(combobox).toHaveValue(code);
  await expect(combobox).toHaveAttribute("data-port-code", code);
}

const UNVERIFIED = "EGPSD";

async function nav(page: Page, label: string) {
  await expect(page.getByRole("banner")).toBeVisible();
  const menu = page.getByRole("button", { name: "Mở menu", exact: true });
  if (await menu.isVisible()) await menu.click();
  await page
    .getByRole("navigation", { name: "Điều hướng chính" })
    .getByRole("button", { name: new RegExp("^" + label) })
    .click();
}
const searchButton = (page: Page) =>
  page
    .getByRole("region", { name: "Điều kiện tìm kiếm" })
    .getByRole("button", { name: "Tìm phương án", exact: true });
const isCarrierSearch = (r: Request) =>
  /\/api\/carriers\/(search|schedules\/search|rates\/search)$/.test(new URL(r.url()).pathname);

/** Runs after the shared authenticated B2.2 journey; preserves the login quota. */
export async function verifyPortPickerJourney(page: Page, info: TestInfo) {
  await test.step("Planner PortPicker: keyboard, neutral valid codes, invalid input and no search while typing", async () => {
    await nav(page, "Tìm phương án");
    const pol = page.getByRole("combobox", { name: "Cảng đi (POL)", exact: true });
    const pod = page.getByRole("combobox", { name: "Cảng đến (POD)", exact: true });
    // The preceding B2.2 steps deliberately leave a linked RFQ and a selected route.
    await page.getByTitle("Ẩn thông tin yêu cầu", { exact: true }).click();
    await expect(pol).toHaveAttribute("aria-autocomplete", "list");

    // Search by name with diacritics folded, choose with the keyboard.
    await pol.fill("hai phong");
    await expect(pol).toHaveAttribute("aria-expanded", "true");
    const listbox = page.locator("#planner-polCode-listbox");
    const haiPhong = listbox.locator('[data-port-option="VNHPH"]');
    await expect(haiPhong).toContainText("Hải Phòng");
    const haiPhongId = await haiPhong.getAttribute("id");
    for (let i = 0; i < 20 && await pol.getAttribute("aria-activedescendant") !== haiPhongId; i++)
      await pol.press("ArrowDown");
    await expect(pol).toHaveAttribute("aria-activedescendant", haiPhongId!);
    await pol.press("Enter");
    await expect(pol).toHaveValue("VNHPH");
    await expect(pol).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator('[data-port-status="KNOWN_DIRECTORY"]').first()).toContainText(
      "Hải Phòng",
    );

    // Let the preceding navigation/unlink settle its CACHE_ONLY load.
    await page.waitForTimeout(600);
    const committedPod = await pod.getAttribute("data-port-code");
    // Typing a partial code never commits a filter and never calls a carrier.
    const searches: Request[] = [];
    page.on("request", (r) => {
      if (isCarrierSearch(r)) searches.push(r);
    });
    await pod.click();
    await pod.fill("EGPS");
    await page.waitForTimeout(600);
    expect(searches).toEqual([]);
    await expect(pod).toHaveAttribute("data-port-code", committedPod!);

    // Escape restores the committed value.
    await pod.press("Escape");
    await expect(pod).toHaveValue(committedPod!);

    // Malformed input is refused with a reason; the previous value stays.
    await pickPort(pod, "DEHAM");
    await pod.fill("VN1PH");
    await expect(page.locator("#planner-podCode-listbox")).toBeHidden();
    await pod.press("Enter");
    await expect(page.getByRole("alert").filter({ hasText: "VN1PH" })).toContainText("2–9");
    await expect(pod).toHaveValue("DEHAM");
    await expect(pod).toHaveAttribute("aria-invalid", "true");

    // Syntax-valid codes need no verification warning and carry no provider claim.
    await pod.fill(UNVERIFIED.toLowerCase());
    await expect(page.locator(`[data-port-option="${UNVERIFIED}"]`)).toContainText(`Dùng mã ${UNVERIFIED}`);
    await pod.press("Enter");
    await expect(pod).toHaveValue(UNVERIFIED);
    await expect(page.locator('[data-port-status="UNVERIFIED"]')).toHaveCount(0);
    await expect(page.locator("main")).not.toContainText(/chưa xác minh|chưa rõ tên cảng|ngoài danh mục/);
    await expect(page.locator("[data-port-evidence]")).toHaveCount(0);

    // Explicit search sends the actual codes; MOCK has no data → explicit, not "confirmed".
    const sent = page.waitForRequest(
      (r) => isCarrierSearch(r) && r.postDataJSON()?.livePolicy === "CACHE_FIRST",
    );
    await searchButton(page).click();
    const body = (await sent).postDataJSON();
    expect(body.filters.polCode).toBe("VNHPH");
    expect(body.filters.podCode).toBe(UNVERIFIED);
    await expect(page.getByText("Không tìm thấy lịch trong điều kiện hiện tại", { exact: true })).toBeVisible();

    // Self-route is flagged and never sent to a carrier.
    searches.length = 0;
    await pickPort(pod, "VNHPH");
    await expect(
      page.getByText("Cảng đi và cảng đến không được trùng nhau.").first(),
    ).toBeVisible();
    await searchButton(page).click();
    await page.waitForTimeout(500);
    expect(searches).toEqual([]);

    // One field-level error takes precedence and has one accessible error id.
    await pod.fill("VN1PH");
    await pod.press("Enter");
    await expect(page.getByRole("alert").filter({ hasText: "VN1PH" })).toBeVisible();
    await expect(page.locator("#planner-podCode-error")).toHaveCount(0);
    await expect(page.locator("#planner-podCode-input-error")).toHaveCount(1);
    await expect(pod).toHaveAttribute("aria-describedby", /planner-podCode-input-error/);
    await expect(page.getByText("Cảng đi và cảng đến không được trùng nhau.", { exact: true })).toHaveCount(0);
    await pickPort(pod, "VNHPH");

    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await page.screenshot({ path: info.outputPath("planner-portpicker.png") });
  });
  await test.step("search feedback: provider rejection, system failures, neutral empty and stale route isolation", async () => {
    const pod = page.getByRole("combobox", { name: "Cảng đến (POD)", exact: true });
    const main = page.locator("main");
    let scenario = "empty";
    let release!: () => void;
    let pendingResponse = Promise.resolve();
    const pattern = /\/api\/carriers\/(?:search|schedules\/search)$/;
    const normalized = (status: number, errorCode: string, detail: string) => normalizeHapagDcsaError({
      statusCode: status, providerCorrelationReference: "BROWSER-STUB-REFERENCE",
      errors: [{ errorCode, property: "placeOfDelivery", errorCodeMessage: detail }],
    }, status, ["SYNTHETIC-SECRET"]);
    await page.route(pattern, async (route) => {
      const explicit = route.request().postDataJSON()?.livePolicy !== "CACHE_ONLY";
      const current = explicit ? scenario : "not-requested";
      if (current === "network") return route.abort("failed");
      if (current === "http-quota") return route.fulfill({ status: 429, json: { error: "Đã hết lượt tra cứu. Vui lòng chờ rồi thử lại." } });
      const error = current === "auth" ? normalized(401, "HTTP_401", "authorization=SYNTHETIC-SECRET")
        : current === "port" || current === "late" ? normalized(400, "7003", "Unknown destination location EGPSD")
          : current === "timeout" ? { ...normalized(504, "DCSA_TIMEOUT", "timeout"), category: "TIMEOUT", messageVi: "Hapag-Lloyd phản hồi quá thời gian. Vui lòng thử lại." }
            : current === "quota" ? { ...normalized(429, "SCHEDULES_LOCAL_DAILY_QUOTA_GUARD", "quota"), messageVi: "Đã hết lượt tra cứu lịch tàu. Chờ đến khi được phép tra cứu lại." }
              : undefined;
      const diagnostic = {
        carrierCode: "HLCU", carrierName: "Hapag-Lloyd", sourceProvider: "HAPAG_LLOYD_DCSA", sourceMode: "LIVE",
        sourceLabelVi: "LIVE · browser stub", status: error ? "ERROR" : current === "not-requested" ? "NOT_REQUESTED" : "EMPTY",
        items: [], error, durationMs: 1,
      };
      if (current === "late") await pendingResponse;
      await route.fulfill({ json: {
        schedules: [], offers: [], scheduleDiagnostics: [diagnostic], rateDiagnostics: error ? [diagnostic] : [],
        dataSourceMode: "LIVE_ONLY", hasPartialFailure: Boolean(error),
      } }).catch(() => {});
    });
    await pickPort(pod, UNVERIFIED);
    await expect(main.getByText('Chọn điều kiện rồi bấm “Tìm phương án”', { exact: true })).toBeVisible();
    const search = async (next: string) => {
      scenario = next;
      await searchButton(page).click();
    };
    await search("auth");
    await expect(page.getByTestId("schedule-diagnostics-banner")).toContainText("Xác thực thất bại");
    await expect(page.getByTestId("schedule-diagnostics-banner")).toContainText("Hapag-Lloyd");
    await expect(main.getByRole("alert")).toHaveCount(1);
    await expect(main.getByText(/Xác thực thất bại với Hapag-Lloyd/)).toHaveCount(1);
    await expect(main).not.toContainText("SYNTHETIC-SECRET");
    await expect(main.getByText("Không tìm thấy lịch trong điều kiện hiện tại", { exact: true })).toHaveCount(0);
    await expect(main.getByText("Mã tra cứu hãng: BROWSER-STUB-REFERENCE", { exact: true })).not.toBeVisible();
    await main.getByText("Chi tiết tra cứu", { exact: true }).click();
    await expect(main.getByText("Mã tra cứu hãng: BROWSER-STUB-REFERENCE", { exact: true })).toBeVisible();
    await search("port");
    await expect(main.getByText(/Unknown destination location EGPSD/)).toHaveCount(1);
    await expect(main).toContainText("Kiểm tra mã cảng và điều kiện tìm kiếm");
    await page.screenshot({ path: info.outputPath("provider-rejection.png") });

    // Committing a different route removes the old provider error immediately.
    await pickPort(pod, "DEHAM");
    await expect(main).not.toContainText("Unknown destination location EGPSD");
    await expect(main.getByText("Không tìm thấy lịch trong điều kiện hiện tại", { exact: true })).toHaveCount(0);
    await expect(main.getByText('Chọn điều kiện rồi bấm “Tìm phương án”', { exact: true })).toBeVisible();
    for (const [kind, text] of [
      ["network", "Chưa kết nối được dịch vụ tra cứu"], ["timeout", "Hapag-Lloyd phản hồi quá thời gian"],
      ["quota", "Đã hết lượt tra cứu lịch tàu"], ["http-quota", "Đã hết lượt tra cứu"],
    ]) {
      await search(kind);
      await expect(page.getByTestId("schedule-diagnostics-banner")).toContainText(text);
      await expect(main.getByText("Không tìm thấy lịch trong điều kiện hiện tại", { exact: true })).toHaveCount(0);
      await expect(main.getByRole("button", { name: "Thử tra cứu lại", exact: true })).toHaveCount(1);
    }
    // A response started for the old route cannot resurrect an error after editing.
    pendingResponse = new Promise<void>((r) => { release = r; });
    const pending = page.waitForRequest((r) => isCarrierSearch(r) && r.postDataJSON()?.livePolicy === "CACHE_FIRST");
    await search("late");
    await pending;
    await pickPort(pod, UNVERIFIED);
    release();
    await expect(main.getByText('Chọn điều kiện rồi bấm “Tìm phương án”', { exact: true })).toBeVisible();
    await expect(main).not.toContainText("Unknown destination location EGPSD");
    await search("empty");
    await expect(main.getByText("Không tìm thấy lịch trong điều kiện hiện tại", { exact: true })).toHaveCount(1);
    await expect(main).not.toContainText(/chưa xác minh|danh mục mẫu|không xác nhận hãng|chưa rõ tên cảng/);
    const size = page.viewportSize()!;
    await page.setViewportSize({ width: info.project.use.hasTouch ? 375 : 1440, height: size.height });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.getByText("Không tìm thấy lịch trong điều kiện hiện tại", { exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath("planner-neutral-empty.png") });
    await page.setViewportSize(size);
    await page.unroute(pattern);
  });
  await test.step("example catalog: localized labels, read-only six-character codes and stale responses", async () => {
    const pod = page.getByRole("combobox", { name: "Cảng đến (POD)", exact: true });
    const before = await pod.getAttribute("data-port-code");
    const explicitCalls: Request[] = [];
    const collect = (r: Request) => {
      if (isCarrierSearch(r) && r.postDataJSON()?.livePolicy !== "CACHE_ONLY")
        explicitCalls.push(r);
    };
    page.on("request", collect);
    await pod.fill("z");
    await expect(page.getByRole("status").filter({ hasText: "Nhập ít nhất 2 ký tự" })).toBeVisible();
    await expect(pod).toHaveAttribute("data-port-code", before!);
    await pod.fill("VN");
    await expect(page.locator('#planner-podCode-listbox [data-port-option="VNXQDL"]')).toBeVisible();
    await expect(page.locator('#planner-podCode-listbox [data-port-option="VNHPH"]')).toHaveCount(0);
    for (const code of ["VNXQDL", "VNXQBL", "VNXQCl", "JPZQ1"]) {
      await pod.fill(code);
      const option = page.locator(`#planner-podCode-listbox [data-port-option="${code}"]`);
      await expect(option).toBeVisible();
      await expect(option).toHaveAttribute("aria-disabled", "true");
      if (code === "VNXQDL") {
        await expect(option).toContainText("Bến Mẫu Đông");
        const size = page.viewportSize()!;
        await page.setViewportSize({ width: 375, height: size.height });
        await pod.scrollIntoViewIfNeeded();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true,
        );
        await page.screenshot({ path: info.outputPath("customs-reference-375.png") });
        await page.setViewportSize(size);
      }
      await pod.press("ArrowDown");
      await pod.press("Enter");
      await expect(pod).toHaveAttribute("data-port-code", before!);
      await expect(pod).toHaveValue(before!);
      await expect(
        page.getByRole("alert").filter({ hasText: /5 ký tự|2–9/ }),
      ).toBeVisible();
    }
    expect(explicitCalls).toEqual([]);

    // A late lookup cannot replace the current query, even if its response arrives.
    let release!: () => void;
    const blocked = new Promise<void>((r) => {
      release = r;
    });
    const pattern = "**/api/reference/locations?*";
    await page.route(pattern, async (route) => {
      if (new URL(route.request().url()).searchParams.get("q") === "ZZFAIL")
        return route.fulfill({ status: 503, json: { error: "reference unavailable" } });
      if (new URL(route.request().url()).searchParams.get("q") !== "ZZSTALE")
        return route.continue();
      await blocked;
      await route
        .fulfill({
          json: {
            source: "GFL_CUSTOMS_REFERENCE",
            items: [{ code: "EGPSD", displayName: "OLD STALE RESULT" }],
            hasMore: false,
          },
        })
        .catch(() => {});
    });
    const pending = page.waitForRequest(
      (r) => new URL(r.url()).searchParams.get("q") === "ZZSTALE",
    );
    await pod.fill("ZZSTALE");
    await pending;
    await pod.fill("vnxqa");
    const chosen = page.locator('#planner-podCode-listbox [data-port-option="VNXQA"]');
    await expect(chosen).toContainText("Cảng Mô Phỏng");
    release();
    await page.waitForTimeout(400);
    await expect(page.getByText("OLD STALE RESULT", { exact: true })).toHaveCount(0);
    await expect(pod).toHaveValue("vnxqa");
    await pod.fill("ZZFAIL");
    await expect(page.getByRole("status").filter({ hasText: "Chưa tải được gợi ý" })).toBeVisible();
    await expect(chosen).toHaveCount(0);
    await expect(pod).toHaveAttribute("data-port-code", before!);
    await pod.fill("vnxqa");
    await expect(chosen).toContainText("Cảng Mô Phỏng");
    await page.screenshot({ path: info.outputPath("customs-reference-candidate.png") });
    if (info.project.use.hasTouch) await chosen.tap();
    else await chosen.click();
    await expect(pod).toHaveValue("VNXQA");
    await expect(page.locator('[data-port-status="UNVERIFIED"]')).toHaveCount(0);
    await expect(page.locator("[data-port-evidence]")).toHaveCount(0);
    expect(explicitCalls).toEqual([]);
    await page.unroute(pattern);
    page.off("request", collect);
  });
  await test.step("RFQ PortPicker: unverified code saves, confirms, reloads, opens Planner; switch and touch selection", async () => {
    const catalogDestination = "VNXQA";
    await nav(page, "Yêu cầu khách hàng");
    await page.getByText("Khách hàng & liên hệ", { exact: true }).click();
    const customerName = testLabel("Khách hàng PortPicker", info.project.name);
    await page.getByLabel("Tên khách hàng", { exact: true }).fill(customerName);
    await page.getByRole("button", { name: "Tạo khách hàng", exact: true }).click();
    await expect(page.getByLabel("Khách hàng cho yêu cầu mới")).toHaveValue(/.+/);
    await page
      .getByRole("button", { name: /Thêm yêu cầu/ })
      .first()
      .click();
    const subject = testLabel("RFQ Hải Phòng – Cái Mép", info.project.name);
    await page.getByPlaceholder("VD: Xin lịch tàu 2x40HC Hải Phòng đi Hamburg").fill(subject);
    await page
      .getByPlaceholder("Ví dụ: Nhờ kiểm tra lịch tàu", { exact: false })
      .fill(INITIAL_SMART_EMAIL_REQUESTS[0].emailBody);
    await page.getByRole("button", { name: "Phân tích yêu cầu", exact: true }).click();
    await expect(page.getByLabel("Tiêu đề yêu cầu", { exact: true })).toHaveValue(subject);
    await expect(page.getByRole("region", { name: "Rà soát thông tin" })).toBeVisible();

    const dest = page.locator("#rfq-destinationLocode");
    await expect(dest).toHaveAttribute("role", "combobox");
    await dest.fill("cang mo phong");
    const catalogOption = page.locator('#rfq-destinationLocode-listbox [data-port-option="VNXQA"]');
    await expect(catalogOption).toContainText("Cảng Mô Phỏng");
    if (info.project.use.hasTouch) await catalogOption.tap();
    else await catalogOption.click();
    await expect(dest).toHaveValue(catalogDestination);
    await page.getByText("Điều kiện bổ sung", { exact: true }).click();
    const priority = page.getByLabel("Tiêu chí ưu tiên", { exact: true });
    await expect(priority.locator("option")).toHaveCount(7);
    await priority.selectOption("BEST_BALANCE");
    await expect(
      page.locator('#rfq-destinationLocode-status[data-port-status="UNVERIFIED"]'),
    ).toHaveCount(0);
    await page.getByRole('button',{name:'Lưu bản nháp',exact:true}).click();
    await expect(page.getByText('Đã lưu bản nháp.',{exact:true})).toBeVisible();
    const savedUrl=page.url();
    await page.reload();
    await expect(dest).toHaveValue(catalogDestination);
    const id=new URLSearchParams(new URL(savedUrl).hash.slice(1)).get('request');
    const saved=(await page.request.get('/api/operations/requests').then(r=>r.json())).find((r:any)=>r.id===id);
    expect(saved.confirmations.destinationLocode).not.toBe(true);
    await expect(page.locator('#rfq-destinationLocode-status[data-port-status="UNVERIFIED"]')).toHaveCount(0);
    await page.getByRole('button',{name:'Xác nhận & mở Planner',exact:true}).click();
    const searching = page.waitForRequest(
      (r) => new URL(r.url()).pathname === "/api/carriers/search" && r.method() === "POST",
    );
    await page.getByRole("button", { name: /Tìm phương án/ }).last().click();
    const body = (await searching).postDataJSON();
    expect(body.filters.podCode).toBe(catalogDestination);
    expect(body.filters.priority).toBe("BEST_BALANCE");
    await expect(page.getByRole("combobox", { name: "Cảng đến (POD)", exact: true })).toHaveValue(
      catalogDestination,
    );
    await expect(page.getByText("Không tìm thấy lịch trong điều kiện hiện tại", { exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await page.screenshot({ path: info.outputPath("rfq-to-planner-unverified.png"), fullPage: true });

    // Switching RFQ drops an uncommitted draft (same committed code in both RFQs),
    // and a suggestion is picked with the project's pointer type (tap on mobile).
    const requests: Array<{ id: string; status: string; extracted: { originLocode: string } }> =
      await (await page.request.get("/api/operations/requests")).json();
    const byOrigin = new Map<string, string[]>();
    for (const r of requests)
      if (r.extracted.originLocode && r.status !== "UNANALYZED")
        byOrigin.set(r.extracted.originLocode, [
          ...(byOrigin.get(r.extracted.originLocode) || []),
          r.id,
        ]);
    const [code, [first, second]] = [...byOrigin].find(([, ids]) => ids.length >= 2)!;
    await page.goto(`/#request=${first}`);
    await page.reload(); // fresh document on that RFQ (goto only changed the hash)
    const origin = page.locator("#rfq-originLocode");
    await expect(origin).toHaveValue(code);
    // Uncommitted draft (no Enter, no blur), then another RFQ with the same committed code.
    await origin.fill("SAJ");
    await page.evaluate((id) => (location.hash = `request=${id}`), second);
    await expect(page).toHaveURL(new RegExp(`#request=${second}`));
    await expect(origin).toHaveValue(code);
    await expect(origin).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByRole("alert").filter({ hasText: "SAJ" })).toHaveCount(0);

    // Select a suggestion with the pointer type of the project (tap on mobile).
    await dest.fill("jedd");
    const option = page.locator('#rfq-destinationLocode-listbox [data-port-option="SAJED"]');
    await expect(option).toBeVisible();
    if (info.project.use.hasTouch) await option.tap();
    else await option.click();
    await expect(dest).toHaveValue("SAJED");
    await expect(dest).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator("#rfq-destinationLocode-input-error")).toHaveCount(0);
    await expect(
      page.locator('#rfq-destinationLocode-status[data-port-status="KNOWN_DIRECTORY"]'),
    ).toContainText("Jeddah");
  });
}
