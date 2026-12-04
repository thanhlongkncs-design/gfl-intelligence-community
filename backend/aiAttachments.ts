import express from "express";
import type { Pool, PoolClient } from "pg";
import { createHash, randomUUID } from "node:crypto";
import sharp from "sharp";
import { PDFDocument } from "pdf-lib";
import { z } from "zod";
import { transaction } from "./db.ts";
import { ApiError, dataKind } from "./operations.ts";
import {
  FILE_LIMITS,
  FILE_TYPES,
  type AiAttachment,
  type InlineAiFile,
} from "../shared/conversations.ts";

export type AttachmentActor = { id: string; kind: string };
const idsSchema = z
  .array(z.uuid())
  .max(FILE_LIMITS.count)
  .refine((ids) => new Set(ids).size === ids.length);
export const attachmentIds = (raw: unknown) => idsSchema.parse(raw ?? []);
const dto = (r: any): AiAttachment => ({
  id: r.id,
  name: r.name,
  mime: r.mime,
  sha256: r.sha256,
  size: Number(r.size),
  pages: r.pages || undefined,
  createdAt: r.created_at.toISOString(),
  expiresAt: r.expires_at?.toISOString() || null,
});

export async function lockAiFiles(db: PoolClient, ids: string[]) {
  for (const id of [...new Set(ids)].sort())
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `ai-file:${id}`,
    ]);
}

/** Only the uploader, or an explicitly selected shared RFQ source, grants read access. */
export async function loadAiFileSources(
  db: Pool | PoolClient,
  raw: unknown,
  actor: AttachmentActor,
  rfqId?: string,
): Promise<Omit<InlineAiFile, "data">[]> {
  const ids = attachmentIds(raw);
  if (!ids.length) return [];
  if (typeof (db as PoolClient).release === "function")
    await lockAiFiles(db as PoolClient, ids);
  const rows = (
    await db.query(
      `SELECT a.id,a.name,a.mime,a.sha256,a.pages,a.created_at,a.expires_at,a.extracted_text,a.extracted_at,octet_length(a.bytes) size FROM gfl_ai_attachments a
    WHERE a.id=ANY($1::uuid[]) AND a.data_kind=$3 AND (a.expires_at IS NULL OR a.expires_at>now())
    AND (a.user_id=$2
      OR EXISTS(SELECT 1 FROM gfl_chat_messages m JOIN gfl_chat_threads t ON t.id=m.thread_id
        WHERE t.user_id=$2 AND t.data_kind=$3 AND a.id=ANY(m.attachment_ids))
      OR EXISTS(SELECT 1 FROM gfl_chat_threads t WHERE t.user_id=$2 AND t.data_kind=$3 AND (t.draft->'attachmentIds' ? a.id::text OR t.draft->'recovery'->'attachmentIds' ? a.id::text))
      OR ($4::uuid IS NOT NULL AND EXISTS(
      SELECT 1 FROM gfl_rfqs r WHERE r.id=$4 AND r.data_kind=$3 AND a.id=ANY(r.attachment_ids))))`,
      [ids, actor.id, actor.kind, rfqId || null],
    )
  ).rows;
  if (rows.length !== ids.length)
    throw new ApiError(
      404,
      "Tệp không tồn tại, đã hết hạn hoặc bạn không có quyền đọc.",
    );
  if (rows.reduce((n, r) => n + Number(r.pages || 0), 0) > FILE_LIMITS.pages)
    throw new ApiError(413, "Tổng PDF mỗi lần tối đa 12 trang.");
  if (rows.reduce((n, r) => n + Number(r.size), 0) > FILE_LIMITS.turnBytes)
    throw new ApiError(413, "Tổng tệp mỗi lần tối đa 12 MB.");
  return ids.map((id) => {
    const row = rows.find((r) => r.id === id)!;
    return {
      ...dto(row),
      extractedText: row.extracted_text || undefined,
      extractedAt: row.extracted_at?.toISOString(),
    };
  });
}
/** Binary content is loaded only for an explicit upload/read/model source selection. */
export async function loadAiFiles(
  db: Pool | PoolClient,
  raw: unknown,
  actor: AttachmentActor,
  rfqId?: string,
): Promise<InlineAiFile[]> {
  const sources = await loadAiFileSources(db, raw, actor, rfqId);
  if (!sources.length) return [];
  const rows = (
    await db.query(
      "SELECT id,bytes FROM gfl_ai_attachments WHERE id=ANY($1::uuid[])",
      [sources.map((s) => s.id)],
    )
  ).rows;
  if (rows.length !== sources.length)
    throw new ApiError(
      404,
      "Tệp không còn khả dụng. Chọn lại tệp trước khi gửi.",
    );
  return sources.map((source) => ({
    ...source,
    data: rows.find((r) => r.id === source.id).bytes.toString("base64"),
  }));
}
export async function pinAiFiles(db: PoolClient, ids: string[]) {
  if (ids.length) {
    const pinned = await db.query(
      "UPDATE gfl_ai_attachments SET expires_at=NULL WHERE id=ANY($1::uuid[]) RETURNING id",
      [ids],
    );
    if (pinned.rowCount !== ids.length)
      throw new ApiError(409, "Tệp vừa thay đổi. Chọn lại tệp trước khi lưu.");
  }
}
/** Same per-file fence as pin/draft/delete: recheck references after the lock, never during network work. */
export async function expireUnusedAiFiles(
  db: PoolClient,
  actor: AttachmentActor,
) {
  const unused = `NOT EXISTS(SELECT 1 FROM gfl_chat_messages m WHERE a.id=ANY(m.attachment_ids))
    AND NOT EXISTS(SELECT 1 FROM gfl_rfqs r WHERE a.id=ANY(r.attachment_ids))
    AND NOT EXISTS(SELECT 1 FROM gfl_history h WHERE h.entity_type='rfq' AND h.snapshot->'attachment_ids' ? a.id::text)
    AND NOT EXISTS(SELECT 1 FROM gfl_chat_threads t WHERE (t.draft->'attachmentIds' ? a.id::text OR t.draft->'recovery'->'attachmentIds' ? a.id::text))`;
  const ids = (
    await db.query(
      `SELECT id FROM gfl_ai_attachments a WHERE user_id=$1 AND data_kind=$2
    AND (expires_at<now() OR (expires_at IS NULL AND ${unused})) ORDER BY id LIMIT 100`,
      [actor.id, actor.kind],
    )
  ).rows.map((r) => r.id);
  await lockAiFiles(db, ids);
  await db.query(
    `UPDATE gfl_ai_attachments a SET expires_at=now()+interval '24 hours'
    WHERE id=ANY($1::uuid[]) AND expires_at IS NULL AND ${unused}`,
    [ids],
  );
  await db.query(
    `DELETE FROM gfl_ai_attachments a WHERE id=ANY($1::uuid[]) AND expires_at<now() AND ${unused}`,
    [ids],
  );
}
export async function inspectAiFile(bytes: Buffer, declared: string) {
  if (!bytes.length || bytes.length > FILE_LIMITS.bytes)
    throw new ApiError(413, "Mỗi tệp phải từ 1 byte đến 5 MB.");
  if (!FILE_TYPES.includes(declared as any))
    throw new ApiError(415, "Chỉ nhận PNG, JPEG, WebP và PDF.");
  try {
    if (declared === "application/pdf") {
      if (!bytes.subarray(0, 1024).includes(Buffer.from("%PDF-")))
        throw new Error("signature");
      const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
      const pages = pdf.getPageCount();
      if (pages < 1 || pages > FILE_LIMITS.pages)
        throw new ApiError(
          413,
          "PDF tối đa 12 trang; hãy tách tệp trước khi gửi.",
        );
      return { mime: "application/pdf", pages };
    }
    const image = sharp(bytes, {
      limitInputPixels: FILE_LIMITS.pixels,
      failOn: "warning",
    });
    const meta = await image.metadata();
    const mime = (
      { png: "image/png", jpeg: "image/jpeg", webp: "image/webp" } as Record<
        string,
        string
      >
    )[meta.format || ""];
    if (
      mime !== declared ||
      !meta.width ||
      !meta.height ||
      (meta.pages || 1) > 1
    )
      throw new Error("format");
    await image.stats(); // decode, not just a claimed MIME/header
    return { mime, pages: undefined };
  } catch (e) {
    if (e instanceof ApiError) throw e;
    throw new ApiError(
      415,
      "Tệp không hợp lệ, bị mã hóa hoặc không đúng định dạng đã chọn.",
    );
  }
}

export function aiAttachmentsRouter(pool: Pool) {
  const router = express.Router();
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  router.post(
    "/",
    express.raw({ type: "application/octet-stream", limit: FILE_LIMITS.bytes }),
    (req, res, next) => {
      void (async () => {
        const actor = { id: res.locals.staff.id, kind: dataKind() };
        let decoded: string;
        try {
          decoded = decodeURIComponent(String(req.get("X-File-Name") || ""));
        } catch {
          throw new ApiError(400, "Tên tệp không hợp lệ.");
        }
        const name = z
          .string()
          .min(1)
          .max(200)
          .parse(decoded)
          .replace(/[\r\n\x00-\x1f]/g, "");
        if (!name || !Buffer.isBuffer(req.body))
          throw new ApiError(400, "Chọn một tệp hợp lệ.");
        const bytes = req.body,
          inspected = await inspectAiFile(
            bytes,
            String(req.get("X-File-Type") || ""),
          );
        const saved = await transaction(pool, async (db) => {
          await db.query(
            "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
            [`ai-files:${actor.id}:${actor.kind}`],
          );
          await expireUnusedAiFiles(db, actor);
          const usage = (
            await db.query(
              "SELECT coalesce(sum(octet_length(bytes)),0)::bigint size FROM gfl_ai_attachments WHERE user_id=$1 AND data_kind=$2",
              [actor.id, actor.kind],
            )
          ).rows[0];
          if (Number(usage.size) + bytes.length > 100 * 1024 * 1024)
            throw new ApiError(
              413,
              "Kho tệp của bạn đã đạt 100 MB. Tệp không còn sử dụng được dọn sau 24 giờ; nguồn hồ sơ đã lưu được giữ lại.",
            );
          return (
            await db.query(
              `INSERT INTO gfl_ai_attachments(id,user_id,data_kind,name,mime,sha256,bytes,pages)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *,octet_length(bytes) size`,
              [
                randomUUID(),
                actor.id,
                actor.kind,
                name,
                inspected.mime,
                createHash("sha256").update(bytes).digest("hex"),
                bytes,
                inspected.pages || null,
              ],
            )
          ).rows[0];
        });
        res.status(201).json(dto(saved));
      })().catch(next);
    },
  );
  router.get("/:id", (req, res, next) => {
    void (async () => {
      const id = z.uuid().parse(req.params.id),
        rfqId = req.query.rfqId ? z.uuid().parse(req.query.rfqId) : undefined;
      const actor = { id: res.locals.staff.id, kind: dataKind() };
      if (req.query.metadata === "1") {
        const [file] = await loadAiFileSources(pool, [id], actor, rfqId);
        const { extractedText, extractedAt, ...metadata } = file;
        res.json(metadata);
        return;
      }
      const [file] = await loadAiFiles(pool, [id], actor, rfqId);
      res.set({
        "Content-Type": file.mime,
        "Content-Disposition": `${file.mime === "application/pdf" ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(file.name)}`,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      });
      res.send(Buffer.from(file.data, "base64"));
    })().catch(next);
  });
  router.delete("/:id", (req, res, next) => {
    void (async () => {
      const id = z.uuid().parse(req.params.id),
        actor = { id: res.locals.staff.id, kind: dataKind() };
      const deleted = await transaction(pool, async (db) => {
        await lockAiFiles(db, [id]);
        return db.query(
          `DELETE FROM gfl_ai_attachments a WHERE id=$1 AND user_id=$2 AND data_kind=$3
      AND NOT EXISTS(SELECT 1 FROM gfl_chat_messages m WHERE a.id=ANY(m.attachment_ids))
      AND NOT EXISTS(SELECT 1 FROM gfl_rfqs r WHERE a.id=ANY(r.attachment_ids))
    AND NOT EXISTS(SELECT 1 FROM gfl_history h WHERE h.entity_type='rfq' AND h.snapshot->'attachment_ids' ? a.id::text)
      AND NOT EXISTS(SELECT 1 FROM gfl_chat_threads t WHERE (t.draft->'attachmentIds' ? a.id::text OR t.draft->'recovery'->'attachmentIds' ? a.id::text)) RETURNING id`,
          [id, actor.id, actor.kind],
        );
      });
      if (!deleted.rowCount)
        throw new ApiError(
          409,
          "Tệp đã gắn với hồ sơ/hội thoại hoặc không thuộc quyền của bạn.",
        );
      res.sendStatus(204);
    })().catch(next);
  });
  return router;
}
