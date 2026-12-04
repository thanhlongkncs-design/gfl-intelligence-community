import { test, expect } from "@playwright/test";
import { mockCopilot, attachCurrentContext } from "./copilotMock";

test("persistent scoped conversations preserve Planner display history, drafts and pending replies across navigation and reload", async ({
  page,
}, info) => {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const mock = await mockCopilot(page, async (_r, i) => {
    if (i === 3) await held;
    return i === 1
      ? {
          replyText: "Sorted answer",
          uiActionType: "SORT_SCHEDULES",
          sortPriority: "LOWEST_PRICE",
        }
      : i === 2
        ? {
            replyText: "Budget answer",
            uiActionType: "FILTER_BUDGET",
            budgetLimitUsd: 1200,
          }
        : {
            replyText: "Late answer for A",
            uiActionType: "SORT_SCHEDULES",
            sortPriority: "BEST_BALANCE",
          };
  });
  await page.goto("/copilotReadOnly.html?planner=1");
  await attachCurrentContext(page);
  const panel = page.getByLabel("Trợ lý GFL", { exact: true }),
    input = panel.getByRole("textbox", { name: "Tin nhắn GFL AI" });
  const ask = async (text: string) => {
    await input.fill(text);
    await panel.getByRole("button", { name: "Gửi tin nhắn" }).click();
  };
  await panel.getByRole("button", { name: "Thêm ngữ cảnh" }).click();
  await panel
    .getByRole("textbox", { name: "Ngữ cảnh bổ sung" })
    .fill("PRIVATE_SEARCH_A");
  await ask("Sort schedules");
  await expect(panel.getByText("Sorted answer", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Planner display")).toHaveText(
    "SHORTEST_TRANSIT/",
  ); // text never executes actions
  await panel.getByRole("button", { name: "Áp dụng hiển thị Planner" }).click();
  await expect(page.getByLabel("Planner display")).toHaveText("LOWEST_PRICE/");
  await ask("Apply budget");
  await expect(panel.getByText("Budget answer", { exact: true })).toBeVisible();
  await panel
    .getByRole("button", { name: "Áp dụng hiển thị Planner" })
    .last()
    .click();
  await expect(page.getByLabel("Planner display")).toHaveText(
    "LOWEST_PRICE/1200",
  );
  expect(mock.requests[1].history).toEqual([
    { sender: "user", text: "Sort schedules" },
    { sender: "assistant", text: "Sorted answer" },
  ]);
  expect(mock.requests[1].customInput).toBe("PRIVATE_SEARCH_A");
  await ask("Slow question A");
  await expect.poll(() => mock.requests.length).toBe(3);
  await input.fill("Unsent draft A");
  const threadCount = mock.threads.size;
  await panel.getByRole('button', { name: 'Mở rộng GFL AI', exact: true }).click();
  await expect(panel).toHaveAttribute('aria-modal', 'true');
  await expect(input).toHaveValue('Unsent draft A');
  await page.screenshot({ path: info.outputPath('gfl-ai-focus-pending.png') });
  await panel.getByRole('button', { name: 'Thu gọn GFL AI', exact: true }).click();
  expect(mock.threads.size).toBe(threadCount);
  await page.getByRole("button", { name: "Change display" }).click();
  await expect(input).toHaveValue("Unsent draft A");
  await page.getByRole("button", { name: "Close chat" }).click();
  await page.getByRole("button", { name: "Switch record" }).click();
  await page.getByRole("button", { name: "Open chat" }).click();
  await expect(input).toHaveValue("Unsent draft A"); // navigation does not silently switch the thread
  await attachCurrentContext(page);
  await expect(input).toHaveValue("");
  await expect(panel).not.toContainText("PRIVATE_SEARCH_A");
  await expect(panel).not.toContainText("Slow question A");
  await panel.getByRole("button", { name: "Thêm ngữ cảnh" }).click();
  await expect(
    panel.getByRole("textbox", { name: "Ngữ cảnh bổ sung" }),
  ).toHaveCount(0); // toggle closed
  release();
  await expect
    .poll(() => mock.messages.values().next().value?.at(-1)?.status)
    .toBe("complete");
  await expect(panel).not.toContainText("Late answer for A");
  await expect(page.getByLabel("Planner display")).toHaveText(
    "EARLIEST_ETA/900",
  );
  await input.fill("Draft B stays separate");
  await expect
    .poll(() => [...mock.threads.values()][1].draft.text)
    .toBe("Draft B stays separate");
  await page.reload();
  await expect(input).toHaveValue("Draft B stays separate");
  await panel.getByRole("button", { name: "Lịch sử hội thoại" }).click();
  await panel
    .getByRole("button", { name: "Cuộc trò chuyện mới", exact: true })
    .first()
    .click();
  await expect(
    panel.getByText("Late answer for A", { exact: true }),
  ).toBeVisible();
  await expect(input).toHaveValue("Unsent draft A");
  await panel.getByRole("button", { name: "Thêm ngữ cảnh" }).click();
  await expect(
    panel.getByRole("textbox", { name: "Ngữ cảnh bổ sung" }),
  ).toHaveValue("PRIVATE_SEARCH_A");
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({ path: info.outputPath("persistent-chat.png") });
  await page.setViewportSize({
    width: info.project.name === "mobile" ? 390 : 1440,
    height: 600,
  });
  const transcript = panel.getByTestId("copilot-messages");
  await transcript.evaluate((el) => {
    el.scrollTop = 40;
  });
  await expect.poll(() => transcript.evaluate((el) => el.scrollTop)).toBe(40);
  await page.getByRole("button", { name: "Close chat" }).click();
  await page.getByRole("button", { name: "Open chat" }).click();
  await expect.poll(() => transcript.evaluate((el) => el.scrollTop)).toBe(40);
});

test("GFL AI preserves Markdown and email drafts, hides diagnostics, offers one honest fallback retry and scopes queued questions", async ({
  page,
}, info) => {
  const answer =
    "## Cập nhật lô hàng\n\n**Trạng thái:** đang vận chuyển.\n\n| Mốc | Trạng thái |\n| --- | --- |\n| Jeddah | Dự kiến |\n\n```text\nSubject: Shipment update\n\nDear Customer,\nThe arrival remains planned.\nGFL\n```\n\n![Logo](https://untrusted.invalid/pixel.png)\n\n[Link](javascript:alert(1))\n\n<script>window.__gflInjected=true</script>";
  let images = 0;
  await page.route("https://untrusted.invalid/**", (r) => {
    images++;
    return r.abort();
  });
  const mock = await mockCopilot(page, (_r, i) => ({
    replyText: answer,
    uiActionType: "NONE",
    actionBadge: "Gemini · internal-model",
    grounding: {
      replyOrigin: i === 2 ? "records" : "model",
      provider: "gemini",
      model: "internal-model",
      rawModelReply: "RAW_EVIDENCE",
      uncertainty: ["TECHNICAL_WARNING"],
      navigation: [
        { label: 'Xem báo giá nguồn', href: '#quote=00000000-0ce0-4000-8000-000000000001&revision=00000000-0ce0-4000-8000-000000000002' },
        { label: 'Unsafe navigation', href: 'https://untrusted.invalid/' },
        null,
      ],
    },
  }));
  await page.goto("/copilotReadOnly.html");
  await attachCurrentContext(page);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const panel = page.getByLabel("Trợ lý GFL", { exact: true }),
    input = panel.getByRole("textbox", { name: "Tin nhắn GFL AI" });
  await panel.getByRole("button", { name: "Cài đặt GFL AI", exact: true }).click();
  await expect(
    panel.getByRole("combobox", { name: "Chế độ suy luận" }),
  ).toHaveValue("medium");
  await panel.getByRole("combobox").selectOption("high");
  await panel.getByRole("button", { name: "Cài đặt GFL AI", exact: true }).click();
  await input.fill("Soạn email");
  await panel.getByRole("button", { name: "Gửi tin nhắn" }).click();
  await expect(
    panel.getByRole("heading", { name: "Cập nhật lô hàng" }),
  ).toBeVisible();
  expect(mock.requests[0].effort).toBe("high");
  expect(mock.requests[0].history).toEqual([]);
  expect(mock.requests[0].provider).toBeUndefined();
  await expect(panel).not.toContainText(
    /Gemini|internal-model|RAW_EVIDENCE|TECHNICAL_WARNING/,
  );
  await expect(panel.getByRole("table")).toContainText("Jeddah");
  await panel.getByText('Tham chiếu hồ sơ', { exact: true }).click();
  await expect(panel.getByRole('link', { name: 'Xem báo giá nguồn', exact: true })).toHaveAttribute('href', '#quote=00000000-0ce0-4000-8000-000000000001&revision=00000000-0ce0-4000-8000-000000000002');
  await expect(panel.getByRole('link', { name: 'Unsafe navigation', exact: true })).toHaveCount(0);
  await expect(panel.getByRole("link", { name: "Link" })).not.toHaveAttribute(
    "href",
    /javascript:/,
  );
  expect(
    await page.evaluate(() => (window as any).__gflInjected),
  ).toBeUndefined();
  expect(images).toBe(0);
  await panel
    .getByRole("button", { name: "Sao chép đoạn", exact: true })
    .click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(
    "Dear Customer,\nThe arrival remains planned.",
  );
  await panel.getByRole("button", { name: "Đã sao chép", exact: true }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    answer,
  );
  await input.fill("Thử khi dịch vụ lỗi");
  await panel.getByRole("button", { name: "Gửi tin nhắn" }).click();
  await expect(
    panel.getByText("GFL AI chưa khả dụng. Đây là thông tin từ hồ sơ đã lưu."),
  ).toBeVisible();
  await panel.getByRole("button", { name: "Thử lại GFL AI" }).click();
  await expect(
    panel.getByRole("button", { name: "Thử lại GFL AI" }),
  ).toHaveCount(0);
  await expect.poll(() => mock.requests.length).toBe(3);
  expect(mock.requests[2].retry).toBe(true);
  await page.getByRole("button", { name: "Close chat" }).click();
  await page.getByRole("button", { name: "Queue question" }).click();
  await page.getByRole("button", { name: "Switch record" }).click();
  await page.getByRole("button", { name: "Open chat" }).click();
  await expect(page.getByLabel("Queued question")).toHaveText("none");
  expect(mock.requests).toHaveLength(3);
  await page.screenshot({ path: info.outputPath("gfl-ai-markdown.png") });
});

test("a late transport failure restores the origin draft without switching away from another conversation", async ({
  page,
}) => {
  const mock = await mockCopilot(page, () => ({
    replyText: "Saved",
    uiActionType: "NONE",
  }));
  await page.goto("/copilotReadOnly.html");
  await attachCurrentContext(page);
  const panel = page.getByLabel("Trợ lý GFL", { exact: true }),
    input = panel.getByRole("textbox", { name: "Tin nhắn GFL AI" });
  await panel.getByRole("button", { name: "Ngữ cảnh hội thoại", exact: true }).click();
  await panel.getByRole("button", { name: "Đổi tên", exact: true }).click();
  await panel.getByRole("textbox", { name: "Tên hội thoại" }).fill("Origin A");
  await panel.getByRole("button", { name: "Lưu tên", exact: true }).click();
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let sent = false;
  await page.route(
    "**/api/copilot/threads/*/messages",
    async (route) => {
      sent = true;
      await held;
      await route.fulfill({
        status: 503,
        json: { error: "synthetic transport failure" },
      });
    },
    { times: 1 },
  );
  await input.fill("ORIGIN_A_UNSENT_AFTER_FAILURE");
  await panel.getByRole("button", { name: "Gửi tin nhắn" }).click();
  await expect.poll(() => sent).toBe(true);
  await input.fill("NEXT_DRAFT_A");
  await panel.getByRole("button", { name: "Thêm ngữ cảnh" }).click();
  await panel
    .getByRole("textbox", { name: "Ngữ cảnh bổ sung" })
    .fill("NEXT_SOURCE_A");
  await page.getByRole("button", { name: "Switch record" }).click();
  await attachCurrentContext(page);
  await input.fill("DRAFT_B");
  release();
  await expect
    .poll(async () =>
      page.evaluate(() =>
        Object.keys(sessionStorage).some((k) => k.includes(":sending:")),
      ),
    )
    .toBe(false);
  await expect(input).toHaveValue("DRAFT_B");
  await expect(panel).not.toContainText("ORIGIN_A_UNSENT_AFTER_FAILURE");
  await panel.getByRole("button", { name: "Lịch sử hội thoại" }).click();
  await panel.getByRole("button", { name: "Origin A", exact: true }).click();
  await expect(input).toHaveValue("NEXT_DRAFT_A");
  await expect(
    panel.getByText("ORIGIN_A_UNSENT_AFTER_FAILURE", { exact: true }),
  ).toBeVisible();
  await expect(
    panel.getByRole("button", { name: "Gửi tin nhắn" }),
  ).toBeEnabled();
  await panel.getByRole("button", { name: "Khôi phục tin trước" }).click();
  await expect(input).toHaveValue("ORIGIN_A_UNSENT_AFTER_FAILURE");
  await expect(panel.getByText("NEXT_DRAFT_A", { exact: true })).toBeVisible();
  await expect
    .poll(
      async () =>
        [...mock.threads.values()].find((t) => t.title === "Origin A")?.draft
          .recovery?.text,
    )
    .toBe("NEXT_DRAFT_A");
  await page.reload();
  await expect(input).toHaveValue("ORIGIN_A_UNSENT_AFTER_FAILURE");
  await expect(panel.getByText("NEXT_DRAFT_A", { exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "Gửi tin nhắn" }).click();
  await expect(panel.getByText("Saved", { exact: true })).toHaveCount(1);
  await expect(input).toHaveValue("");
  await expect(panel.getByText("NEXT_DRAFT_A", { exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "Khôi phục tin trước" }).click();
  await expect(input).toHaveValue("NEXT_DRAFT_A");
  await panel.getByRole("button", { name: "Gửi tin nhắn" }).click();
  await expect(panel.getByText("Saved", { exact: true })).toHaveCount(2);
  expect(mock.requests.map((r) => r.text)).toEqual([
    "ORIGIN_A_UNSENT_AFTER_FAILURE",
    "NEXT_DRAFT_A",
  ]);
  expect(mock.requests[1].customInput).toBe("NEXT_SOURCE_A");
});

test("two tabs keep scroll local while draft CAS and reload recovery remain strict", async ({
  page,
}, info) => {
  const mock = await mockCopilot(page, () => ({
    replyText: "Line\n\n".repeat(70),
    uiActionType: "NONE",
  }));
  await page.goto("/copilotReadOnly.html");
  await attachCurrentContext(page);
  const panel = page.getByLabel("Trợ lý GFL", { exact: true }),
    input = panel.getByRole("textbox", { name: "Tin nhắn GFL AI" });
  await input.fill("Build visible history");
  await panel.getByRole("button", { name: "Gửi tin nhắn" }).click();
  await expect(
    panel.getByRole("button", { name: "Sao chép", exact: true }),
  ).toBeVisible();
  await expect.poll(() => [...mock.threads.values()][0].draft.text).toBe("");
  const thread = [...mock.threads.values()][0],
    other = await page.context().newPage();
  await other.goto("/copilotReadOnly.html");
  const otherPanel = other.getByLabel("Trợ lý GFL", { exact: true }),
    otherInput = otherPanel.getByRole("textbox", { name: "Tin nhắn GFL AI" });
  await expect(otherInput).toBeEnabled();
  const version = thread.draftVersion;
  let patches = 0;
  page.context().on("request", (request) => {
    if (
      request.method() === "PATCH" &&
      request.url().includes("/api/copilot/threads/")
    )
      patches++;
  });
  await panel.getByTestId("copilot-messages").evaluate((el) => {
    el.scrollTop = 90;
  });
  // Observe beyond autosave debounce: scrolling must produce no draft request/version bump.
  await page.waitForTimeout(650);
  expect(patches).toBe(0);
  expect(thread.draftVersion).toBe(version);
  await otherInput.fill("DRAFT_B_SAVED");
  await expect.poll(() => thread.draft.text).toBe("DRAFT_B_SAVED");
  await expect(otherPanel.getByRole("alert")).toHaveCount(0);
  await input.fill("DRAFT_A_LOCAL");
  await expect(panel.getByRole("alert")).toContainText("Bản nháp");
  expect(thread.draft.text).toBe("DRAFT_B_SAVED");
  await expect(input).toHaveValue("DRAFT_A_LOCAL");
  await page.reload();
  await expect(input).toHaveValue("DRAFT_A_LOCAL");
  await expect(panel.getByRole("alert")).toContainText("cửa sổ khác");
  await expect
    .poll(() =>
      panel.getByTestId("copilot-messages").evaluate((el) => el.scrollTop),
    )
    .toBe(90);
  await expect
    .poll(() =>
      otherPanel.getByTestId("copilot-messages").evaluate((el) => el.scrollTop),
    )
    .not.toBe(90);
  await page.screenshot({
    path: info.outputPath("tab-local-scroll-draft-conflict.png"),
  });
  await other.close();
});

test("previous sources are reused explicitly without replacing the current draft or crossing threads", async ({
  page,
}) => {
  const source = "10000000-0000-4000-8000-000000000001";
  const mock = await mockCopilot(page, () => ({
    replyText: "The document states POL VNHPH; unconfirmed.",
    uiActionType: "NONE",
  }));
  await page.route("**/api/ai/attachments/*", (route) =>
    route.fulfill({
      json: {
        id: source,
        name: "freight.pdf",
        mime: "application/pdf",
        sha256: "a".repeat(64),
        size: 100,
        pages: 1,
        createdAt: new Date().toISOString(),
        expiresAt: null,
      },
    }),
  );
  await page.goto("/copilotReadOnly.html");
  await attachCurrentContext(page);
  const thread = [...mock.threads.values()][0];
  mock.messages.set(thread.id, [
    {
      id: crypto.randomUUID(),
      sequence: 1,
      turnId: crypto.randomUUID(),
      sender: "user",
      text: "Read the freight document",
      attachmentIds: [source],
      status: "complete",
      attempt: 1,
      createdAt: new Date().toISOString(),
      response: { sources: [{ id: source, name: "freight.pdf" }] },
    },
  ]);
  await page.reload();
  const panel = page.getByLabel("Trợ lý GFL", { exact: true }),
    input = panel.getByRole("textbox", { name: "Tin nhắn GFL AI" });
  await expect(
    panel.getByRole("link", { name: "freight.pdf", exact: true }),
  ).toBeVisible();
  await input.fill("Keep this follow-up");
  await panel.getByRole("button", { name: "Dùng lại tệp freight.pdf" }).click();
  await expect(input).toHaveValue("Keep this follow-up");
  await expect(
    panel.getByRole("link", { name: "freight.pdf · 1 trang" }),
  ).toBeVisible();
  await panel.getByRole('button', { name: 'Mở rộng GFL AI', exact: true }).click();
  await expect(input).toHaveValue('Keep this follow-up');
  await expect(panel.getByRole('link', { name: 'freight.pdf · 1 trang' })).toBeVisible();
  await panel.getByRole('button', { name: 'Thu gọn GFL AI', exact: true }).click();
  await panel.getByRole("button", { name: "Gửi tin nhắn" }).click();
  await expect.poll(() => mock.requests.length).toBe(1);
  expect(mock.requests[0].attachmentIds).toEqual([source]);
  await expect(
    panel.getByText("The document states POL VNHPH; unconfirmed.", {
      exact: true,
    }),
  ).toBeVisible();
  await input.fill("And the route?");
  await panel.getByRole("button", { name: "Gửi tin nhắn" }).click();
  await expect.poll(() => mock.requests.length).toBe(2);
  expect(mock.requests[1].attachmentIds).toEqual([]);
  await panel
    .getByRole("button", { name: "Hội thoại mới", exact: true })
    .click();
  await expect(panel).toHaveAttribute("aria-busy", "false");
  await expect(
    panel.getByRole("button", { name: "Dùng lại tệp freight.pdf" }),
  ).toHaveCount(0);
  await expect(input).toHaveValue("");
});


test('history overlays close accessibly, confirms deletion and avoids empty-thread duplication or surprise context switches', async ({ page }, info) => {
  const mock = await mockCopilot(page, () => ({ replyText: 'Saved', uiActionType: 'NONE' }));
  await page.goto('/copilotReadOnly.html');
  await attachCurrentContext(page);
  const panel = page.getByLabel('Trợ lý GFL', { exact: true });
  const input = panel.getByRole('textbox', { name: 'Tin nhắn GFL AI' });
  await input.fill('Keep record draft');
  await panel.getByRole('button', { name: 'Hội thoại mới', exact: true }).click();
  await expect(input).toHaveValue('');
  await expect.poll(() => mock.threads.size).toBe(2);
  const blank = [...mock.threads.values()].find(t => !Object.keys(t.context).length)!;
  await panel.getByRole('button', { name: 'Hội thoại mới', exact: true }).click();
  expect(mock.threads.size).toBe(2);
  await panel.getByRole('button', { name: 'Cài đặt GFL AI', exact: true }).click();
  await panel.getByRole('button', { name: 'Đóng cài đặt GFL AI', exact: true }).click();
  await expect(panel.getByRole('combobox', { name: 'Chế độ suy luận' })).toHaveCount(0);
  await panel.getByRole('button', { name: 'Lịch sử hội thoại', exact: true }).click();
  const history = panel.getByRole('dialog', { name: 'Lịch sử hội thoại GFL AI', exact: true });
  await expect(history).toBeVisible();
  await page.screenshot({ path: info.outputPath('gfl-ai-history.png') });
  await panel.getByRole('button', { name: 'Đóng Trợ lý GFL', exact: true }).click();
  await page.getByRole('button', { name: 'Switch record', exact: true }).focus();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Return and ask', exact: true })).toBeFocused();
  await page.getByRole('button', { name: 'Open chat', exact: true }).click();
  await expect(history).toBeVisible();
  page.once('dialog', dialog => dialog.dismiss());
  await history.getByRole('button', { name: `Xóa hội thoại ${blank.title}`, exact: true }).last().click();
  expect(mock.threads.has(blank.id)).toBe(true);
  page.once('dialog', dialog => dialog.accept());
  // Both threads may share a title; identify the blank row by its context caption.
  const blankRow = history.locator('[data-thread-id="' + blank.id + '"]');
  await blankRow.getByRole('button', { name: `Xóa hội thoại ${blank.title}`, exact: true }).click();
  await expect.poll(() => mock.threads.size).toBe(1);
  await history.getByRole('button', { name: 'Đóng lịch sử hội thoại', exact: true }).click();
  await expect(input).toHaveCount(0); // deletion does not silently open another record
  await attachCurrentContext(page);
  await expect(input).toHaveValue('Keep record draft');
  expect(mock.threads.size).toBe(1);
});
