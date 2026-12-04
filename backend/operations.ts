import { PRICES_ALLOWED_DG_IMO_CLASSES } from '../shared/carrierCore.ts';
import { visibilitySql } from './recordVisibility.ts';
import { demoTimelineExtracted, isUntouchedSeededRequest } from "./carriers/demoPlannerData.ts";
import express from "express";
import { randomUUID } from "node:crypto";
import { loadAiFileSources, pinAiFiles } from './aiAttachments.ts';
import { isDeepStrictEqual } from 'node:util';
import { z } from "zod";
import type { Pool, PoolClient } from "pg";
import { transaction } from "./db.ts";
import {
  confirmationKeys,
  resetChangedConfirmations,
  confirmationsForDraft,
  rfqReviewErrors,
  requiredRfqConfirmations,
  type Customer,
  type Contact,
  type OperationalRequest,
  type RequestInput,
} from "../shared/operations.ts";
import {
  customerInput,
  contactInput,
  requestInput,
  retainCurrentEmailEvidence,
} from "./operationsSchema.ts";
import { describeRouteProblem, isWellFormedUnlocode } from "../shared/ports.ts";

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public code = "INVALID_INPUT",
  ) {
    super(message);
  }
}
export const dataKind = () => {
  const kind = process.env.GFL_DATA_MODE || "TEST";
  if (kind !== "TEST" && kind !== "LIVE")
    throw new Error("GFL_DATA_MODE must be TEST or LIVE");
  return kind;
};
export interface CustomerRow {
  id: string;
  name: string;
  notes: string;
  version: number;
  data_kind: "TEST" | "LIVE";
  fixture_origin: string | null;
}
export interface ContactRow {
  id: string;
  customer_id: string;
  name: string;
  email: string;
}
export interface RequestRow {
  id: string;
  customer_id: string | null;
  contact_id: string | null;
  subject: string;
  original_text: string;
  attachment_ids?:string[];
  status: OperationalRequest["status"];
  extracted: RequestInput["extracted"];
  confirmations: OperationalRequest["confirmations"];
  version: number;
  data_kind: "TEST" | "LIVE";
  fixture_origin: string | null;
  updated_by?: string | null;
  created_at: Date;
  updated_at: Date;
  customer_name: string | null;
  sender_name?: string;
  sender_email?: string;
}
const customerDto = (r: CustomerRow): Customer => ({
  id: r.id,
  name: r.name,
  notes: r.notes,
  version: r.version,
  dataKind: r.data_kind,
  fixtureOrigin: r.fixture_origin,
});
const contactDto = (r: ContactRow): Contact => ({
  id: r.id,
  customerId: r.customer_id,
  name: r.name,
  email: r.email,
});
/** Seeded TEST RFQs not yet saved by staff are shown on the MOCK demo timeline (read view). */
function viewOf(r: RequestRow): Pick<RequestRow, "extracted"> & { demoShiftDays?: number } {
  if (!isUntouchedSeededRequest(r)) return { extracted: r.extracted };
  const { extracted, shiftDays } = demoTimelineExtracted(r.extracted);
  return shiftDays ? { extracted, demoShiftDays: shiftDays } : { extracted: r.extracted };
}
export const requestDto = (r: RequestRow): OperationalRequest => ({
  id: r.id,
  customerId: r.customer_id,
  contactId: r.contact_id,
  referenceCode:
    r.fixture_origin?.split(":").at(-1) || `RFQ-${r.id.slice(0, 8)}`,
  companyName: r.customer_name || "",
  senderName: r.sender_name || "",
  senderEmail: r.sender_email || "",
  receivedAt: r.created_at.toISOString(),
  subject: r.subject,
  emailBody: r.original_text,
  attachmentIds: r.attachment_ids || [],
  status: r.status,
  ...viewOf(r),
  confirmations: r.confirmations,
  highlights: [],
  isCustom: true,
  version: r.version,
  dataKind: r.data_kind,
  fixtureOrigin: r.fixture_origin,
  updatedAt: r.updated_at.toISOString(),
});
const requestSelect = `SELECT r.*, c.name customer_name, p.name sender_name, p.email sender_email FROM gfl_rfqs r LEFT JOIN gfl_customers c ON c.id=r.customer_id LEFT JOIN gfl_contacts p ON p.id=r.contact_id`;
export async function recordHistory(
  db: PoolClient,
  type: string,
  row: { id: string; version?: number },
  actor: string | null,
) {
  await db.query(
    "INSERT INTO gfl_history(entity_id,entity_type,actor_id,version,snapshot) VALUES($1,$2,$3,$4,$5)",
    [row.id, type, actor, row.version || 1, row],
  );
}
async function relations(db: PoolClient, input: RequestInput, kind: string) {
  if (!input.customerId) {
    // Not assigned yet: no contact, and no customer name carried in the extracted fields.
    if (input.contactId) throw new ApiError(422, "Chọn khách hàng trước khi chọn liên hệ.");
    if (/^(Not provided|Chưa cung cấp)$/i.test(input.extracted.customerName || "")) input.extracted.customerName = "";
    return;
  }
  const customer = (
    await db.query(
      "SELECT id,name FROM gfl_customers WHERE id=$1 AND data_kind=$2 FOR KEY SHARE",
      [input.customerId, kind],
    )
  ).rows[0];
  if (!customer) throw new ApiError(422, "Khách hàng không hợp lệ.");
  input.extracted.customerName = customer.name;
  if (
    input.contactId &&
    !(
      await db.query(
        "SELECT id FROM gfl_contacts WHERE id=$1 AND customer_id=$2 AND data_kind=$3",
        [input.contactId, input.customerId, kind],
      )
    ).rowCount
  )
    throw new ApiError(422, "Liên hệ không thuộc khách hàng này.");
}
async function requestFiles(db: PoolClient, input: RequestInput, actorId: string, rfqId?: string) {
  const files = await loadAiFileSources(db, input.attachmentIds, { id: actorId, kind: dataKind() }, rfqId);
  input.attachmentIds = files.map(file => file.id);
  const sources = input.extracted.analysis?.sources;
  const needsSnapshot = sources?.some(source => source.text &&
    files.some(file => file.id === source.id && file.sha256 === source.sha256 && file.extractedText !== source.text));
  // A saved RFQ's source evidence is independent of later OCR of the same immutable bytes.
  // The same ID/kind lookup covers CREATE retries; the existing INSERT ownership check still applies.
  const priorSources = needsSnapshot && rfqId
    ? (await db.query("SELECT extracted->'analysis'->'sources' sources FROM gfl_rfqs WHERE id=$1 AND data_kind=$2", [rfqId, dataKind()])).rows[0]?.sources || []
    : [];
  const invalid = sources?.some(source => {
    const file = files.find(file => file.id === source.id && file.sha256 === source.sha256);
    if (!file) return true;
    if (!source.text || file.extractedText === source.text) return false;
    return !priorSources.some((saved: { id: string; sha256: string; text: string }) =>
      saved.id === source.id && saved.sha256 === source.sha256 && saved.text === source.text);
  });
  if (invalid) delete input.extracted.analysis;
  await pinAiFiles(db, input.attachmentIds);
}
const conflict = () =>
  new ApiError(409, "Dữ liệu đã được cập nhật. Tải lại bản mới trước khi sửa.", "CONFLICT");
/**
 * Saves a new request (staff form or a confirmed GFL AI card). Idempotent for the same
 * id, author and payload; the customer may be assigned later.
 */
export async function createRequest(
  db: PoolClient,
  input: RequestInput,
  actorId: string,
  id: string,
  reviewed?: boolean,
): Promise<OperationalRequest> {
  await relations(db, input, dataKind());
  await requestFiles(db,input,actorId,id);
  const confirmations = validateConfirmations(input, undefined, reviewed);
  // Concurrent retries can collide on either id or the composite (id,data_kind)
  // unique key. Resolve both before checking ownership and the exact payload.
  const row = (
    await db.query(
      "INSERT INTO gfl_rfqs(id,customer_id,contact_id,subject,original_text,status,extracted,confirmations,data_kind,created_by,updated_by,attachment_ids) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10,$11) ON CONFLICT DO NOTHING RETURNING *",
      [
        id,
        input.customerId,
        input.contactId,
        input.subject,
        input.emailBody,
        input.status,
        input.extracted,
        confirmations,
        dataKind(),
        actorId,
        input.attachmentIds,
      ],
    )
  ).rows[0];
  if (row) await recordHistory(db, "rfq", row, actorId);
  else {
    // A lost create response can be retried with this draft's stable UUID.
    // Never reuse another staff member's record or overwrite changed data.
    const prior = (await db.query(
      'SELECT * FROM gfl_rfqs WHERE id=$1 AND data_kind=$2 AND created_by=$3 FOR UPDATE',
      [id,dataKind(),actorId],
    )).rows[0];
    if (!prior || prior.version !== 1 || !isDeepStrictEqual({
      customerId:prior.customer_id,
      contactId:prior.contact_id,
      subject:prior.subject,
      emailBody:prior.original_text,
      attachmentIds:prior.attachment_ids || [],
      status:prior.status,
      extracted:prior.extracted,
      confirmations:prior.confirmations,
    }, {...input,confirmations})) throw conflict();
  }
  return requestDto((await db.query<RequestRow>(`${requestSelect} WHERE r.id=$1`, [id])).rows[0]);
}

/**
 * Saves an edit to an existing request (staff form or a confirmed GFL AI card). `version`
 * is optimistic concurrency, same as a staff save; a stale version is refused.
 */
export async function updateRequest(
  db: PoolClient,
  input: RequestInput,
  actorId: string,
  id: string,
  version: number,
  reviewed?: boolean,
): Promise<OperationalRequest> {
  const previous = (
    await db.query<RequestRow>("SELECT * FROM gfl_rfqs WHERE id=$1 AND data_kind=$2 FOR UPDATE", [id, dataKind()])
  ).rows[0];
  if (!previous || previous.version !== version) throw conflict();
  await relations(db, input, dataKind());
  input.attachmentIds ??= previous.attachment_ids || [];
  await requestFiles(db, input, actorId, id);
  // Staff edited what they saw: compare against the same (demo timeline) view.
  const seen = { ...previous, ...viewOf(previous) };
  const row = (
    await db.query(
      "UPDATE gfl_rfqs SET customer_id=$1,contact_id=$2,subject=$3,original_text=$4,status=$5,extracted=$6,confirmations=$7,version=version+1,updated_by=$8,updated_at=now(),attachment_ids=$10 WHERE id=$9 RETURNING *",
      [
        input.customerId,
        input.contactId,
        input.subject,
        input.emailBody,
        input.status,
        input.extracted,
        validateConfirmations(input, seen, reviewed),
        actorId,
        id,
        input.attachmentIds,
      ],
    )
  ).rows[0];
  await recordHistory(db, "rfq", row, actorId);
  return requestDto((await db.query<RequestRow>(`${requestSelect} WHERE r.id=$1`, [id])).rows[0]);
}

/** Creates a customer (staff form or a confirmed GFL AI card). Caller owns the transaction. */
export async function createCustomer(db: PoolClient, input: { name: string; notes: string }, actorId: string): Promise<CustomerRow> {
  const r = (
    await db.query<CustomerRow>(
      "INSERT INTO gfl_customers(id,name,notes,data_kind,created_by,updated_by) VALUES($1,$2,$3,$4,$5,$5) RETURNING *",
      [randomUUID(), input.name, input.notes, dataKind(), actorId],
    )
  ).rows[0];
  await recordHistory(db, "customer", r, actorId);
  return r;
}
/** Edits a customer (staff form or a confirmed GFL AI card). `version` is optimistic concurrency. */
export async function updateCustomer(
  db: PoolClient,
  input: { name: string; notes: string },
  actorId: string,
  id: string,
  version: number,
): Promise<CustomerRow> {
  const r = (
    await db.query<CustomerRow>(
      "UPDATE gfl_customers SET name=$1,notes=$2,version=version+1,updated_by=$3,updated_at=now() WHERE id=$4 AND version=$5 AND data_kind=$6 RETURNING *",
      [input.name, input.notes, actorId, id, version, dataKind()],
    )
  ).rows[0];
  if (!r) throw conflict();
  await recordHistory(db, "customer", r, actorId);
  return r;
}
/** Adds a contact to a customer (staff form or a confirmed GFL AI card). */
export async function createContact(db: PoolClient, input: { name: string; email: string }, actorId: string, customerId: string): Promise<ContactRow> {
  if (!(await db.query("SELECT id FROM gfl_customers WHERE id=$1 AND data_kind=$2", [customerId, dataKind()])).rowCount)
    throw new ApiError(422, "Khách hàng không hợp lệ.");
  const r = (
    await db.query<ContactRow>(
      "INSERT INTO gfl_contacts(id,customer_id,name,email,data_kind) VALUES($1,$2,$3,$4,$5) RETURNING *",
      [randomUUID(), customerId, input.name, input.email, dataKind()],
    )
  ).rows[0];
  await recordHistory(db, "contact", r, actorId);
  return r;
}

export function validateConfirmations(
  input: RequestInput,
  previous?: RequestRow,
  reviewed?: boolean,
): RequestInput["confirmations"] {
  retainCurrentEmailEvidence(input);
  // Explicit review attests these exact submitted values in the same versioned write.
  // Explicit drafts may only retain/revoke existing flags. Omitted mode preserves
  // the older per-field confirmation API for existing clients.
  if (reviewed && (
    input.status !== 'SAVED' ||
    Object.keys(rfqReviewErrors(input.extracted)).length ||
    !requiredRfqConfirmations(input.extracted).every(k => input.confirmations[k])
  ))
    throw new ApiError(422, 'Rà soát và bổ sung các thông tin bắt buộc trước khi mở Planner.');
  const confirmed = reviewed === false
    ? confirmationsForDraft(previous ? {
        customerId:previous.customer_id,
        emailBody:previous.original_text,
        attachmentIds:previous.attachment_ids || [],
        extracted:previous.extracted,
        confirmations:previous.confirmations,
      } : undefined, input)
    : previous && !reviewed
    ? resetChangedConfirmations(
        input.confirmations,
        previous.extracted,
        input.extracted,
        input.emailBody !== previous.original_text ||
          input.customerId !== previous.customer_id ||
          JSON.stringify(input.attachmentIds||[]) !== JSON.stringify(previous.attachment_ids||[]),
      )
    : { ...input.confirmations };
  for (const key of confirmationKeys) {
    if (!confirmed[key]) continue;
    const field = input.extracted[key];
    if (!field?.trim() || /^(Not provided|Chưa cung cấp)$/i.test(field))
      throw new ApiError(422, "Không thể xác nhận thông tin còn thiếu.");
    // Directory membership is not required: a well-formed code outside the demo
    // directory stays "unverified" (see shared/ports.ts), never silently rejected.
    if (
      ["originLocode", "destinationLocode"].includes(key) &&
      !isWellFormedUnlocode(field)
    )
      throw new ApiError(422, "Cảng không hợp lệ (cần mã UN/LOCODE 5 ký tự).");
    if (
      key === "quantity" &&
      (!/^\d+$/.test(field) || Number(field) < 1 || Number(field) > 20)
    )
      throw new ApiError(422, "Số lượng container không hợp lệ (1–20).");
    if (
      key === "cargoWeightKg" &&
      (!Number.isFinite(Number(field)) || Number(field) <= 0)
    )
      throw new ApiError(422, "Trọng lượng không hợp lệ.");
    if (key === "isHazardous" && !["YES", "NO"].includes(field))
      throw new ApiError(422, "Cần xác định hàng nguy hiểm hay không.");
    if (
      key === "imoClass" &&
      ![
        ...PRICES_ALLOWED_DG_IMO_CLASSES,
        "1",
        "1.1",
        "1.2",
        "1.3",
        "1.4",
        "1.5",
        "1.6",
        "6.2",
        "7",
      ].includes(field)
    )
      throw new ApiError(422, "Lớp IMO không hợp lệ.");
    if (key === "unNumber" && !/^\d{4}$/.test(field))
      throw new ApiError(422, "Số UN cần đúng 4 chữ số.");
    if (
      ["imoClass", "unNumber"].includes(key) &&
      input.extracted.isHazardous !== "YES"
    )
      throw new ApiError(
        422,
        "Cần xác nhận trạng thái hàng nguy hiểm trước IMO/UN.",
      );
    if (
      key === "isHazardous" &&
      field === "NO" &&
      (input.extracted.imoClass || input.extracted.unNumber)
    )
      throw new ApiError(
        422,
        "Thông tin hàng thường và IMO/UN đang mâu thuẫn.",
      );
    if (key === "equipment" && !["20GP", "40GP", "40HC"].includes(field))
      throw new ApiError(422, "Loại container không hợp lệ.");
    if (["cargoReadyDate", "etdFrom", "etdTo", "latestEta"].includes(key)) {
      const date = new Date(field);
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(field) ||
        !Number.isFinite(date.getTime()) ||
        date.toISOString().slice(0, 10) !== field
      )
        throw new ApiError(422, "Ngày xác nhận không hợp lệ.");
    }
  }
  // Legacy callers may still explicitly confirm individual fields. A claimed
  // self-route must fail, rather than silently turning that operation into a draft.
  const routeConfirmed = reviewed === undefined ? input.confirmations : confirmed;
  if (
    (routeConfirmed.originLocode || routeConfirmed.destinationLocode) &&
    describeRouteProblem(
      input.extracted.originLocode,
      input.extracted.destinationLocode,
    )
  )
    throw new ApiError(422, "Cảng đi và cảng đến không được trùng nhau.");
  return confirmed;
}
export function operationalRouter(pool: Pool) {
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
  const uuid = (id: unknown) => z.uuid().parse(id);

  router.get(
    "/customers",
    route(async (_req, res) =>
      res.json(
        (
          await pool.query<CustomerRow>(
            "SELECT * FROM gfl_customers WHERE data_kind=$1 ORDER BY name,id",
            [dataKind()],
          )
        ).rows.map(customerDto),
      ),
    ),
  );
  router.post(
    "/customers",
    route(async (req, res) => {
      const input = customerInput.parse(req.body);
      res.status(201).json(customerDto(await transaction(pool, (db) => createCustomer(db, input, res.locals.staff.id))));
    }),
  );
  router.put(
    "/customers/:id",
    route(async (req, res) => {
      const { version, ...input } = customerInput
        .extend({ version: z.number().int().positive() })
        .parse(req.body);
      res.json(customerDto(await transaction(pool, (db) => updateCustomer(db, input, res.locals.staff.id, uuid(req.params.id), version))));
    }),
  );
  router.get(
    "/customers/:id/contacts",
    route(async (req, res) =>
      res.json(
        (
          await pool.query<ContactRow>(
            "SELECT * FROM gfl_contacts WHERE customer_id=$1 AND data_kind=$2 ORDER BY name,id",
            [uuid(req.params.id), dataKind()],
          )
        ).rows.map(contactDto),
      ),
    ),
  );
  router.post(
    "/customers/:id/contacts",
    route(async (req, res) => {
      const input = contactInput.parse(req.body), customerId = uuid(req.params.id);
      res.status(201).json(contactDto(await transaction(pool, (db) => createContact(db, input, res.locals.staff.id, customerId))));
    }),
  );
  router.get(
    "/requests",
    route(async (req, res) =>
      res.json(
        (
          await pool.query<RequestRow>(
            `${requestSelect} WHERE r.data_kind=$1 AND ${visibilitySql('REQUEST','r.id','$2','$1',req.query.visibility)} ORDER BY r.updated_at DESC,r.id`,
            [dataKind(), res.locals.staff.id],
          )
        ).rows.map(requestDto),
      ),
    ),
  );
  router.get(
    "/requests/:id/history",
    route(async (req, res) => {
      const id = uuid(req.params.id);
      if (
        !(
          await pool.query(
            "SELECT id FROM gfl_rfqs WHERE id=$1 AND data_kind=$2",
            [id, dataKind()],
          )
        ).rowCount
      )
        throw new ApiError(404, "Không tìm thấy yêu cầu.");
      res.json(
        (
          await pool.query(
            "SELECT h.version,h.snapshot,h.occurred_at,u.email actor FROM gfl_history h LEFT JOIN gfl_users u ON u.id=h.actor_id WHERE entity_type='rfq' AND entity_id=$1 ORDER BY version DESC",
            [id],
          )
        ).rows,
      );
    }),
  );
  router.post(
    "/requests",
    route(async (req, res) => {
      const { id: draftId, reviewed, ...input } = requestInput
          .extend({id:z.uuid().optional(), reviewed:z.boolean().optional()})
          .parse(req.body),
        id = draftId || randomUUID();
      const saved = await transaction(pool, (db) => createRequest(db, input, res.locals.staff.id, id, reviewed));
      res.status(201).json(saved);
    }),
  );
  router.put(
    "/requests/:id",
    route(async (req, res) => {
      const { version, reviewed, ...input } = requestInput
          .extend({ version: z.number().int().positive(), reviewed: z.boolean().optional() })
          .parse(req.body),
        id = uuid(req.params.id);
      res.json(await transaction(pool, (db) => updateRequest(db, input, res.locals.staff.id, id, version, reviewed)));
    }),
  );
  return router;
}
