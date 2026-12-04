import { expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { emptyChatDraft } from "../shared/conversations";

/** Browser protocol fixture; auth, retrieval and persistence use real PostgreSQL HTTP tests. */
export async function mockCopilot(
  page: Page,
  reply: (request: any, index: number) => Promise<any> | any,
) {
  const threads = new Map<string, any>(),
    messages = new Map<string, any[]>(),
    requests: any[] = [];
  let seq = 0;
  await page.context().route("**/api/copilot/threads**", async (route) => {
    const url = new URL(route.request().url()),
      parts = url.pathname.split("/").slice(4),
      id = parts[0],
      method = route.request().method(),
      body =
        method === "GET" || method === "DELETE"
          ? null
          : route.request().postDataJSON();
    const json = (data: any, status = 200) =>
      route.fulfill({ status, json: JSON.parse(JSON.stringify(data)) });
    if (!id) {
      if (method === "GET")
        return json({
          ownerId: "fixture-owner",
          dataKind: "TEST",
          items: [...threads.values()].filter(
            (t) => t.archived === (url.searchParams.get("archived") === "1"),
          ),
          next: null,
        });
      const thread = {
        id: body.id,
        title: body.title || "Cuộc trò chuyện mới",
        context: body.context || {},
        archived: false,
        draft: emptyChatDraft(),
        draftVersion: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      threads.set(thread.id, thread);
      messages.set(thread.id, []);
      return json(thread, 201);
    }
    const thread = threads.get(id);
    if (!thread) return json({ error: "Không tìm thấy cuộc trò chuyện." }, 404);
    const turns = messages.get(id)!;
    if (parts[1] === "messages") {
      const prior = turns.find(
        (m) => m.turnId === body.id && m.sender === "assistant",
      );
      if (prior && !body.retry)
        return json(prior, prior.status === "pending" ? 202 : 200);
      const history = turns
        .filter((m) => m.status === "complete")
        .map(({ sender, text }) => ({ sender, text }));
      const request = { ...body, context: thread.context, history };
      requests.push(request);
      if (!prior)
        turns.push({
          id: body.id,
          sequence: ++seq,
          turnId: body.id,
          sender: "user",
          text: body.text,
          attachmentIds: body.attachmentIds || [],
          status: "complete",
          attempt: 1,
          createdAt: new Date().toISOString(),
          response: {
            request: {
              customInput: body.customInput || "",
              effort: body.effort || "medium",
              plannerPriority: body.plannerPriority,
              plannerSelection: body.plannerSelection,
            },
          },
        });
      const answer = prior || {
        id: randomUUID(),
        sequence: ++seq,
        turnId: body.id,
        sender: "assistant",
        text: "",
        attachmentIds: [],
        attempt: 0,
        createdAt: new Date().toISOString(),
      };
      answer.status = "pending";
      answer.attempt++;
      if (!prior) turns.push(answer);
      const result = await reply(request, requests.length);
      if (!threads.has(id)) return json({ status: "discarded" });
      answer.text = result.replyText;
      // A stored proposal card travels beside the reply, as the server attaches it.
      const { proposal, ...response } = result;
      if (proposal) answer.proposal = proposal;
      answer.response = response;
      answer.status = "complete";
      return json(answer);
    }
    if (method === "GET") return json({ thread, messages: turns, next: null });
    if (method === "DELETE") {
      threads.delete(id);
      messages.delete(id);
      return route.fulfill({ status: 204 });
    }
    if (body.draft && body.draftVersion !== thread.draftVersion)
      return json({ error: "Bản nháp đã thay đổi." }, 409);
    Object.assign(thread, body);
    if (body.draft) thread.draftVersion++;
    return json(thread);
  });
  return { requests, threads, messages };
}
export async function attachCurrentContext(page: Page) {
  const panel = page.getByLabel("Trợ lý GFL", { exact: true }),
    button = panel.getByRole("button", { name: /^Trao đổi hồ sơ này/ });
  await expect(panel).toHaveAttribute("aria-busy", "false");
  if (await button.isVisible()) {
    await button.click();
    await expect(button).toHaveCount(0);
  }
  await expect(
    panel.getByRole("textbox", { name: "Tin nhắn GFL AI" }),
  ).toBeEnabled();
}
