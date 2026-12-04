import { isSimulationTest } from "./simulationTransport.ts";
import type * as webpush from 'web-push';
import { createECDH, randomUUID } from 'node:crypto';
import { Agent } from 'node:https';
import { z } from 'zod';
import type { Pool } from 'pg';
import { transaction } from './db.ts';
import { dataKind } from './operations.ts';
import { notificationCategory, resolvePushPreferences } from '../shared/watchSettings.ts';

/** Subscription URLs cause server egress: accept established browser push services only. */
export function safePushEndpoint(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password && !u.hash && (!u.port || u.port === '443')
      && /^(?:fcm\.googleapis\.com|(?:[a-z0-9-]+\.)*push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9-]+\.notify\.windows\.com)$/.test(u.hostname);
  } catch { return false; }
}
export const pushDeviceSchema = z.object({
  endpoint: z.string().max(2048).refine(safePushEndpoint),
  keys: z.object({ p256dh: z.string().regex(/^[\w-]{87}$/), auth: z.string().regex(/^[\w-]{22}$/) }).strict(),
  label: z.string().trim().min(1).max(80),
}).strict();
export const pushPreferencesSchema = z.object({ enabled: z.boolean(), categories: z.object({
  price: z.boolean(), deadline: z.boolean(), schedule: z.boolean(), system: z.boolean(),
}).strict() }).strict();

export function pushConfig() {
  if (!isSimulationTest() || process.env.PUSH_ENABLED !== 'true') return null;
  const publicKey = process.env.VAPID_PUBLIC_KEY?.trim(), privateKey = process.env.VAPID_PRIVATE_KEY?.trim();
  const subject = process.env.VAPID_SUBJECT?.trim();
  if (!publicKey || !privateKey || !subject || !/^(mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s]+)$/.test(subject)) return null;
  try {
    const ec = createECDH('prime256v1');
    ec.setPrivateKey(Buffer.from(privateKey, 'base64url'));
    if (!ec.getPublicKey().equals(Buffer.from(publicKey,'base64url'))) return null;
    return { publicKey, privateKey, subject };
  } catch { return null; }
}

type Sender = typeof webpush.sendNotification;
// web-push's timeout is a socket inactivity timeout. Also bound total wall time
// (including DNS/connect/slow responses) and destroy the request's private agent.
async function sendBounded(send: Sender, subscription: webpush.PushSubscription, payload: string, options: webpush.RequestOptions) {
  const agent = new Agent({ keepAlive: false });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<webpush.SendResult>((resolve,reject) => {
      timer = setTimeout(() => { agent.destroy(); reject(new Error('PUSH_TIMEOUT')); },4000);
      Promise.resolve(send(subscription,payload,{...options,agent})).then(resolve,reject);
    });
  } finally { clearTimeout(timer); agent.destroy(); }
}
/** One short claim transaction, then fresh eligibility read and network with no locks held.
 * At-least-once after a process crash; service-worker tags coalesce the same record.
 */
export async function drainPushOutbox(pool: Pool, options: { limit?: number; budgetMs?: number; send?: Sender } = {}) {
  const config = pushConfig();
  if (!config || !options.send) return 0;
  const limit = Math.min(20, Math.max(1, options.limit ?? 5));
  const deadline = Date.now() + Math.min(15000, options.budgetMs ?? 5000);
  let processed = 0;
  while (processed < limit && Date.now() < deadline) {
    const job = await transaction(pool, async db => {
      await db.query(`UPDATE gfl_push_outbox SET state='FAILED',last_code='EXHAUSTED',completed_at=clock_timestamp(),lease_token=NULL,lease_until=NULL
        WHERE id IN (SELECT id FROM gfl_push_outbox WHERE data_kind=$1 AND state='RUNNING'
          AND lease_until<clock_timestamp() AND attempts>=5 ORDER BY lease_until,id FOR UPDATE SKIP LOCKED LIMIT 20)`, [dataKind()]);
      const row = (await db.query(`SELECT id FROM gfl_push_outbox WHERE data_kind=$1 AND attempts<5
        AND ((state='PENDING' AND available_at<=clock_timestamp()) OR (state='RUNNING' AND lease_until<clock_timestamp()))
        ORDER BY available_at,id FOR UPDATE SKIP LOCKED LIMIT 1`, [dataKind()])).rows[0];
      if (!row) return null;
      return (await db.query(`UPDATE gfl_push_outbox SET state='RUNNING',attempts=attempts+1,lease_token=$2,
        lease_until=clock_timestamp()+interval '30 seconds' WHERE id=$1 RETURNING *`, [row.id,randomUUID()])).rows[0];
    });
    if (!job) break;
    processed++;
    const finish = (state: string, code: string | null) => pool.query(`UPDATE gfl_push_outbox SET state=$3,last_code=$4,
      lease_token=NULL,lease_until=NULL,completed_at=clock_timestamp() WHERE id=$1 AND lease_token=$2 AND state='RUNNING' AND lease_until>clock_timestamp()`, [job.id,job.lease_token,state,code]);
    // No monitor/subscription row locks: preserve the A+B monitor-first protocol.
    const row = (await pool.query(`SELECT s.endpoint,s.keys,s.version,s.revoked_at,s.user_id,s.data_kind,n.deep_link,n.type,
      n.user_id notification_user,p.prefs,u.active,m.data_kind monitor_kind,
      ws.state subscription_state FROM gfl_push_subscriptions s
      JOIN gfl_notifications n ON n.id=$2 JOIN gfl_users u ON u.id=n.user_id
      JOIN gfl_monitors m ON m.id=n.monitor_id
      LEFT JOIN gfl_notification_prefs p ON p.user_id=n.user_id
      LEFT JOIN gfl_watch_subscriptions ws ON ws.user_id=n.user_id AND ws.monitor_id=n.monitor_id
      WHERE s.id=$1`, [job.device_id,job.notification_id])).rows[0];
    const prefs = resolvePushPreferences(row?.prefs);
    if (Date.parse(job.expires_at) <= Date.now()) { await finish('SKIPPED','EXPIRED'); continue; }
    if (!row || row.revoked_at || !row.active || row.version !== job.device_version || row.user_id !== row.notification_user
      || row.data_kind !== dataKind() || row.monitor_kind !== dataKind() || row.subscription_state !== 'ACTIVE'
      || !prefs.enabled || !prefs.categories[notificationCategory(row.type)] || !safePushEndpoint(row.endpoint)
      || !/^#monitor=[0-9a-f-]{36}$/.test(row.deep_link)) { await finish('SKIPPED','INELIGIBLE'); continue; }
    try {
      await sendBounded(options.send, { endpoint: row.endpoint, keys: row.keys },
        JSON.stringify({ title: 'GFL · Có thông báo mới', url: `/${row.deep_link}` }),
        { vapidDetails: config, TTL: Math.min(86400,Math.max(0,Math.floor((Date.parse(job.expires_at)-Date.now())/1000))), timeout: 4000 });
      await finish('SENT',null);
    } catch (error) {
      const status = Number((error as { statusCode?: number }).statusCode);
      if (status === 404 || status === 410) {
        await pool.query('UPDATE gfl_push_subscriptions SET revoked_at=now(),version=version+1 WHERE id=$1 AND version=$2', [job.device_id,job.device_version]);
        await finish('FAILED','GONE');
      } else if ((!status || status === 408 || status === 429 || status >= 500) && job.attempts < 5) {
        await pool.query(`UPDATE gfl_push_outbox SET state='PENDING',last_code='RETRY',lease_token=NULL,lease_until=NULL,
          available_at=clock_timestamp()+($3*interval '1 second') WHERE id=$1 AND lease_token=$2 AND state='RUNNING' AND lease_until>clock_timestamp()`,
          [job.id,job.lease_token,Math.min(3600,30 * 2 ** (job.attempts-1))]);
      } else await finish('FAILED',job.attempts>=5 ? 'EXHAUSTED' : 'REJECTED');
    }
  }
  return processed;
}
