import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import bcrypt from 'bcryptjs';
import * as webpush from 'web-push';
import { openDatabase, migrate, transaction } from '../backend/db.ts';
import { notifyUser } from '../backend/notifications.ts';
import { drainPushOutbox } from '../backend/webPush.ts';

test('Web Push: atomic notification outbox, owned APIs, concurrent leases and delivery-time eligibility', async t => {
  const url = process.env.TEST_DATABASE_URL!;
  assert.ok(new URL(url).pathname.endsWith('_test'));
  const vapid = webpush.generateVAPIDKeys();
  Object.assign(process.env, { DATABASE_URL: url, NODE_ENV: 'test', GFL_APP_MODE: 'operational', GFL_DATA_MODE: 'TEST',
    SESSION_SECRET: randomBytes(40).toString('hex'), APP_ORIGIN: 'http://127.0.0.1',
    HAPAG_LLOYD_INTEGRATION_MODE: 'MOCK', HAPAG_LLOYD_SCHEDULES_MODE: 'MOCK', HAPAG_LLOYD_PRICES_MODE: 'MOCK',
    GEMINI_API_KEY: '', OPENAI_API_KEY: '', ANTHROPIC_API_KEY: '', MONITOR_LIVE_ENABLED: 'false',
    PUSH_ENABLED: 'true', VAPID_SUBJECT: 'mailto:test@gfl.test', VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: vapid.privateKey });
  const pool = openDatabase(url);
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await migrate(pool);
  const users = [randomUUID(),randomUUID()];
  for (const id of users) await pool.query('INSERT INTO gfl_users(id,email,password_hash) VALUES($1,$2,$3)', [id,`${id}@gfl.test`,await bcrypt.hash('push-test',4)]);
  const { createApplication } = await import('../backend/server.ts');
  const app = await createApplication(), server = createServer(app.app);
  await new Promise<void>(r => server.listen(0,'127.0.0.1',r));
  const base = `http://127.0.0.1:${(server.address() as {port:number}).port}/api/`;
  t.after(async () => { await new Promise<void>(r => server.close(() => r())); await app.close(); await pool.end(); });
  const client = () => {
    let cookie='',csrf='';
    return async (path: string, method='GET', body?: unknown, protect=true) => {
      const r = await fetch(base+path,{ method, headers: { Cookie: cookie, Origin: 'http://127.0.0.1',
        'Content-Type':'application/json', ...(protect ? {'X-CSRF-Token':csrf} : {}) }, body: body===undefined ? undefined : JSON.stringify(body) });
      if (r.headers.get('set-cookie')) cookie=r.headers.get('set-cookie')!.split(';')[0];
      const data = r.status===204 ? null : await r.json();
      if (data?.csrfToken) csrf=data.csrfToken;
      return {status:r.status,data};
    };
  };
  const a=client(),b=client();
  for (const [i,c] of [a,b].entries()) { await c('auth/session'); assert.equal((await c('auth/login','POST',{ email:`${users[i]}@gfl.test`,password:'push-test' })).status,200); }
  const customer=(await a('operations/customers','POST',{name:'Push TEST customer',notes:''})).data;
  const watchBody={ customerId:customer.id, baseline:{ carrierCode:'HLCU',vesselName:'Push TEST vessel',voyage:'1E',polCode:'VNHPH',podCode:'DEHAM',baselineEtd:'2027-01-01 10:00' } };
  const watch=await a('operations/monitoring','POST',watchBody);
  assert.equal(watch.status,201);
  const monitor=watch.data.id;
  await b('operations/monitoring','POST',watchBody);
  const prefs={enabled:true,categories:{price:true,deadline:true,schedule:true,system:true}};
  const device=(suffix: string) => ({ endpoint:`https://fcm.googleapis.com/fcm/send/${suffix}`,keys:{p256dh:webpush.generateVAPIDKeys().publicKey,auth:randomBytes(16).toString('base64url')},label:`TEST ${suffix}` });
  const da=device('a'),db=device('b');
  let aid='';
  const create=async (key=randomUUID(),type='PRICE_CHANGED') => transaction(pool, c => notifyUser(c,users[0],monitor,{type,severity:'warning',title:'CONFIDENTIAL CUSTOMER',body:'PRICE 999 BOOKING PRIVATE',dedupeKey:key}));
  const clear=() => pool.query('DELETE FROM gfl_notifications'); // FK cascades only delivery state.
  const state=async () => (await pool.query('SELECT * FROM gfl_push_outbox ORDER BY created_at,id')).rows;
  const sent: string[]=[];
  const send: typeof webpush.sendNotification = async (_subscription,payload) => {
    assert.equal(_subscription.endpoint,da.endpoint,'A notifications must never target B\'s fresh endpoint');
    sent.push(String(payload));
    return {statusCode:201,body:'',headers:{}};
  };
  await t.test('auth, CSRF, ownership, endpoint safety and idempotent device registration',async () => {
    assert.equal((await fetch(base+'operations/notifications/push')).status,401);
    assert.equal((await a('operations/notifications/push/devices','POST',da,false)).status,403);
    assert.equal((await a('operations/notifications/push/devices','POST',{...da,endpoint:'https://127.0.0.1/private'})).status,400);
    assert.equal((await a('operations/notifications/push/devices','POST',{...da,keys:{p256dh:'invalid',auth:'x'}})).status,400);
    const first=await a('operations/notifications/push/devices','POST',da); assert.equal(first.status,201); aid=first.data.id;
    assert.equal((await a('operations/notifications/push/devices','POST',da)).data.id,aid);
    const previous=(await pool.query('SELECT user_id,keys,version,revoked_at FROM gfl_push_subscriptions WHERE id=$1',[aid])).rows[0];
    const conflict=await b('operations/notifications/push/devices','POST',da);
    assert.equal(conflict.status,409);assert.equal(conflict.data.code,'PUSH_ENDPOINT_OWNED');
    assert.deepEqual((await pool.query('SELECT user_id,keys,version,revoked_at FROM gfl_push_subscriptions WHERE id=$1',[aid])).rows[0],previous);
    assert.equal((await b(`operations/notifications/push/devices/${aid}`,'DELETE')).status,404);
    assert.equal((await b('operations/notifications/push/devices','POST',db)).status,201);
    const listing=await a('operations/notifications/push');
    assert.equal(listing.data.preferences.enabled,false);
    assert.deepEqual(listing.data.devices.map((d:any)=>d.id),[aid]);
    assert.ok(!JSON.stringify(listing).includes(da.endpoint)); assert.ok(!JSON.stringify(listing).includes(vapid.privateKey));
    assert.equal((await a('operations/notifications/push/preferences','PUT',prefs)).status,200);
  });
  await t.test('new inserts only, same-statement enqueue, concurrent dedupe and rollback',async () => {
    const key=randomUUID();
    assert.deepEqual((await Promise.all([create(key),create(key)])).sort(),[false,true]);
    assert.equal((await state()).length,1); // B's device never receives A's notification.
    await assert.rejects(transaction(pool,async c => { await notifyUser(c,users[0],monitor,{type:'ETA_CHANGED',severity:'info',title:'Rollback',body:'',dedupeKey:'rollback'}); throw new Error('rollback'); }));
    assert.equal((await state()).length,1);
    assert.equal((await pool.query("SELECT count(*)::int n FROM gfl_notifications WHERE dedupe_key LIKE '%rollback'")).rows[0].n,0);
  });
  await t.test('concurrent drains claim once; network holds no transaction/row locks; generic payload only',async () => {
    const seen=new Set<string>();
    const probe: typeof send=async (subscription,payload,options) => {
      const c=await pool.connect();
      try {
        await c.query('BEGIN'); await c.query("SET LOCAL lock_timeout='200ms'");
        await c.query('SELECT id FROM gfl_monitors WHERE id=$1 FOR UPDATE NOWAIT',[monitor]);
        await c.query('SELECT id FROM gfl_push_outbox FOR UPDATE NOWAIT');
        await c.query('ROLLBACK');
      } finally { c.release(); }
      assert.ok(!seen.has(String(payload))); seen.add(String(payload));
      assert.equal(options?.timeout,4000);
      assert.deepEqual(JSON.parse(String(payload)),{title:'GFL · Có thông báo mới',url:`/#monitor=${monitor}`});
      return send(subscription,payload,options);
    };
    await Promise.all([drainPushOutbox(pool,{send:probe}),drainPushOutbox(pool,{send:probe})]);
    assert.equal(sent.length,1); assert.equal((await state())[0].state,'SENT');
    await clear();
  });
  await t.test('delivery-time categories, pause, revoke, user disable and expiry suppress queued deliveries',async () => {
    await create(); await a('operations/notifications/push/preferences','PUT',{...prefs,categories:{...prefs.categories,price:false}});
    const before=sent.length; await drainPushOutbox(pool,{send}); assert.equal((await state())[0].state,'SKIPPED');
    await a('operations/notifications/push/preferences','PUT',prefs); await clear();
    await create(); await a('operations/notifications/push/preferences','PUT',{...prefs,enabled:false});
    await drainPushOutbox(pool,{send}); assert.equal((await state())[0].state,'SKIPPED');
    await a('operations/notifications/push/preferences','PUT',prefs); await clear();
    await create(); await pool.query("UPDATE gfl_watch_subscriptions SET state='PAUSED' WHERE user_id=$1 AND monitor_id=$2",[users[0],monitor]);
    await drainPushOutbox(pool,{send}); assert.equal((await state())[0].state,'SKIPPED');
    await pool.query("UPDATE gfl_watch_subscriptions SET state='ACTIVE' WHERE user_id=$1 AND monitor_id=$2",[users[0],monitor]); await clear();
    await create(); await a(`operations/notifications/push/devices/${aid}`,'DELETE');
    await drainPushOutbox(pool,{send}); assert.equal((await state())[0].state,'SKIPPED');
    await a('operations/notifications/push/devices','POST',da); await clear();
    await create(); await pool.query('UPDATE gfl_users SET active=false WHERE id=$1',[users[0]]);
    await drainPushOutbox(pool,{send}); assert.equal((await state())[0].state,'SKIPPED');
    await pool.query('UPDATE gfl_users SET active=true WHERE id=$1',[users[0]]); await clear();
    await create(); await pool.query("UPDATE gfl_push_outbox SET expires_at=now()-interval '1 minute'");
    await drainPushOutbox(pool,{send}); assert.equal((await state())[0].last_code,'EXPIRED');
    assert.equal(sent.length,before); await clear();
  });
  await t.test('bounded backoff, no immediate retry, 410 revoke and exhausted leases',async () => {
    await create(); let calls=0;
    const fail: typeof send=async () => { calls++; throw {statusCode:503,body:'SENSITIVE ENDPOINT ERROR'}; };
    await drainPushOutbox(pool,{send:fail}); assert.equal(calls,1); assert.equal((await state())[0].state,'PENDING');
    await drainPushOutbox(pool,{send:fail}); assert.equal(calls,1);
    for (let i=1;i<5;i++) { await pool.query('UPDATE gfl_push_outbox SET available_at=now()'); await drainPushOutbox(pool,{send:fail}); }
    assert.equal(calls,5); assert.equal((await state())[0].last_code,'EXHAUSTED');
    assert.ok(!JSON.stringify(await state()).includes('SENSITIVE')); await clear();
    await create(); await drainPushOutbox(pool,{send:async()=>{throw {statusCode:410};}});
    assert.equal((await state())[0].last_code,'GONE');
    assert.ok((await pool.query('SELECT revoked_at FROM gfl_push_subscriptions WHERE id=$1',[aid])).rows[0].revoked_at);
    assert.equal((await pool.query('SELECT revoked_at FROM gfl_push_subscriptions WHERE user_id=$1 AND endpoint=$2',[users[1],db.endpoint])).rows[0].revoked_at,null,
      '410 for A\'s stale endpoint must not revoke B\'s fresh device');
    await a('operations/notifications/push/devices','POST',da); await clear();
    await create(); await pool.query("UPDATE gfl_push_outbox SET state='RUNNING',attempts=5,lease_token=$1,lease_until=now()-interval '1 minute'",[randomUUID()]);
    await drainPushOutbox(pool,{send}); assert.equal((await state())[0].state,'FAILED'); await clear();
  });
  await t.test('new registration generation is not revoked by an old in-flight 410',async () => {
    await create();
    await drainPushOutbox(pool,{send:async()=>{
      await a(`operations/notifications/push/devices/${aid}`,'DELETE');
      await a('operations/notifications/push/devices','POST',da);
      throw {statusCode:410};
    }});
    assert.equal((await pool.query('SELECT revoked_at FROM gfl_push_subscriptions WHERE id=$1',[aid])).rows[0].revoked_at,null);
    await clear();
  });
  await t.test('locked claims are skipped and abandoned leases recover without blocking other workers',async () => {
    await create(); await create();
    const blocker=await pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM gfl_push_outbox ORDER BY id LIMIT 1 FOR UPDATE');
      assert.equal(await drainPushOutbox(pool,{limit:1,send}),1);
      assert.equal((await state()).filter(r=>r.state==='SENT').length,1);
    } finally { await blocker.query('ROLLBACK');blocker.release(); }
    await pool.query("UPDATE gfl_push_outbox SET state='RUNNING',attempts=1,lease_token=$1,lease_until=now()-interval '1 minute' WHERE state='PENDING'",[randomUUID()]);
    await drainPushOutbox(pool,{send}); assert.equal((await state()).filter(r=>r.state==='SENT').length,2); await clear();
  });
  await t.test('exhausted-lease cleanup skips locked rows so deliverable work is not blocked',async () => {
    await create(); await create();
    const id=(await state())[0].id;
    await pool.query("UPDATE gfl_push_outbox SET state='RUNNING',attempts=5,lease_token=$2,lease_until=now()-interval '1 minute' WHERE id=$1",[id,randomUUID()]);
    const testUrl=new URL(url);testUrl.searchParams.set('options','-c lock_timeout=200ms');
    const fast=openDatabase(testUrl.toString()),blocker=await pool.connect();
    try {
      await blocker.query('BEGIN'); await blocker.query('SELECT id FROM gfl_push_outbox WHERE id=$1 FOR UPDATE',[id]);
      assert.equal(await drainPushOutbox(fast,{limit:1,send}),1);
    } finally { await blocker.query('ROLLBACK');blocker.release();await fast.end(); }
    await drainPushOutbox(pool,{send});
    assert.equal((await state()).find(r=>r.id===id).last_code,'EXHAUSTED'); await clear();
  });
  await t.test('disabled/unconfigured server never sends; TEST/LIVE queues remain isolated',async () => {
    await create(); const before=sent.length;
    process.env.PUSH_ENABLED='false'; assert.equal(await drainPushOutbox(pool,{send}),0);
    assert.equal((await a('operations/notifications/push')).data.configured,false);
    assert.equal((await a('operations/notifications/push/devices','POST',da)).status,503);
    process.env.PUSH_ENABLED='true'; const key=process.env.VAPID_PRIVATE_KEY; delete process.env.VAPID_PRIVATE_KEY;
    assert.equal(await drainPushOutbox(pool,{send}),0); process.env.VAPID_PRIVATE_KEY=key;
    process.env.GFL_DATA_MODE='LIVE'; assert.equal(await drainPushOutbox(pool,{send}),0);
    assert.equal((await a('operations/notifications/push')).data.devices.length,0);
    assert.equal((await a(`operations/notifications/push/devices/${aid}`,'DELETE')).status,404);
    process.env.GFL_DATA_MODE='TEST'; assert.equal(sent.length,before);
    await drainPushOutbox(pool,{send}); assert.equal((await state())[0].state,'SENT');
  });
  await t.test('concurrent registration respects the per-user active-device bound',async () => {
    const results=await Promise.all(Array.from({length:20},(_,i)=>a('operations/notifications/push/devices','POST',device(`cap-${i}`))));
    assert.equal(results.filter(r=>r.status===201).length,19);
    assert.equal(results.filter(r=>r.status===409).length,1);
    assert.equal((await a('operations/notifications/push')).data.devices.length,20);
    assert.equal((await a('operations/notifications/push/devices','POST',da)).status,201,'existing device can still refresh at the bound');
  });
});
