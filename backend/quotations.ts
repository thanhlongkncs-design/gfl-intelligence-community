import { rfqPlannerWeight } from "../shared/operations.ts";
import { describeSourceBasisVi, matchSelectedQuoteRate } from "../shared/offerPricePresentation.ts";
import { formatTransshipment, getOfferValidity, quotationEvidenceView } from "../shared/shipmentInsights.ts";
import express from "express";
import { visibilitySql } from './recordVisibility.ts';
import { randomUUID } from "node:crypto";
import { Decimal } from "decimal.js";
import { z } from "zod";
import type { Pool, PoolClient } from "pg";
import { transaction } from "./db.ts";
import { PostgresCarrierCatalog } from "./carrierCatalog.ts";
import { ApiError, dataKind } from "./operations.ts";
import { ProvenanceRegistry, type ProvenanceContext } from "./provenance.ts";
import { buildShipmentOptions, quoteRateFor, commercialPriceBasis } from "../shared/shipmentOptions.ts";
import type {
  PlannerSearchFilters,
  QuoteOfferSelection,
  ScheduleOption,
  DemoFreightRateOffer,
} from "../shared/types.ts";

export interface SavedSearch {
  id: string;
  filters: PlannerSearchFilters;
  context: ProvenanceContext;
  schedules: ScheduleOption[];
  offers: DemoFreightRateOffer[];
  rfqId?: string;
  rfqVersion?: number;
}
export async function saveSearch(
  pool: Pool | PoolClient,
  search: SavedSearch,
  actor: string | null,
  fixtureOrigin: string | null = null,
) {
  await transaction(pool, async (db) => {
    let rfq: any = null;
    if (search.rfqId) {
      z.uuid().parse(search.rfqId);
      rfq = (
        await db.query(
          "SELECT * FROM gfl_rfqs WHERE id=$1 AND data_kind=$2 FOR SHARE",
          [search.rfqId, dataKind()],
        )
      ).rows[0];
      if (!rfq || rfq.version !== search.rfqVersion)
        throw new ApiError(
          409,
          "Yêu cầu đã thay đổi. Mở lại yêu cầu trước khi tra cứu.",
        );
      const f = search.filters,
        e = rfq.extracted;
      const rawQuantity = e.quantity?.trim();
      // Missing extraction markers stay unknown; supplied numbers retain exact matching.
      const quantity =
        !rawQuantity ||
        rawQuantity === "Not provided" ||
        rawQuantity === "Chưa cung cấp"
          ? undefined
          : Number(rawQuantity);
      const weight = rfqPlannerWeight(e);
      if (
        e.originLocode !== f.polCode ||
        e.destinationLocode !== f.podCode ||
        e.equipment !== f.equipmentType ||
        quantity !== f.containerQuantity ||
        (e.cargoWeightKg &&
          (!Number.isFinite(Number(e.cargoWeightKg)) ||
            Number(e.cargoWeightKg) <= 0 ||
            (weight !== undefined && weight !== f.cargoGrossWeightKg))) ||
        (e.isHazardous && (e.isHazardous === "YES") !== f.isHazardous) ||
        ((e.imoClass || e.unNumber) && e.isHazardous !== "YES") ||
        (e.imoClass && e.imoClass !== f.imoClass) ||
        (e.unNumber && e.unNumber !== f.unNumber)
      )
        throw new ApiError(422, "Điều kiện tra cứu không khớp yêu cầu đã lưu.");
    }
    if (
      dataKind() === "TEST" &&
      [...search.schedules, ...search.offers].some(
        (r) => r.sourceMode === "LIVE",
      )
    )
      throw new ApiError(422, "Không thể trộn dữ liệu TEST và LIVE.");
    const catalog = new PostgresCarrierCatalog(pool as Pool, dataKind());
    await catalog.ingest(
      db,
      "schedule_snapshots",
      search.schedules,
      search.context,
    );
    await catalog.ingest(db, "rate_offers", search.offers, search.context);
    await db.query(
      "INSERT INTO gfl_searches(id,rfq_id,rfq_version,rfq_snapshot,filters,context,schedules,offers,data_kind,created_by,fixture_origin) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
      [
        search.id,
        search.rfqId || null,
        search.rfqVersion || null,
        rfq,
        search.filters,
        search.context,
        JSON.stringify(search.schedules),
        JSON.stringify(search.offers),
        dataKind(),
        actor,
        fixtureOrigin,
      ],
    );
  });
}
export async function resolveSaved(
  pool: Pool,
  id: string | undefined,
  fingerprint: string,
) {
  if (!id || !z.uuid().safeParse(id).success) return {};
  const row = (
    await pool.query(
      "SELECT * FROM gfl_searches WHERE id=$1 AND data_kind=$2",
      [id, dataKind()],
    )
  ).rows[0];
  if (!row || Date.now() - new Date(row.created_at).getTime() >= 6 * 3600000)
    return { reasonVi: "Bản ghi tìm kiếm đã hết thời hạn xác minh." };
  const registry = new ProvenanceRegistry();
  return registry.resolve(
    registry.recordSearch(row.schedules, row.offers, {
      ...row.context,
      filters: row.filters,
    }),
    fingerprint,
  );
}
export function calculateQuote(
  unit: string,
  markup: string,
  quantity: number,
  currency: string,
) {
  const base = new Decimal(unit),
    margin = new Decimal(markup);
  if (
    !base.isFinite() ||
    base.isNegative() ||
    !margin.isFinite() ||
    margin.isNegative() ||
    margin.decimalPlaces() > 2 ||
    !Number.isInteger(quantity) ||
    quantity < 1 ||
    quantity > 20 ||
    !/^[A-Z]{3}$/.test(currency)
  )
    throw new ApiError(422, "Giá hoặc số lượng không hợp lệ.");
  const sell = base.plus(margin).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return {
    baseUnit: base.toFixed(2),
    markup: margin.toFixed(2),
    sellUnit: sell.toFixed(2),
    quantity,
    currency,
    total: sell.times(quantity).toFixed(2),
  };
}
const edit = z
  .object({
    version: z.number().int().positive(),
    markup: z.string().regex(/^\d{1,12}(\.\d{1,2})?$/),
    notes: z.string().max(4000),
  })
  .strict();
async function event(
  db: PoolClient,
  row: any,
  actor: string | null,
  action: string,
) {
  await db.query(
    "INSERT INTO gfl_quote_events(revision_id,actor_id,action,snapshot) VALUES($1,$2,$3,$4)",
    [row.id, actor, action, row],
  );
}
async function quote(db: Pool | PoolClient, id: string, lock = false) {
  const q = (
    await db.query(
      `SELECT q.*,c.name customer_name FROM gfl_quotes q JOIN gfl_customers c ON c.id=q.customer_id WHERE q.id=$1 AND q.data_kind=$2 ${lock ? "FOR UPDATE OF q" : ""}`,
      [z.uuid().parse(id), dataKind()],
    )
  ).rows[0];
  if (!q) throw new ApiError(404, "Không tìm thấy báo giá.");
  return { ...q, evidence: quotationEvidenceView(q.evidence) };
}
export async function createQuote(
  pool: Pool | PoolClient,
  input: { searchId: string; scheduleId: string; customerId: string; offerSelection?: QuoteOfferSelection },
  actor: string | null,
  fixtureOrigin: string | null = null,
) {
  return transaction(pool, async (db) => {
    const search = (
      await db.query(
        "SELECT * FROM gfl_searches WHERE id=$1 AND data_kind=$2",
        [input.searchId, dataKind()],
      )
    ).rows[0];
    const customer = (
      await db.query(
        "SELECT * FROM gfl_customers WHERE id=$1 AND data_kind=$2",
        [input.customerId, dataKind()],
      )
    ).rows[0];
    if (
      !search ||
      !customer ||
      // A request not yet assigned to a customer is quoted to the customer staff choose now.
      (search.rfq_snapshot?.customer_id && search.rfq_snapshot.customer_id !== customer.id)
    )
      throw new ApiError(422, "Nguồn hoặc khách hàng không khớp.");
    // Same unified option list the Planner showed (offer-routing options included).
    const unified = buildShipmentOptions(search.schedules, search.offers);
    const schedule = unified.options.find(
      (s: ScheduleOption) => s.id === input.scheduleId,
    );
    // Server-side validity at creation: an expired product never blocks a valid one,
    // and an expired LIVE offer is refused even on a direct POST.
    // The same price the option shows (quoteRateFor): valid product first.
    const now = Date.now();
    const matched = schedule && (input.offerSelection
      ? matchSelectedQuoteRate(schedule, search.filters, unified.offers, input.offerSelection, unified.options, now)
      : quoteRateFor(schedule, search.filters, unified.offers, unified.options, now));
    if (input.offerSelection && (!matched || getOfferValidity(matched.offer, now).state === "EXPIRED"))
      throw new ApiError(422, "Sản phẩm giá đã chọn không còn phù hợp hoặc đã hết hiệu lực. Hãy chọn lại giá.");
    if (
      matched &&
      getOfferValidity(matched.offer, now).state === "EXPIRED" &&
      (matched.offer.sourceMode || "MOCK") === "LIVE"
    )
      throw new ApiError(
        422,
        "Giá LIVE đã hết hiệu lực (offerValidTo). Tra cứu lại giá trước khi tạo báo giá.",
      );
    // Legacy calls without a selection can still create a TEST/MOCK history draft.
    if (!schedule || !matched) throw new ApiError(422, "Không có giá phù hợp cho lịch tàu.");
    const evidence = quotationEvidenceView({
      schedule,
      offer: matched.offer,
      baseUnit: String(matched.unitPrice),
      equipmentType: matched.equipmentType,
      quantity: matched.quantity,
      currency: matched.currency,
      comparable: commercialPriceBasis(matched).comparable,
      warning: matched.incomparabilityReason || "",
      sourceMode: matched.offer.sourceMode || "MOCK",
      customerName: customer.name,
      rfqId: search.rfq_id,
      rfqVersion: search.rfq_version,
    });
    const id = randomUUID();
    await db.query(
      "INSERT INTO gfl_quotes(id,customer_id,search_id,schedule_id,evidence,data_kind,created_by,fixture_origin) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
      [
        id,
        customer.id,
        search.id,
        schedule.id,
        evidence,
        dataKind(),
        actor,
        fixtureOrigin,
      ],
    );
    const revision = (
      await db.query(
        "INSERT INTO gfl_quote_revisions(id,quote_id,revision,markup,calculation,created_by) VALUES($1,$2,1,0,$3,$4) RETURNING *",
        [
          randomUUID(),
          id,
          calculateQuote(
            evidence.baseUnit,
            "0",
            evidence.quantity,
            evidence.currency,
          ),
          actor,
        ],
      )
    ).rows[0];
    await event(db, revision, actor, "CREATED");
    return { id, revision };
  });
}

/**
 * Issues the current draft revision (staff form or a confirmed GFL AI card). Idempotent: an
 * already-issued revision is returned as-is, never a second event. `eventType` distinguishes
 * the manual button from a confirmed AI proposal in the audit trail.
 */
export async function issueQuote(
  db: PoolClient,
  quoteId: string,
  actorId: string,
  revisionId: string,
  version: number,
  currentFingerprint: () => string,
  eventType: "ISSUED_MANUALLY" | "ISSUED_BY_AI",
) {
  const q = await quote(db, quoteId, true),
    row = (
      await db.query("SELECT * FROM gfl_quote_revisions WHERE quote_id=$1 ORDER BY revision DESC LIMIT 1 FOR UPDATE", [q.id])
    ).rows[0];
  if (row.id !== revisionId) throw new ApiError(409, "Phiên bản đã thay đổi.");
  if (row.issued_at) return row; // duplicate issuance is idempotent; never adds a second event
  if (row.version !== version) throw new ApiError(409, "Bản nháp đã thay đổi.");
  const search = (await db.query("SELECT * FROM gfl_searches WHERE id=$1", [q.search_id])).rows[0];
  if (
    search.rfq_id &&
    !(await db.query("SELECT id FROM gfl_rfqs WHERE id=$1 AND version=$2 FOR SHARE", [search.rfq_id, search.rfq_version])).rowCount
  )
    throw new ApiError(409, "Yêu cầu nguồn đã thay đổi. Tra cứu lại để lập báo giá mới.");
  if (q.evidence.sourceMode === "LIVE") {
    if (
      q.evidence.offer.sourceMode !== "LIVE" ||
      !["VALID", "EXPIRING_SOON"].includes(getOfferValidity(q.evidence.offer).state) ||
      search.context.configFingerprint !== currentFingerprint()
    )
      throw new ApiError(422, "Giá LIVE đã hết hiệu lực, thiếu hạn dùng hợp lệ hoặc cấu hình đã thay đổi.");
  }
  const issued = (
    await db.query("UPDATE gfl_quote_revisions SET issued_at=now(),issued_by=$1,version=version+1,updated_at=now() WHERE id=$2 RETURNING *", [
      actorId,
      row.id,
    ])
  ).rows[0];
  await event(db, issued, actorId, eventType);
  return issued;
}

/** Edits the current draft's markup/notes (staff form or a confirmed GFL AI card). */
export async function updateQuoteDraft(
  db: PoolClient,
  quoteId: string,
  input: { version: number; markup: string; notes: string },
  actorId: string,
) {
  const q = await quote(db, quoteId, true);
  const row = (await db.query("SELECT * FROM gfl_quote_revisions WHERE quote_id=$1 ORDER BY revision DESC LIMIT 1 FOR UPDATE", [q.id])).rows[0];
  if (row.version !== input.version || row.issued_at) throw new ApiError(409, "Báo giá đã thay đổi hoặc đã phát hành. Tải lại trước khi sửa.");
  const calculation = calculateQuote(q.evidence.baseUnit, input.markup, q.evidence.quantity, q.evidence.currency);
  const updated = (
    await db.query("UPDATE gfl_quote_revisions SET markup=$1,notes=$2,calculation=$3,version=version+1,updated_at=now() WHERE id=$4 RETURNING *", [
      input.markup,
      input.notes,
      calculation,
      row.id,
    ])
  ).rows[0];
  await event(db, updated, actorId, "EDITED");
  return updated;
}

export function quotationRouter(pool: Pool, currentFingerprint: () => string) {
  const router = express.Router();
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  const route =
    (
      fn: (req: express.Request, res: express.Response) => Promise<unknown>,
    ): express.RequestHandler =>
    (req, res, next) => {
      fn(req, res).catch(next);
    };
  router.get(
    "/",
    route(async (req, res) =>
      res.json(
        (
          await pool.query(
            `SELECT q.id,q.customer_id,q.data_kind,q.evidence,q.fixture_origin,c.name customer_name,r.* FROM gfl_quotes q JOIN gfl_customers c ON c.id=q.customer_id JOIN LATERAL (SELECT id revision_id,revision,version,issued_at,calculation FROM gfl_quote_revisions WHERE quote_id=q.id ORDER BY revision DESC LIMIT 1) r ON true WHERE q.data_kind=$1 AND ${visibilitySql('QUOTE','q.id','$2','$1',req.query.visibility)} ORDER BY q.created_at DESC`,
            [dataKind(),res.locals.staff.id],
          )
        ).rows.map(q => ({ ...q, evidence: quotationEvidenceView(q.evidence) })),
      ),
    ),
  );
  router.post(
    "/",
    route(async (req, res) => {
      const input = z
        .object({
          searchId: z.uuid(),
          scheduleId: z.string().min(1).max(200),
          customerId: z.uuid(),
          offerSelection: z.strictObject({
            productType: z.enum(["QUICK_QUOTES", "QUICK_QUOTES_SPOT"]),
            offerId: z.string().min(1).max(512),
          }).optional(),
        })
        .strict()
        .parse(req.body);
      res.status(201).json(await createQuote(pool, input, res.locals.staff.id));
    }),
  );
  router.get(
    "/:id",
    route(async (req, res) => {
      const q = await quote(pool, String(req.params.id));
      res.json({
        ...q,
        // The caller's own list visibility, so a deep link can open the list the record is in.
        hidden: (await pool.query(`SELECT ${visibilitySql('QUOTE','$1::uuid','$2','$3','hidden')} hidden`, [q.id, res.locals.staff.id, q.data_kind])).rows[0].hidden,
        revisions: (
          await pool.query(
            "SELECT * FROM gfl_quote_revisions WHERE quote_id=$1 ORDER BY revision DESC",
            [q.id],
          )
        ).rows,
        events: (
          await pool.query(
            "SELECT e.*,u.email actor FROM gfl_quote_events e JOIN gfl_quote_revisions r ON r.id=e.revision_id LEFT JOIN gfl_users u ON u.id=e.actor_id WHERE r.quote_id=$1 ORDER BY e.id DESC",
            [q.id],
          )
        ).rows,
      });
    }),
  );
  router.put(
    "/:id/draft",
    route(async (req, res) => {
      res.json(await transaction(pool, (db) => updateQuoteDraft(db, String(req.params.id), edit.parse(req.body), res.locals.staff.id)));
    }),
  );
  router.post(
    "/:id/revise",
    route(async (req, res) => {
      const { version } = z
        .object({ version: z.number().int().positive() })
        .strict()
        .parse(req.body);
      res.status(201).json(
        await transaction(pool, async (db) => {
          const q = await quote(db, String(req.params.id), true),
            row = (
              await db.query(
                "SELECT * FROM gfl_quote_revisions WHERE quote_id=$1 ORDER BY revision DESC LIMIT 1 FOR UPDATE",
                [q.id],
              )
            ).rows[0];
          if (!row.issued_at || row.version !== version)
            throw new ApiError(
              409,
              "Chỉ tạo phiên bản mới từ bản đã phát hành hiện tại.",
            );
          const next = (
            await db.query(
              "INSERT INTO gfl_quote_revisions(id,quote_id,revision,markup,notes,calculation,created_by) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *",
              [
                randomUUID(),
                q.id,
                row.revision + 1,
                row.markup,
                row.notes,
                row.calculation,
                res.locals.staff.id,
              ],
            )
          ).rows[0];
          await event(db, next, res.locals.staff.id, "REVISED");
          return next;
        }),
      );
    }),
  );
  router.post(
    "/:id/issue",
    route(async (req, res) => {
      const { version, revisionId } = z
        .object({ version: z.number().int().positive(), revisionId: z.uuid() })
        .strict()
        .parse(req.body);
      res.json(await transaction(pool, (db) => issueQuote(db, String(req.params.id), res.locals.staff.id, revisionId, version, currentFingerprint, "ISSUED_MANUALLY")));
    }),
  );
  router.get(
    "/:id/export/:revision",
    route(async (req, res) => {
      const q = await quote(pool, String(req.params.id));
      const r = (
        await pool.query(
          "SELECT * FROM gfl_quote_revisions WHERE quote_id=$1 AND revision=$2",
          [q.id, z.coerce.number().int().positive().parse(req.params.revision)],
        )
      ).rows[0];
      if (!r) throw new ApiError(404, "Không tìm thấy phiên bản.");
      const c = r.calculation,
        e = q.evidence;
      res.json({
        text: [
          `GFL — ${q.data_kind} · ${e.sourceMode === "LIVE" ? "Nguồn LIVE (xem hạn hiệu lực)" : "Giá DEMO — không phải giá LIVE đã xác minh"}`,
          `Báo giá ${q.id} / phiên bản ${r.revision} · ${r.issued_at ? "Đã ghi nhận phát hành thủ công" : "Bản nháp"}`,
          `Khách hàng: ${e.customerName}`,
          `${e.schedule.pol.name} → ${e.schedule.pod.name} · ${e.schedule.vesselName}`,
          formatTransshipment(e.schedule),
          `${c.quantity} cont · ${c.sellUnit} ${c.currency}/cont · Tổng ${c.total} ${c.currency}`,
          `Hạn giá nguồn: ${e.validUntil || "Chưa xác định"}`,
          // regression case: the source unit is a partial per-container subtotal, not ocean freight or all-in.
          describeSourceBasisVi(e.offer, e.equipmentType) || "",
          `Phạm vi: ${e.comparable ? "Theo các khoản giá nguồn đã lưu" : e.warning || "Giá chưa đầy đủ; không phải giá trọn gói"}`,
          r.notes,
          "Ghi nhận thủ công; hệ thống chưa gửi email hoặc xác nhận với hãng tàu.",
        ].join("\n"),
      });
    }),
  );
  return router;
}
