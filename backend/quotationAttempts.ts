/**
 * Durable ledger for carrier quotation creation (`POST /quotations`).
 *
 * Flow: prepare → PREPARED (staff reviews exactly what will be sent) → confirm claims the row
 * atomically (single use) → carrier call → CREATED | UNKNOWN | REJECTED.
 * Staff may repeat a quotation for the same offer after a new review; earlier CREATED / UNKNOWN
 * attempts are returned as a warning (a repeat can create a second quotation and PDF e-mail).
 * Nothing is ever retried automatically.
 */
import type { Pool, PoolClient } from "pg";
import { randomUUID } from "node:crypto";
import type {
  NormalizedQuotationPreview,
  NormalizedQuotationResult,
  QuotationAttemptView,
} from "../shared/types.ts";
import type { NormalizedQuotationCreateRequest } from "../shared/carrierCore.ts";

export type QuotationAttemptStatus =
  "PREPARED" | "IN_PROGRESS" | "CREATED" | "UNKNOWN" | "REJECTED";

/** Confirmation stays valid for ten minutes; after that the review must be repeated. */
export const QUOTATION_CONFIRMATION_TTL_MS = 10 * 60_000;
/** An IN_PROGRESS row older than this is treated as uncertain (the carrier call can no longer be running). */
export const QUOTATION_IN_PROGRESS_STALE_MS = 2 * 60_000;

export type { QuotationAttemptView };

export interface QuotationRequestRecord {
  request: Omit<NormalizedQuotationCreateRequest, "userConfirmed">;
  preview: NormalizedQuotationPreview;
}

type Db = Pool | PoolClient;
export type DataKind = "TEST" | "LIVE";

interface AttemptRow {
  id: string;
  status: QuotationAttemptStatus;
  acknowledgement: NormalizedQuotationResult | null;
  claimed_at: Date | null;
  created_at: Date;
}

/** Earlier attempts for the same offer (newest first): shown as a warning, never as a block. */
export async function previousAttempts(
  db: Db,
  kind: DataKind,
  carrierCode: string,
  offerKey: string,
  mode: "MOCK" | "LIVE",
): Promise<QuotationAttemptView[]> {
  const rows = (
    await db.query<AttemptRow>(
      `SELECT id,status,acknowledgement,claimed_at,created_at FROM gfl_quotation_attempts
       WHERE data_kind=$1 AND carrier_code=$2 AND offer_key=$3 AND source_mode=$4 AND status IN ('IN_PROGRESS','UNKNOWN','CREATED')
       ORDER BY COALESCE(claimed_at,created_at) DESC LIMIT 5`,
      [kind, carrierCode, offerKey, mode],
    )
  ).rows;
  return rows.map((row) => {
    const at = new Date(row.claimed_at ?? row.created_at);
    // An IN_PROGRESS row older than the stale window can no longer be running: its outcome is unknown.
    const stale =
      row.status === "IN_PROGRESS" &&
      Date.now() - at.getTime() > QUOTATION_IN_PROGRESS_STALE_MS;
    return {
      status: stale
        ? "UNKNOWN"
        : (row.status as QuotationAttemptView["status"]),
      quotation: row.acknowledgement ?? undefined,
      requestedAt: at.toISOString(),
    };
  });
}

export async function createPreparedAttempt(
  db: Db,
  input: {
    kind: DataKind;
    mode: "MOCK" | "LIVE";
    staffId: string;
    record: QuotationRequestRecord;
  },
): Promise<{ id: string; expiresAt: string }> {
  const id = randomUUID();
  const expiresAt = new Date(Date.now() + QUOTATION_CONFIRMATION_TTL_MS);
  await db.query(
    `INSERT INTO gfl_quotation_attempts(id,data_kind,source_mode,carrier_code,offer_key,requested_by,status,request,preview,expires_at)
     VALUES($1,$2,$3,$4,$5,$6,'PREPARED',$7,$8,$9)`,
    [
      id,
      input.kind,
      input.mode,
      input.record.preview.carrierCode,
      input.record.preview.offerId,
      input.staffId,
      JSON.stringify(input.record.request),
      JSON.stringify(input.record.preview),
      expiresAt,
    ],
  );
  return { id, expiresAt: expiresAt.toISOString() };
}

export type ClaimResult =
  | {
      ok: true;
      record: QuotationRequestRecord;
      offerKey: string;
      mode: "MOCK" | "LIVE";
    }
  | { ok: false; reason: "NOT_FOUND" | "EXPIRED_OR_USED" };

/** Consumes a confirmation exactly once: the UPDATE is the single-use gate (double click, two tabs). */
export async function claimConfirmation(
  db: Db,
  input: { id: string; staffId: string; kind: DataKind },
): Promise<ClaimResult> {
  const row = (
    await db.query(
      `UPDATE gfl_quotation_attempts SET status='IN_PROGRESS', claimed_at=clock_timestamp()
       WHERE id=$1 AND requested_by=$2 AND data_kind=$3 AND status='PREPARED' AND expires_at>clock_timestamp()
       RETURNING request,preview,offer_key,source_mode`,
      [input.id, input.staffId, input.kind],
    )
  ).rows[0];
  if (row)
    return {
      ok: true,
      record: { request: row.request, preview: row.preview },
      offerKey: row.offer_key,
      mode: row.source_mode,
    };
  const exists = (
    await db.query(
      "SELECT 1 FROM gfl_quotation_attempts WHERE id=$1 AND requested_by=$2 AND data_kind=$3",
      [input.id, input.staffId, input.kind],
    )
  ).rows[0];
  return { ok: false, reason: exists ? "EXPIRED_OR_USED" : "NOT_FOUND" };
}

export async function completeAttempt(
  db: Db,
  id: string,
  outcome:
    | { status: "CREATED"; quotation: NormalizedQuotationResult }
    | {
        status: "UNKNOWN" | "REJECTED";
        errorCode?: string;
        acknowledgement?: NormalizedQuotationResult;
      },
): Promise<void> {
  const acknowledgement =
    outcome.status === "CREATED" ? outcome.quotation : outcome.acknowledgement;
  await db.query(
    `UPDATE gfl_quotation_attempts SET status=$2, completed_at=clock_timestamp(),
       quotation_number=$3, acknowledgement=$4, error_code=$5
     WHERE id=$1 AND status='IN_PROGRESS'`,
    [
      id,
      outcome.status,
      acknowledgement?.quotationNumber ?? null,
      acknowledgement ? JSON.stringify(acknowledgement) : null,
      outcome.status === "CREATED" ? null : (outcome.errorCode ?? null),
    ],
  );
}

/** Business history reads never reserve a confirmation, touch quota or call a carrier. */
export async function savedCarrierQuotations(
  db: Db,
  kind: DataKind,
  input: {
    offerId?: string;
    quoteId?: string;
    mode?: "MOCK" | "LIVE";
    id?: string;
    before?: string;
    /** Only the list screen passes this: duplicate warnings and deep links must still see deleted rows. */
    visibility?: "visible" | "hidden";
    userId?: string;
  } = {},
): Promise<{
  items: import("../shared/types.ts").SavedCarrierQuotation[];
  next: string | null;
}> {
  let offerKey = input.offerId;
  let mode = input.mode;
  if (input.quoteId) {
    const quote = (
      await db.query(
        "SELECT evidence FROM gfl_quotes WHERE id=$1 AND data_kind=$2",
        [input.quoteId, kind],
      )
    ).rows[0];
    if (!quote) return { items: [], next: null };
    offerKey =
      quote.evidence.offer?.carrierOfferRequestReference ||
      quote.evidence.offer?.id;
    mode = quote.evidence.sourceMode;
    // A legacy customer quote without an offer reference cannot match unrelated history.
    if (!offerKey) return { items: [], next: null };
  }
  const rows = (
    await db.query(
      `SELECT a.id,a.status,a.preview,a.acknowledgement,a.source_mode,a.claimed_at,a.created_at
    FROM gfl_quotation_attempts a WHERE a.data_kind=$1 AND a.carrier_code='HLCU' AND a.status<>'PREPARED'
    AND ($1='LIVE' OR a.source_mode='MOCK')
    AND ($2::text IS NULL OR a.offer_key=$2) AND ($3::text IS NULL OR a.source_mode=$3)
    AND ($4::uuid IS NULL OR a.id=$4)
    AND ($5::uuid IS NULL OR (a.created_at,a.id)<(SELECT created_at,id FROM gfl_quotation_attempts WHERE id=$5 AND data_kind=$1))
    AND ($6::text IS NULL OR $7::uuid IS NULL OR ($6='hidden') = EXISTS(SELECT 1 FROM gfl_record_visibility v WHERE v.user_id=$7
      AND v.entity_type='CARRIER_QUOTATION' AND v.entity_id=a.id AND v.data_kind=$1))
    ORDER BY a.created_at DESC,a.id DESC LIMIT 31`,
      [
        kind,
        offerKey || null,
        mode || null,
        input.id || null,
        input.before || null,
        input.visibility || null,
        input.userId || null,
      ],
    )
  ).rows;
  return {
    items: rows.slice(0, 30).map((row) => {
      const {
        customerIdentifier: _account,
        offerFingerprint: _fingerprint,
        ...preview
      } = row.preview;
      const {
        customerIdentifier: _identity,
        locationHeader: _location,
        expiresHeader: _expires,
        ...quotation
      } = row.acknowledgement || {};
      const at = new Date(row.claimed_at || row.created_at);
      return {
        id: row.id,
        status:
          row.status === "IN_PROGRESS" &&
          Date.now() - at.getTime() > QUOTATION_IN_PROGRESS_STALE_MS
            ? "UNKNOWN"
            : row.status,
        sourceMode: row.source_mode,
        requestedAt: at.toISOString(),
        preview,
        quotation: row.acknowledgement ? quotation : undefined,
      };
    }),
    next: rows.length > 30 ? rows[29].id : null,
  };
}
