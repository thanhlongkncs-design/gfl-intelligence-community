import { discoveryRecord, recordKinds, visibleDiscoveryRecord } from "./copilotDiscovery.ts";
import express from "express";
import { operationalRefs as refs } from "./operationalCopilot.ts";
import type { Pool, PoolClient } from "pg";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { transaction } from "./db.ts";
import { ApiError, dataKind } from "./operations.ts";
import { COPILOT_LOOKUP_DEADLINE_MS, createCopilotReply, type CopilotRuntime, type ToolEvidence } from "./copilot.ts";
import { getAiStatus } from "./aiGateway.ts";
import { attachProposals, createProposal, latestSearchCard, searchCardText } from "./aiProposals.ts";
import {
  attachmentIds,
  loadAiFiles,
  loadAiFileSources,
  lockAiFiles,
  pinAiFiles,
  expireUnusedAiFiles,
  type AttachmentActor,
} from "./aiAttachments.ts";
import {
  budgetConversation,
  emptyChatDraft,
  type ChatMessage,
  type ChatThread,
  type InlineAiFile,
} from "../shared/conversations.ts";

const compositionSchema = z
  .object({
    text: z.string().max(8000),
    attachmentIds: z.array(z.uuid()).max(4),
    customInput: z.string().max(8000),
  })
  .strict();
const draftSchema = compositionSchema
  .extend({
    // Accept older clients, but position is tab-local and never part of draft CAS.
    scrollTop: z.number().min(0).max(10_000_000).optional(),
    recovery: compositionSchema.optional(),
  })
  .strict()
  .transform(({ scrollTop, ...draft }) => draft);
const threadDto = (r: any): ChatThread => ({
  id: r.id,
  title: r.title,
  context: r.context,
  archived: r.archived,
  draft: {
    ...emptyChatDraft(),
    ...(({ scrollTop, ...content }) => content)(r.draft),
  },
  draftVersion: r.draft_version,
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
});
const messageDto = (r: any): ChatMessage => ({
  id: r.id,
  sequence: Number(r.seq),
  turnId: r.turn_id,
  sender: r.sender,
  text: r.text,
  attachmentIds: r.attachment_ids,
  status: r.status,
  attempt: r.attempt,
  createdAt: r.created_at.toISOString(),
  response: r.response || undefined,
});
const route =
  (
    fn: (req: express.Request, res: express.Response) => Promise<void>,
  ): express.RequestHandler =>
  (req, res, next) => {
    void fn(req, res).catch(next);
  };
async function owned(
  db: Pool | PoolClient,
  id: string,
  actor: AttachmentActor,
  lock = false,
) {
  const r = (
    await db.query(
      `SELECT * FROM gfl_chat_threads WHERE id=$1 AND user_id=$2 AND data_kind=$3 ${lock ? "FOR UPDATE" : ""}`,
      [id, actor.id, actor.kind],
    )
  ).rows[0];
  if (!r) throw new ApiError(404, "Không tìm thấy cuộc trò chuyện.");
  return r;
}
async function stalePending(db: Pool | PoolClient, threadId: string) {
  await db.query(
    `UPDATE gfl_chat_messages SET status='failed',text='Phản hồi bị gián đoạn. Bạn có thể thử lại một lần.'
    WHERE thread_id=$1 AND status='pending' AND lease_until<now()`,
    [threadId],
  );
}
async function turnContext(
  pool: Pool,
  threadId: string,
  query: string,
  excludeTurn: string,
  actor: AttachmentActor,
) {
  const boundary = Number(
    (
      await pool.query(
        "SELECT seq FROM gfl_chat_messages WHERE thread_id=$1 AND turn_id=$2 AND sender='user'",
        [threadId, excludeTurn],
      )
    ).rows[0]?.seq,
  );
  if (!boundary) return { history: [], sources: [], lookups: [] };
  const recent = (
    await pool.query(
      "SELECT * FROM gfl_chat_messages WHERE thread_id=$1 AND status='complete' AND seq<$2 ORDER BY seq DESC LIMIT 24",
      [threadId, boundary],
    )
  ).rows
    .reverse()
    .map(messageDto)
    .filter((m) => m.turnId !== excludeTurn);
  const first = recent[0]?.sequence || boundary;
  const older = (
    await pool.query(
      "SELECT * FROM gfl_chat_messages WHERE thread_id=$1 AND sender='user' AND seq<$2 AND status='complete' ORDER BY seq LIMIT 12",
      [threadId, first],
    )
  ).rows.map(messageDto);
  const terms = (query.match(/[\p{L}\p{N}]{2,40}/gu) || [])
    .slice(0, 8)
    .join(" OR ");
  const matches = terms
    ? (
        await pool.query(
          `SELECT * FROM gfl_chat_messages WHERE thread_id=$1 AND status='complete' AND seq<$2
    AND to_tsvector('simple',text) @@ websearch_to_tsquery('simple',$3) ORDER BY seq DESC LIMIT 6`,
          [threadId, first, terms],
        )
      ).rows.map(messageDto)
    : [];
  const history = budgetConversation(recent, older, matches);
  const included = new Set(history.map((m) => m.messageId));
  const sources: Omit<InlineAiFile, "data">[] = [];
  for (const message of [...[...recent].reverse(), ...matches, ...older]) {
    if (!included.has(message.id) || message.sender !== "user") continue;
    for (const source of message.response?.sources || []) {
      if (
        sources.length < 4 &&
        !sources.some((saved) => saved.id === source.id)
      )
        sources.push(source);
    }
  }
  const lookups: ToolEvidence[] = [];
  // Only prior server-generated assistant responses can provide reusable record references.
  for (const message of [...recent].reverse()) {
    if (message.sender !== "assistant") continue;
    const grounding = message.response?.grounding;
    const addRecords = (entry: ToolEvidence, records: unknown[]) => {
      const valid = records.slice(0, 3).map(record => discoveryRecord.safeParse(record))
        .flatMap(result => result.success ? [result.data] : []);
      const candidateKind = entry.tool === "FIND_RECORDS" || entry.tool === "FIND_SHIPMENT" || entry.explicitSelection
        ? entry.recordKind ?? valid[0]?.kind : undefined;
      const recordKind = recordKinds.find(kind => kind === candidateKind);
      if (valid.length || recordKind) lookups.push({
        tool: entry.tool, query: String(entry.query).slice(0, 120), source: String(entry.source).slice(0, 120),
        records: valid, items: [], recordKind, ambiguousContext: entry.ambiguousContext === true,
        explicitSelection: entry.explicitSelection === true, unavailable: entry.unavailable === true,
        batchSize: entry.batchSize, related: entry.related,
        hasMore: entry.hasMore === true || records.length !== valid.length,
        group: entry.round === undefined ? undefined : `${message.turnId}:${entry.round}`,
      });
    };
    for (const record of (Array.isArray(grounding?.targetSelections) ? grounding.targetSelections : []).slice(0, 3)) {
      if (lookups.length >= 5) break;
      addRecords({ tool: "READ_RECORD", query: "Lựa chọn trong hội thoại", source: "Hồ sơ đã xác minh",
        items: [], hasMore: false, explicitSelection: true }, [record]);
    }
    const evidence = grounding?.toolEvidence;
    if (!Array.isArray(evidence)) continue;
    for (const entry of [...evidence].reverse()) {
      if (lookups.length >= 5 || !entry || entry.rejected || grounding.injectionDetected) continue;
      if (entry.tool === "FIND_LOCATION" && Array.isArray(entry.items) && entry.items.length) {
        lookups.push({ tool: entry.tool, query: String(entry.query).slice(0, 120), source: String(entry.source).slice(0, 120),
          items: entry.items.filter((item: unknown) => typeof item === "string").slice(0, 3).map((item: string) => item.slice(0, 150)),
          hasMore: entry.hasMore === true });
      } else addRecords(entry, Array.isArray(entry.records) ? entry.records : []);
    }
  }
  if (!lookups.some((entry) => entry.records?.length)) return { history, sources, lookups };
  const refreshed = await transaction(pool, async (db) => {
    await db.query("SET TRANSACTION READ ONLY; SET LOCAL statement_timeout = '2000ms'");
    const records = lookups.flatMap((entry) => entry.records ?? []);
    const byId = new Map<string, Awaited<ReturnType<typeof visibleDiscoveryRecord>>>();
    for (const record of records) if (!byId.has(record.id))
      byId.set(record.id, await visibleDiscoveryRecord(db, actor, record));
    return lookups.flatMap((entry) => {
      if (entry.tool === "FIND_LOCATION") return [entry];
      const current = (entry.records ?? []).flatMap((record) => byId.get(record.id) ?? []);
      return current.length || entry.recordKind ? [{ ...entry, records: current, hasMore: entry.hasMore || current.length !== entry.records?.length }] : [];
    });
  }).catch(() => []);
  return { history, sources, lookups: refreshed };
}

class DiscardedTurn extends Error {}

/** Transactions reserve/finish turns; model/network work never holds DB locks. */
export function conversationsRouter(
  pool: Pool,
  runtimeFor: (actor: AttachmentActor) => CopilotRuntime,
) {
  const router = express.Router();
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  const actorOf = (res: express.Response): AttachmentActor => ({
    id: res.locals.staff.id,
    kind: dataKind(),
  });
  router.get(
    "/",
    route(async (req, res) => {
      const actor = actorOf(res),
        archived = req.query.archived === "1";
      const before = req.query.before ? z.uuid().parse(req.query.before) : null;
      const rows = (
        await pool.query(
          `SELECT * FROM gfl_chat_threads WHERE user_id=$1 AND data_kind=$2 AND archived=$3 AND ($4::uuid IS NULL OR (updated_at,id)<(SELECT updated_at,id FROM gfl_chat_threads WHERE id=$4 AND user_id=$1 AND data_kind=$2)) ORDER BY updated_at DESC,id DESC LIMIT 31`,
          [actor.id, actor.kind, archived, before],
        )
      ).rows;
      res.json({
        ownerId: actor.id,
        dataKind: actor.kind,
        items: rows.slice(0, 30).map(threadDto),
        next: rows.length > 30 ? rows[29].id : null,
      });
    }),
  );
  router.post(
    "/",
    route(async (req, res) => {
      const actor = actorOf(res),
        input = z
          .object({
            id: z.uuid(),
            title: z
              .string()
              .trim()
              .min(1)
              .max(200)
              .default("Cuộc trò chuyện mới"),
            context: refs.default({}),
          })
          .strict()
          .parse(req.body);
      if (Object.keys(input.context).length) {
        const resolved = await runtimeFor(actor).operational?.(input.context);
        if (resolved) {
          // A watch can surface its latest observation on each turn. Pin an
          // observation in the thread only when the caller selected it or an alert.
          const pinObservation = input.context.observationId || input.context.alertId;
          input.context = { ...resolved.references };
          if (!pinObservation) delete input.context.observationId;
        }
      }
      const row = await transaction(pool, async (db) => {
        await db.query(
          `INSERT INTO gfl_chat_threads(id,user_id,data_kind,title,context) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
          [input.id, actor.id, actor.kind, input.title, input.context],
        );
        const row = await owned(db, input.id, actor);
        if (!isDeepStrictEqual(row.context, input.context))
          throw new ApiError(409, "Cuộc trò chuyện đã có ngữ cảnh khác.");
        return row;
      });
      res.status(201).json(threadDto(row));
    }),
  );
  router.get(
    "/:id",
    route(async (req, res) => {
      const id = z.uuid().parse(req.params.id),
        actor = actorOf(res);
      const thread = await owned(pool, id, actor);
      await stalePending(pool, id);
      const cursor = req.query.before ? z.uuid().parse(req.query.before) : null;
      const rows = (
        await pool.query(
          `SELECT * FROM gfl_chat_messages WHERE thread_id=$1
      AND ($2::uuid IS NULL OR seq<(SELECT seq FROM gfl_chat_messages WHERE id=$2 AND thread_id=$1))
      ORDER BY seq DESC LIMIT 41`,
          [id, cursor],
        )
      ).rows;
      res.json({
        thread: threadDto(thread),
        messages: await attachProposals(pool, actor, rows.slice(0, 40).reverse().map(messageDto)),
        next: rows.length > 40 ? rows[39].id : null,
      });
    }),
  );
  router.patch(
    "/:id",
    route(async (req, res) => {
      const id = z.uuid().parse(req.params.id),
        actor = actorOf(res);
      const input = z
        .object({
          title: z.string().trim().min(1).max(200).optional(),
          archived: z.boolean().optional(),
          draft: draftSchema.optional(),
          draftVersion: z.number().int().positive().optional(),
        })
        .strict()
        .parse(req.body);
      const row = await transaction(pool, async (db) => {
        const current = await owned(db, id, actor, true);
        const changedDraft =
          input.draft &&
          !isDeepStrictEqual(input.draft, threadDto(current).draft);
        if (changedDraft && input.draft) {
          if (input.draftVersion !== current.draft_version)
            throw new ApiError(
              409,
              "Bản nháp đã đổi ở cửa sổ khác. Nội dung của bạn được giữ; mở lại hội thoại để đối chiếu.",
            );
          const files = [
            ...new Set([
              ...input.draft.attachmentIds,
              ...(input.draft.recovery?.attachmentIds || []),
            ]),
          ].sort();
          await lockAiFiles(db, files);
          await loadAiFileSources(
            db,
            input.draft.attachmentIds,
            actor,
            current.context.rfqId,
          );
          if (input.draft.recovery)
            await loadAiFileSources(
              db,
              input.draft.recovery.attachmentIds,
              actor,
              current.context.rfqId,
            );
        }
        if (
          !changedDraft &&
          input.title === undefined &&
          input.archived === undefined
        )
          return current;
        return (
          await db.query(
            `UPDATE gfl_chat_threads SET title=coalesce($2,title),archived=coalesce($3,archived),
        draft=coalesce($4,draft),draft_version=draft_version+CASE WHEN $4::jsonb IS NULL THEN 0 ELSE 1 END,
        updated_at=CASE WHEN $4::jsonb IS NULL THEN now() ELSE updated_at END WHERE id=$1 RETURNING *`,
            [
              id,
              input.title ?? null,
              input.archived ?? null,
              changedDraft ? input.draft : null,
            ],
          )
        ).rows[0];
      });
      res.json(threadDto(row));
    }),
  );
  router.delete(
    "/:id",
    route(async (req, res) => {
      const id = z.uuid().parse(req.params.id),
        actor = actorOf(res);
      await transaction(pool, async (db) => {
        await owned(db, id, actor, true);
        await db.query("DELETE FROM gfl_chat_threads WHERE id=$1", [id]);
        await expireUnusedAiFiles(db, actor);
      });
      res.sendStatus(204);
    }),
  );
  router.post(
    "/:id/messages",
    route(async (req, res) => {
      const id = z.uuid().parse(req.params.id),
        actor = actorOf(res);
      const input = z
        .object({
          id: z.uuid(),
          text: z.string().max(8000),
          attachmentIds: z.array(z.uuid()).max(4).default([]),
          customInput: z.string().max(8000).default(""),
          effort: z.enum(["low", "medium", "high"]).default("medium"),
          retry: z.boolean().default(false),
          plannerPriority: z.string().optional(),
          // This optional display hint is validated atomically when grounding the answer.
          plannerSelection: z.unknown().optional(),
        })
        .strict()
        .parse(req.body);
      if (!input.text.trim() && !input.attachmentIds.length)
        throw new ApiError(400, "Nhập nội dung hoặc chọn tệp.");
      const reserved = await transaction(pool, async (db) => {
        const thread = await owned(db, id, actor, true);
        if (thread.archived)
          throw new ApiError(
            409,
            "Mở lại cuộc trò chuyện đã lưu trữ trước khi gửi.",
          );
        await stalePending(db, id);
        const prior = (
          await db.query(
            "SELECT * FROM gfl_chat_messages WHERE thread_id=$1 AND turn_id=$2 ORDER BY sender",
            [id, input.id],
          )
        ).rows;
        const user = prior.find((r) => r.sender === "user"),
          answer = prior.find((r) => r.sender === "assistant");
        if (
          user &&
          (user.text !== input.text ||
            JSON.stringify(user.attachment_ids) !==
              JSON.stringify(input.attachmentIds) ||
            !isDeepStrictEqual(
              user.response?.request,
              JSON.parse(
                JSON.stringify({
                  customInput: input.customInput,
                  effort: input.effort,
                  plannerPriority: input.plannerPriority,
                  plannerSelection: input.plannerSelection,
                }),
              ),
            ))
        )
          throw new ApiError(
            409,
            "ID tin nhắn đã được dùng cho nội dung khác.",
          );
        if (answer && !input.retry) return { thread, answer, run: false };
        if (
          input.retry &&
          (!answer ||
            answer.status === "pending" ||
            answer.attempt >= 2 ||
            (answer.status === "complete" &&
              answer.response?.grounding?.replyOrigin !== "records"))
        )
          throw new ApiError(
            409,
            "Phản hồi này không thể thử lại. Mỗi tin nhắn có tối đa một lần thử lại.",
          );
        const pending = (
          await db.query(
            "SELECT id FROM gfl_chat_messages WHERE thread_id=$1 AND status='pending'",
            [id],
          )
        ).rowCount;
        if (pending)
          throw new ApiError(
            409,
            "GFL AI đang trả lời trong cuộc trò chuyện này.",
          );
        const sources = await loadAiFileSources(
          db,
          input.attachmentIds,
          actor,
          thread.context.rfqId,
        );
        await pinAiFiles(db, input.attachmentIds);
        if (!user)
          await db.query(
            `INSERT INTO gfl_chat_messages(id,thread_id,turn_id,sender,text,attachment_ids,status,response) VALUES($1,$2,$1,'user',$3,$4,'complete',$5)`,
            [
              input.id,
              id,
              input.text,
              input.attachmentIds,
              {
                sources: sources.map((s) => ({ ...s, expiresAt: null })),
                request: {
                  customInput: input.customInput,
                  effort: input.effort,
                  plannerPriority: input.plannerPriority,
                  plannerSelection: input.plannerSelection,
                },
              },
            ],
          );
        // Leave time for the bounded lookup turn, gateway fallback, and storing its response.
        const leaseMs = Math.max(COPILOT_LOOKUP_DEADLINE_MS, Number(getAiStatus().timeoutMs) * 8) + 30_000;
        const row = answer
          ? (
              await db.query(
                `UPDATE gfl_chat_messages SET status='pending',attempt=attempt+1,lease_until=now()+$2*interval '1 millisecond' WHERE id=$1 RETURNING *`,
                [answer.id, leaseMs],
              )
            ).rows[0]
          : (
              await db.query(
                `INSERT INTO gfl_chat_messages(id,thread_id,turn_id,sender,status,lease_until) VALUES($1,$2,$3,'assistant','pending',now()+$4*interval '1 millisecond') RETURNING *`,
                [randomUUID(), id, input.id, leaseMs],
              )
            ).rows[0];
        await db.query(
          `UPDATE gfl_chat_threads SET updated_at=now(),title=CASE WHEN title='Cuộc trò chuyện mới' THEN $2 ELSE title END WHERE id=$1`,
          [id, input.text.trim().slice(0, 80) || "Trao đổi tệp đính kèm"],
        );
        return { thread, answer: row, run: true };
      });
      if (!reserved.run) {
        res
          .status(reserved.answer.status === "pending" ? 202 : 200)
          .json(messageDto(reserved.answer));
        return;
      }
      const generation = reserved.answer.attempt;
      try {
        const { history, sources, lookups } = await turnContext(
          pool,
          id,
          input.text,
          input.id,
          actor,
        );
        // The current user turn is supplied separately, never duplicated in history.
        const currentFiles = await loadAiFiles(
          pool,
          input.attachmentIds,
          actor,
          reserved.thread.context.rfqId,
        );
        const card = await latestSearchCard(pool, id, actor);
        const { proposalDraft, discoveredTarget, ...result } = await createCopilotReply(
          {
            agentCards: searchCardText(card),
            query:
              input.text ||
              "Hãy phân tích các tệp đính kèm và nêu phần chưa rõ.",
            history,
            customInputData: input.customInput,
            aiEffort: input.effort,
            operationalContext: reserved.thread.context,
            plannerPriority: input.plannerPriority,
            plannerSelection: input.plannerSelection,
          },
          runtimeFor(actor),
          currentFiles,
          sources,
          lookups,
        );
        // The answer and its proposal are stored together, or not at all.
        const done = await transaction(pool, async (db) => {
          const proposal = proposalDraft
            ? await createProposal(db, {
                actor,
                threadId: id,
                messageId: reserved.answer.id,
                draft: proposalDraft,
                texts: [input.text, input.customInput],
                files: currentFiles,
                context: reserved.thread.context,
                discoveredTarget,
              })
            : {};
          if (proposal.noticeVi) result.proposalNotice = proposal.noticeVi;
          const row = (
            await db.query(
              `UPDATE gfl_chat_messages SET text=$2,response=$3,status='complete',lease_until=NULL WHERE id=$1 AND status='pending' AND attempt=$4 RETURNING *`,
              [reserved.answer.id, result.replyText, result, generation],
            )
          ).rows[0];
          if (!row) throw new DiscardedTurn();
          return { ...messageDto(row), ...(proposal.proposal ? { proposal: proposal.proposal } : {}) };
        }).catch((e) => {
          if (e instanceof DiscardedTurn) return null;
          throw e;
        });
        res.json(done ?? { status: "discarded" });
      } catch (e) {
        const message =
          e instanceof ApiError
            ? e.message
            : "GFL AI chưa thể phản hồi. Tin nhắn đã lưu; bạn có thể thử lại một lần.";
        const done = await pool.query(
          `UPDATE gfl_chat_messages SET text=$2,status='failed',lease_until=NULL WHERE id=$1 AND status='pending' AND attempt=$3 RETURNING *`,
          [reserved.answer.id, message, generation],
        );
        res.json(
          done.rows[0] ? messageDto(done.rows[0]) : { status: "discarded" },
        );
      }
    }),
  );
  return router;
}
