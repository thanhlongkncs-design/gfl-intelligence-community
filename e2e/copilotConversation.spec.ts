import { test, expect, type Page } from "@playwright/test";
import sharp from "sharp";
import { PDFDocument } from "pdf-lib";
import { emptyEmailFields } from "../shared/intelligence";
import { attachCurrentContext } from "./copilotMock";
const login = async (page: Page) => {
  await page.goto("/");
  await page.getByLabel("Email", { exact: true }).fill("browser@gfl.test");
  await page.getByLabel("Mật khẩu").fill("B1-browser-test-password");
  await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
  await expect(page.getByRole("banner")).toBeVisible();
};

async function openConversationContext(panel: ReturnType<Page["locator"]>) {
  const context = panel.getByRole("button", { name: "Ngữ cảnh hội thoại", exact: true });
  if ((await context.getAttribute("aria-expanded")) === "false") await context.click();
}

test("PostgreSQL chat survives sidebar, navigation, reload and session recovery with private drafts and explicit context", async ({
  page,
}, info) => {
  await login(page);
  await page
    .getByRole("button", { name: "Hỏi GFL AI về yêu cầu", exact: true })
    .click();
  await attachCurrentContext(page);
  const panel = page.getByLabel("Trợ lý GFL", { exact: true }),
    input = panel.getByRole("textbox", { name: "Tin nhắn GFL AI" });
  await input.fill("Tóm tắt hồ sơ đã chọn");
  const sent = page.waitForResponse(
    (r) =>
      r.url().includes("/api/copilot/threads/") &&
      r.url().endsWith("/messages") &&
      r.request().method() === "POST",
  );
  await panel.getByRole("button", { name: "Gửi tin nhắn" }).click();
  const result = (await (await sent).json()).response;
  expect(result.grounding.replyOrigin).toBe("records");
  await expect(
    panel
      .getByText("GFL AI chưa khả dụng. Đây là thông tin từ hồ sơ đã lưu.")
      .last(),
  ).toBeVisible();
  await input.fill("DRAFT_PERSISTENCE_PRIVATE");
  await panel.getByRole("button", { name: "Thêm ngữ cảnh" }).click();
  await panel
    .getByRole("textbox", { name: "Ngữ cảnh bổ sung" })
    .fill("Source for this RFQ only");
  await expect
    .poll(async () => {
      const list = await page.request
        .get("/api/copilot/threads")
        .then((r) => r.json());
      const loaded = await page.request
        .get("/api/copilot/threads/" + list.items[0].id)
        .then((r) => r.json());
      return loaded.thread.draft.customInput;
    })
    .toBe("Source for this RFQ only");
  await panel.getByRole("button", { name: "Đóng Trợ lý GFL" }).click();
  await page.getByRole("button", { name: "Hỏi GFL AI về yêu cầu", exact: true }).click();
  await expect(panel).toHaveAttribute("aria-busy", "false");
  await expect(input).toHaveValue("DRAFT_PERSISTENCE_PRIVATE");
  await expect(panel.getByRole("button", { name: /^Trao đổi hồ sơ này/ })).toHaveCount(0);
  await panel.getByRole("button", { name: "Đóng Trợ lý GFL" }).click();
  const menu = page.getByRole("button", { name: "Mở menu", exact: true });
  if (await menu.isVisible()) await menu.click();
  await page
    .getByRole("navigation", { name: "Điều hướng chính" })
    .getByRole("button", { name: /^Tìm phương án/ })
    .click();
  await page
    .getByRole("button", { name: "Mở Trợ lý GFL", exact: true })
    .click();
  await expect(input).toHaveValue("DRAFT_PERSISTENCE_PRIVATE");
  await expect(
    panel.getByText("Tóm tắt hồ sơ đã chọn", { exact: true }).last(),
  ).toBeVisible();
  await page.reload();
  await page
    .getByRole("button", { name: "Mở Trợ lý GFL", exact: true })
    .click();
  await expect(input).toHaveValue("DRAFT_PERSISTENCE_PRIVATE");
  await expect(
    panel.getByText("Tóm tắt hồ sơ đã chọn", { exact: true }).last(),
  ).toBeVisible();
  await openConversationContext(panel);
  await panel.getByRole("button", { name: "Đổi tên", exact: true }).click();
  await panel
    .getByRole("textbox", { name: "Tên hội thoại" })
    .fill("RFQ preserved conversation");
  await panel.getByRole("button", { name: "Lưu tên", exact: true }).click();
  // The header no longer repeats the title; the renamed conversation is listed in the history.
  await panel.getByRole("button", { name: "Lịch sử hội thoại", exact: true }).click();
  await expect(panel.getByText("RFQ preserved conversation").first()).toBeVisible();
  await panel.getByRole("button", { name: "Lịch sử hội thoại", exact: true }).click();
  await expect(panel).not.toContainText(/Gemini|models\/|RAW_FIXTURE/);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({ path: info.outputPath("durable-gfl-ai.png") });
  await panel.getByRole("button", { name: "Lưu trữ", exact: true }).click();
  await expect(
    panel.getByText("Hội thoại đã lưu trữ. Mở lại để tiếp tục."),
  ).toBeVisible();
  await panel.getByRole("button", { name: "Mở lại", exact: true }).click();
  await expect(input).toHaveValue("DRAFT_PERSISTENCE_PRIVATE");
  await panel.getByRole("button", { name: "Đóng Trợ lý GFL" }).click();
  await page
    .getByRole("button", { name: "Tài khoản: browser@gfl.test", exact: true })
    .click();
  await page.getByRole("button", { name: "Đăng xuất", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Đăng nhập", exact: true }),
  ).toBeVisible();
  await login(page);
  await page
    .getByRole("button", { name: "Mở Trợ lý GFL", exact: true })
    .click();
  await expect(input).toHaveValue("DRAFT_PERSISTENCE_PRIVATE");
  await panel.getByRole("button", { name: "Lịch sử hội thoại", exact: true }).click();
  await expect(panel.getByText("RFQ preserved conversation").first()).toBeVisible();
  await panel.getByRole("button", { name: "Lịch sử hội thoại", exact: true }).click();
  await openConversationContext(panel);
  page.once("dialog", (dialog) => dialog.accept());
  await panel.getByRole("button", { name: "Xóa", exact: true }).click();
  await expect
    .poll(async () => {
      const list = await page.request
        .get("/api/copilot/threads")
        .then((r) => r.json());
      return list.items.some(
        (t: any) => t.title === "RFQ preserved conversation",
      );
    })
    .toBe(false);
});

test("shared inline composer supports screenshot paste, PDF, rejection/removal and unconfirmed RFQ extraction", async ({
  page,
}, info) => {
  await login(page);
  await page
    .getByRole("button", { name: "Hỏi GFL AI về yêu cầu", exact: true })
    .click();
  await attachCurrentContext(page);
  const panel = page.getByLabel("Trợ lý GFL", { exact: true }),
    input = panel.getByRole("textbox", { name: "Tin nhắn GFL AI" });
  // Persistence is intentional: this upload journey explicitly starts its own clean draft.
  await panel
    .getByRole("button", { name: "Hội thoại mới", exact: true })
    .click();
  await expect(panel).toHaveAttribute("aria-busy", "false");
  await expect(panel.getByRole("list", { name: "Tệp đính kèm" })).toHaveCount(
    0,
  );
  const png = await sharp({
    create: { width: 2, height: 2, channels: 3, background: "#bada55" },
  })
    .png()
    .toBuffer();
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const pdfBytes = Buffer.from(await pdf.save());
  const paste = async (target: ReturnType<Page["locator"]>) =>
    target.evaluate((el, base64) => {
      const transfer = new DataTransfer();
      transfer.items.add(
        new File(
          [Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))],
          "pasted.png",
          { type: "image/png" },
        ),
      );
      el.dispatchEvent(
        new ClipboardEvent("paste", {
          clipboardData: transfer,
          bubbles: true,
          cancelable: true,
        }),
      );
    }, png.toString("base64"));
  await paste(input);
  await expect(
    panel.getByRole("link", { name: "Xem pasted.png" }),
  ).toBeVisible();
  await expect(
    panel.getByRole("button", { name: "Đính kèm tệp" }),
  ).toBeEnabled();
  await panel.getByLabel("Chọn tệp cho GFL AI").setInputFiles({
    name: "freight.pdf",
    mimeType: "application/pdf",
    buffer: pdfBytes,
  });
  await expect(
    panel.getByRole("link", { name: "freight.pdf · 1 trang" }),
  ).toBeVisible();
  await expect(
    panel.getByRole("button", { name: "Đính kèm tệp" }),
  ).toBeEnabled();
  await panel.getByLabel("Chọn tệp cho GFL AI").setInputFiles({
    name: "script.svg",
    mimeType: "image/svg+xml",
    buffer: Buffer.from("<svg/>"),
  });
  await expect(panel.getByRole("alert")).toContainText("Chỉ nhận PNG");
  await panel.getByRole("button", { name: "Xóa tệp pasted.png" }).click();
  await expect(panel.getByRole("link", { name: "Xem pasted.png" })).toHaveCount(
    0,
  );
  await panel.getByRole("button", { name: "Đóng Trợ lý GFL" }).click();
  await page.getByRole("button", { name: "Thêm yêu cầu", exact: true }).click();
  const email = page.getByRole("textbox", {
    name: "Nội dung email",
    exact: true,
  });
  await expect(email).toBeFocused();
  await page
    .getByRole("combobox", { name: "Khách hàng cho yêu cầu mới", exact: true })
    .selectOption({ index: 1 });
  await paste(email);
  await expect(
    page.locator("main").getByRole("link", { name: "Xem pasted.png" }),
  ).toBeVisible();
  await expect(
    page.locator("main").getByRole("button", { name: "Đính kèm tệp" }),
  ).toBeEnabled();
  await page.locator("main").getByLabel("Chọn tệp cho GFL AI").setInputFiles({
    name: "freight.pdf",
    mimeType: "application/pdf",
    buffer: pdfBytes,
  });
  await expect(
    page.locator("main").getByRole("link", { name: "freight.pdf · 1 trang" }),
  ).toBeVisible();
  await page
    .locator("main")
    .getByRole("link", { name: "freight.pdf · 1 trang" })
    .scrollIntoViewIfNeeded();
  await page.screenshot({
    path: info.outputPath("multimodal-rfq-composer.png"),
  });
  await page.route("**/api/operations/email/analyze", async (route) => {
    const body = route.request().postDataJSON();
    expect(body.attachmentIds).toHaveLength(2);
    expect(body.emailBody).toBe("");
    const sources = await Promise.all(
      body.attachmentIds.map(async (id: string) => {
        const file = await page.request
          .get("/api/ai/attachments/" + id + "?metadata=1")
          .then((r) => r.json());
        return {
          id,
          name: file.name,
          sha256: file.sha256,
          mime: file.mime,
          pages: file.pages,
          text: "POL: VNHPH\n1x40HC",
        };
      }),
    );
    await route.fulfill({
      json: {
        extracted: {
          ...emptyEmailFields(),
          originLocode: "VNHPH",
          equipment: "40HC",
          analysis: {
            version: 1,
            provider: "gemini",
            model: "internal-stub",
            sourceHash:
              "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            analyzedAt: new Date().toISOString(),
            sources,
            evidence: [
              {
                field: "originLocode",
                value: "VNHPH",
                quote: "POL: VNHPH",
                certainty: "EXPLICIT",
              },
            ],
            warnings: ["Đối chiếu tệp gốc trước khi xác nhận."],
          },
        },
        highlights: [],
      },
    });
  });
  await page
    .getByRole("button", { name: "Phân tích yêu cầu", exact: true })
    .click();
  await expect(
    page.getByText("Đã phân tích bằng GFL AI", { exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel("Cảng đi (POL)", { exact: true })).toHaveValue(
    "VNHPH",
  );
  await expect(
    page.getByText(
      "Thông tin chưa rõ giữ trống; phân tích chưa phải xác nhận của nhân viên.",
      { exact: false },
    ),
  ).toBeVisible();
  await expect(page.locator("main")).not.toContainText(/Gemini|internal-stub/);
  await page
    .getByRole("button", { name: "Xác nhận & mở Planner", exact: true })
    .click();
  await expect(
    page.getByText("Bổ sung thông tin trước khi mở Planner:", { exact: false }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({ path: info.outputPath("multimodal-rfq-review.png") });
});
