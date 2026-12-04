import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { PDFDocument } from "pdf-lib";
import { inspectAiFile } from "../backend/aiAttachments.ts";
import {
  budgetConversation,
  type ChatMessage,
} from "../shared/conversations.ts";

test("attachment boundary decodes allowed images and bounded PDFs, rejects disguised, malformed and oversized sources", async () => {
  for (const [format, mime] of [
    ["png", "image/png"],
    ["jpeg", "image/jpeg"],
    ["webp", "image/webp"],
  ] as const) {
    const image = await sharp({
      create: { width: 2, height: 2, channels: 3, background: "#aaccee" },
    })
      [format]()
      .toBuffer();
    assert.equal((await inspectAiFile(image, mime)).mime, mime);
    await assert.rejects(inspectAiFile(image, "application/pdf"));
  }
  const pdf = await PDFDocument.create();
  pdf.addPage();
  assert.equal(
    (await inspectAiFile(Buffer.from(await pdf.save()), "application/pdf"))
      .pages,
    1,
  );
  for (let i = 0; i < 12; i++) pdf.addPage();
  await assert.rejects(
    inspectAiFile(Buffer.from(await pdf.save()), "application/pdf"),
    /12 trang/,
  );
  for (const [data, type] of [
    [Buffer.from('<svg onload="x"/>'), "image/png"],
    [Buffer.from("%PDF-1.4 broken"), "application/pdf"],
    [Buffer.from("x"), "text/plain"],
    [Buffer.alloc(5 * 1024 * 1024 + 1), "image/png"],
  ] as const)
    await assert.rejects(inspectAiFile(data, type));
});
test("history combines source-attributed anchors and older retrieval with recent turns under a fixed budget", () => {
  const msg = (i: number, text: string): ChatMessage => ({
    id: String(i),
    sequence: i,
    turnId: String(i),
    sender: i % 2 ? "user" : "assistant",
    text,
    attachmentIds: i === 1 ? ["source-id"] : [],
    createdAt: "2026-11-17T00:00:00Z",
    status: "complete",
    attempt: 1,
  });
  const result = budgetConversation(
    Array.from({ length: 30 }, (_, i) =>
      msg(i + 20, `turn${i} ` + "x".repeat(2000)),
    ),
    [msg(1, "customer anchor")],
    [msg(2, "retrieved older constraint")],
  );
  assert.ok(
    result.some(
      (m) => m.text.includes("customer anchor") && m.text.includes("source-id"),
    ),
  );
  assert.ok(result.some((m) => m.text.includes("retrieved older constraint")));
  assert.ok(result.at(-1)!.text.includes("turn29"));
  assert.ok(result.reduce((n, m) => n + m.text.length, 0) < 18000);
});
