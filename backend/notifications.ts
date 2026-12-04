import express from "express";
import { visibilitySql } from './recordVisibility.ts';
import { z } from "zod";
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { ApiError, dataKind } from "./operations.ts";
import { resolveWatchSettings, resolvePushPreferences, type WatchSettings } from "../shared/watchSettings.ts";
import { pushConfig, pushDeviceSchema, pushPreferencesSchema } from './webPush.ts';
import { transaction } from './db.ts';
import type { WatchFacet } from "../shared/watchEvaluators.ts";

/**
 * In-app notifications are persisted per user. The alert engine writes them (never the browser),
 * so they exist whether or not anyone has GFL open. Idempotent per (user, dedupe key).
 */
export interface NotificationDraft {
  type: string;
  severity: "info" | "warning" | "critical";
  title: string;
  body: string;
  /** Stable text for this occurrence; the monitor id is added so two watches never collide. */
  dedupeKey: string;
  data?: Record<string, unknown>;
  alertId?: string | null;
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

export async function notifyUser(
  db: PoolClient,
  userId: string,
  monitorId: string,
  draft: NotificationDraft,
): Promise<boolean> {
  const inserted = await db.query(
    `WITH inserted AS (
       INSERT INTO gfl_notifications(id,user_id,monitor_id,alert_id,type,severity,title,body,deep_link,dedupe_key,data)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT(user_id,dedupe_key) DO NOTHING RETURNING id,user_id,monitor_id
     ), queued AS (
       INSERT INTO gfl_push_outbox(id,notification_id,device_id,device_version,data_kind)
       SELECT gen_random_uuid(),n.id,s.id,s.version,m.data_kind FROM inserted n
       JOIN gfl_monitors m ON m.id=n.monitor_id
       JOIN gfl_push_subscriptions s ON s.user_id=n.user_id AND s.data_kind=m.data_kind AND s.revoked_at IS NULL
       ON CONFLICT(notification_id,device_id) DO NOTHING
     ) SELECT id FROM inserted`,
    [
      randomUUID(),
      userId,
      monitorId,
      draft.alertId ?? null,
      draft.type,
      draft.severity,
      clip(draft.title, 200),
      clip(draft.body, 1000),
      `#monitor=${monitorId}`,
      clip(`${monitorId}:${draft.dedupeKey}`, 300),
      draft.data ?? {},
    ],
  );
  return (inserted.rowCount ?? 0) > 0;
}

/**
 * One notification per ACTIVE subscriber who wants this facet (`null` = always) and passes the
 * optional per-user filter. Paused or unwatched users receive nothing.
 */
export async function notifySubscribers(
  db: PoolClient,
  monitorId: string,
  facet: WatchFacet | null,
  draft: NotificationDraft,
  userFilter?: (settings: WatchSettings, userId: string) => boolean,
): Promise<number> {
  const subs = (
    await db.query("SELECT user_id,settings FROM gfl_watch_subscriptions WHERE monitor_id=$1 AND state='ACTIVE'", [monitorId])
  ).rows;
  let written = 0;
  for (const s of subs) {
    const settings = resolveWatchSettings(s.settings);
    if (facet && !settings.alerts[facet]) continue;
    if (userFilter && !userFilter(settings, s.user_id)) continue;
    if (await notifyUser(db, s.user_id, monitorId, draft)) written++;
  }
  return written;
}

const listQuery = z
  .object({
    filter: z.enum(["all", "unread"]).default("all"),
    visibility: z.enum(['visible','hidden']).default('visible'),
    type: z.string().regex(/^[A-Z_]{2,60}$/).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(30),
    offset: z.coerce.number().int().min(0).max(100000).default(0),
  })
  .strict();

/** A user's own notifications only; nobody can list, read or mark another user's. */
export function notificationsRouter(pool: Pool) {
  const router = express.Router();
  const route =
    (fn: (req: express.Request, res: express.Response) => Promise<unknown>): express.RequestHandler =>
    (req, res, next) => {
      fn(req, res).catch(next);
    };
  const uid = (res: express.Response): string => res.locals.staff.id;
  // Notifications of the other data mode (TEST vs LIVE) are not shown.
  const scope = "(n.monitor_id IS NULL OR m.data_kind=$2)";
  const from = "FROM gfl_notifications n LEFT JOIN gfl_monitors m ON m.id=n.monitor_id";
  const unread = async (userId: string) =>
    (await pool.query(`SELECT count(*)::int n ${from} WHERE n.user_id=$1 AND ${scope} AND n.read_at IS NULL AND ${visibilitySql('NOTIFICATION','n.id','$1','$2')}`, [userId, dataKind()])).rows[0].n as number;

  router.get('/notifications/push', route(async (_req, res) => {
    const config = pushConfig();
    const prefs = (await pool.query('SELECT prefs FROM gfl_notification_prefs WHERE user_id=$1', [uid(res)])).rows[0]?.prefs;
    const devices = (await pool.query(`SELECT id,label,created_at,updated_at,revoked_at FROM gfl_push_subscriptions
      WHERE user_id=$1 AND data_kind=$2 AND revoked_at IS NULL ORDER BY updated_at DESC`, [uid(res), dataKind()])).rows;
    res.set('Cache-Control','no-store').json({ configured: Boolean(config), publicKey: config?.publicKey,
      preferences: resolvePushPreferences(prefs), devices });
  }));
  router.put('/notifications/push/preferences', route(async (req, res) => {
    const prefs = pushPreferencesSchema.parse(req.body);
    await pool.query(`INSERT INTO gfl_notification_prefs(user_id,prefs) VALUES($1,$2)
      ON CONFLICT(user_id) DO UPDATE SET prefs=excluded.prefs,updated_at=now()`, [uid(res), prefs]);
    res.json({ preferences: prefs });
  }));
  router.post('/notifications/push/devices', route(async (req, res) => {
    if (!pushConfig()) throw new ApiError(503, 'Thông báo đẩy chưa được bật trên máy chủ.');
    const d = pushDeviceSchema.parse(req.body);
    const row = await transaction(pool, async db => {
      // Bound fan-out, including concurrent registrations. No monitor locks are involved.
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended('push:' || $1,0))", [uid(res)]);
      const count = (await db.query(`SELECT count(*)::int n FROM gfl_push_subscriptions
        WHERE user_id=$1 AND revoked_at IS NULL AND endpoint<>$2`, [uid(res),d.endpoint])).rows[0].n;
      if (count >= 20) throw new ApiError(409, 'Tối đa 20 thiết bị. Hãy thu hồi thiết bị không còn dùng.');
      return (await db.query(`INSERT INTO gfl_push_subscriptions(id,user_id,endpoint,keys,label,data_kind)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(endpoint) DO UPDATE SET keys=excluded.keys,label=excluded.label,
      data_kind=excluded.data_kind,revoked_at=NULL,updated_at=now(),
      version=CASE WHEN gfl_push_subscriptions.revoked_at IS NOT NULL OR gfl_push_subscriptions.keys<>excluded.keys
        OR gfl_push_subscriptions.data_kind<>excluded.data_kind THEN gfl_push_subscriptions.version+1 ELSE gfl_push_subscriptions.version END
      WHERE gfl_push_subscriptions.user_id=excluded.user_id RETURNING id`,
      [randomUUID(),uid(res),d.endpoint,d.keys,d.label,dataKind()])).rows[0];
    });
    if (!row) throw new ApiError(409, 'Đăng ký trình duyệt này thuộc tài khoản khác. Hãy hủy đăng ký trình duyệt rồi thử lại.', 'PUSH_ENDPOINT_OWNED');
    res.status(201).json(row);
  }));
  router.post('/notifications/push/devices/revoke', route(async (req, res) => {
    const { endpoint } = z.object({ endpoint: z.string().max(2048) }).strict().parse(req.body);
    await pool.query('UPDATE gfl_push_subscriptions SET revoked_at=now(),version=version+1 WHERE user_id=$1 AND endpoint=$2 AND data_kind=$3 AND revoked_at IS NULL', [uid(res),endpoint,dataKind()]);
    res.status(204).end();
  }));
  router.delete('/notifications/push/devices/:id', route(async (req, res) => {
    const id = z.uuid().parse(req.params.id);
    const r = await pool.query(`UPDATE gfl_push_subscriptions SET revoked_at=coalesce(revoked_at,now()),version=version+1
      WHERE id=$1 AND user_id=$2 AND data_kind=$3 RETURNING id`, [id,uid(res),dataKind()]);
    if (!r.rowCount) throw new ApiError(404, 'Không tìm thấy thiết bị.');
    res.status(204).end();
  }));

  router.get(
    "/notifications",
    route(async (req, res) => {
      const q = listQuery.parse(req.query);
      const values: unknown[] = [uid(res), dataKind()];
      const where = ["n.user_id=$1", scope];
      where.push(visibilitySql('NOTIFICATION','n.id','$1','$2',req.query.visibility));
      if (q.filter === "unread") where.push("n.read_at IS NULL");
      if (q.type) where.push(`n.type=$${values.push(q.type)}`);
      const rows = (
        await pool.query(
          `SELECT n.id,n.type,n.severity,n.title,n.body,n.deep_link,n.monitor_id,n.alert_id,n.created_at,n.read_at
           ${from} WHERE ${where.join(" AND ")} ORDER BY n.created_at DESC,n.id LIMIT ${q.limit} OFFSET ${q.offset}`,
          values,
        )
      ).rows;
      res.set("Cache-Control", "no-store").json({ items: rows, unread: await unread(uid(res)) });
    }),
  );
  router.get(
    "/notifications/unread-count",
    route(async (_req, res) => res.set("Cache-Control", "no-store").json({ unread: await unread(uid(res)) })),
  );
  router.post(
    "/notifications/read-all",
    route(async (_req, res) => {
      const r = await pool.query(
        `UPDATE gfl_notifications n SET read_at=now() WHERE n.user_id=$1 AND n.read_at IS NULL
         AND (n.monitor_id IS NULL OR EXISTS(SELECT 1 FROM gfl_monitors m WHERE m.id=n.monitor_id AND m.data_kind=$2))`,
        [uid(res), dataKind()],
      );
      res.json({ updated: r.rowCount ?? 0 });
    }),
  );
  router.post(
    "/notifications/:id/read",
    route(async (req, res) => {
      const id = z.uuid().parse(req.params.id);
      const r = await pool.query(
        "UPDATE gfl_notifications SET read_at=coalesce(read_at,now()) WHERE id=$1 AND user_id=$2 RETURNING id,read_at",
        [id, uid(res)],
      );
      if (!r.rowCount) throw new ApiError(404, "Không tìm thấy thông báo.");
      res.json({ id, readAt: r.rows[0].read_at });
    }),
  );
  return router;
}
