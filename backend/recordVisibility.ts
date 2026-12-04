import express from 'express';
import { z } from 'zod';
import type { Pool } from 'pg';
import { transaction } from './db.ts';
import { ApiError, dataKind } from './operations.ts';
import { VISIBILITY_ENTITY_TYPES, type VisibilityEntityType } from '../shared/operations.ts';

/** Identifiers/placeholders come only from the calling query, never client text. */
export function visibilitySql(type: VisibilityEntityType, record: string, user: string, kind: string, rawVisibility: unknown = 'visible') {
  const view = z.enum(['visible','hidden']).parse(rawVisibility);
  return `${view === 'hidden' ? '' : 'NOT '}EXISTS(SELECT 1 FROM gfl_record_visibility v WHERE v.user_id=${user}
    AND v.entity_type='${type}' AND v.entity_id=${record} AND v.data_kind=${kind})`;
}

/**
 * Hides/restores records in the caller's own personal list (staff form or a confirmed GFL AI
 * card). Each entity type has its own eligibility rule (e.g. only a CLOSED watch, only a
 * notification of the caller) — a record outside that rule is reported as not found, never
 * silently skipped.
 */
export async function changeRecordVisibility(
  db: Pool | import('pg').PoolClient,
  user: string,
  kind: string,
  entityType: VisibilityEntityType,
  ids: string[],
  hidden: boolean,
): Promise<{ ids: string[]; hidden: boolean }> {
  const unique = [...new Set(ids)].sort();
  const tables = { REQUEST:'gfl_rfqs', QUOTE:'gfl_quotes', SHIPMENT:'gfl_shipments', WATCH:'gfl_monitors', NOTIFICATION:'gfl_notifications', CARRIER_QUOTATION:'gfl_quotation_attempts' };
  const scope = entityType === 'WATCH'
    ? "r.data_kind=$2 AND r.merged_into IS NULL AND EXISTS(SELECT 1 FROM gfl_watch_subscriptions w WHERE w.monitor_id=r.id AND w.user_id=$3 AND w.state='CLOSED')"
    : entityType === 'NOTIFICATION'
      ? 'r.user_id=$3 AND (r.monitor_id IS NULL OR EXISTS(SELECT 1 FROM gfl_monitors m WHERE m.id=r.monitor_id AND m.data_kind=$2))'
      : entityType === 'CARRIER_QUOTATION'
        ? "r.data_kind=$2 AND r.status<>'PREPARED' AND $3::uuid IS NOT NULL"
        : 'r.data_kind=$2 AND $3::uuid IS NOT NULL';
  const found = await db.query(`SELECT r.id FROM ${tables[entityType]} r WHERE r.id=ANY($1::uuid[]) AND ${scope} FOR SHARE OF r`, [unique, kind, user]);
  if (found.rows.length !== unique.length) throw new ApiError(404, 'Không tìm thấy mục phù hợp. Chỉ ẩn mục theo dõi đã đóng hoặc thông báo của bạn.');
  if (hidden) await db.query(`INSERT INTO gfl_record_visibility(user_id,entity_type,entity_id,data_kind)
    SELECT $1,$2,x,$4 FROM unnest($3::uuid[]) x ON CONFLICT DO NOTHING`, [user, entityType, unique, kind]);
  else await db.query('DELETE FROM gfl_record_visibility WHERE user_id=$1 AND entity_type=$2 AND entity_id=ANY($3::uuid[]) AND data_kind=$4', [user, entityType, unique, kind]);
  return { ids: unique, hidden };
}

export function recordVisibilityRouter(pool: Pool) {
  const router = express.Router();
  router.post('/visibility', (req, res, next) => {
    void (async () => {
      const input = z.object({ entityType:z.enum(VISIBILITY_ENTITY_TYPES), ids:z.array(z.uuid()).min(1).max(100), hidden:z.boolean() }).strict().parse(req.body);
      res.json(await transaction(pool, (db) => changeRecordVisibility(db, res.locals.staff.id, dataKind(), input.entityType, input.ids, input.hidden)));
    })().catch(next);
  });
  return router;
}
