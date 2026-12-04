import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import bcrypt from 'bcryptjs';
import { openDatabase, migrate } from '../backend/db.ts';
import { seedTestData } from '../backend/dbCommand.ts';
import { emptyEmailFields } from '../shared/intelligence.ts';
import { expectedEquipment } from '../shared/tracking.ts';

test('operational cleanup: personal visibility, immutable links and staff container attestation over HTTP', async t => {
  const url=process.env.TEST_DATABASE_URL!;
  assert.ok(new URL(url).pathname.endsWith('_test'),'disposable TEST database required');
  Object.assign(process.env,{DATABASE_URL:url,NODE_ENV:'test',GFL_APP_MODE:'operational',GFL_DATA_MODE:'TEST',SESSION_SECRET:'isolated-operational-cleanup-test-secret',APP_ORIGIN:'http://127.0.0.1',
    MONITOR_LIVE_ENABLED:'false',GFL_MONITOR_SCHEDULER:'off',HAPAG_LLOYD_INTEGRATION_MODE:'MOCK',HAPAG_LLOYD_SCHEDULES_MODE:'MOCK',HAPAG_LLOYD_PRICES_MODE:'MOCK',GEMINI_API_KEY:'',OPENAI_API_KEY:'',ANTHROPIC_API_KEY:''});
  const pool=openDatabase(url);
  await pool.query('DROP SCHEMA public CASCADE;CREATE SCHEMA public');await migrate(pool);await seedTestData(pool);await migrate(pool);
  const users=[randomUUID(),randomUUID()];
  for (const user of users) await pool.query('INSERT INTO gfl_users(id,email,password_hash) VALUES($1,$2,$3)',[user,`${user}@gfl.test`,await bcrypt.hash('cleanup-test-password',4)]);
  const {createApplication}=await import('../backend/server.ts');const app=await createApplication();const server=createServer(app.app);
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${(server.address() as {port:number}).port}/api/`;
  t.after(async()=>{await new Promise<void>(r=>server.close(()=>r()));await app.close();await pool.end();});
  const client=()=>{let cookie='',csrf='';return async(path:string,method='GET',body?:unknown,withCsrf=true)=>{
    const r=await fetch(base+path,{method,headers:{Cookie:cookie,Origin:'http://127.0.0.1','Content-Type':'application/json',...(withCsrf?{'X-CSRF-Token':csrf}:{})},body:body===undefined?undefined:JSON.stringify(body)});
    if(r.headers.get('set-cookie'))cookie=r.headers.get('set-cookie')!.split(';')[0];const data=r.status===204?null:await r.json();if(data?.csrfToken)csrf=data.csrfToken;return {status:r.status,data};
  };};
  const [a,b,anon]=[client(),client(),client()];
  for(const [i,c] of [a,b].entries()){await c('auth/session');assert.equal((await c('auth/login','POST',{email:`${users[i]}@gfl.test`,password:'cleanup-test-password'})).status,200);}
  const visibility=(type:string,ids:string[],hidden=true)=>({entityType:type,ids,hidden});
  assert.equal((await anon('operations/visibility','POST',visibility('SHIPMENT',[randomUUID()]))).status,401);
  const customer=(await a('operations/customers','POST',{name:'Operational cleanup customer'})).data;
  const draft={customerId:customer.id,subject:'Manual RFQ draft',emailBody:'',extracted:emptyEmailFields(),confirmations:{},status:'UNANALYZED'};
  const rfq=(await a('operations/requests','POST',draft)).data;
  assert.ok(rfq.id,'a manual draft with a subject is valid without an AI analysis or source email');
  let ship=(await a('operations/shipments','POST',{customerId:customer.id,reference:'Standalone PIC total',polCode:'VNHPH',podCode:'DEHAM',expectedEquipmentCount:2})).data;
  assert.equal(ship.expected_equipment_source,'STAFF_INPUT');assert.equal(ship.expected_equipment_confirmed_by,users[0]);
  const read=async(id:string)=>(await a(`shipments/${id}/tracking`)).data;
  assert.equal((await read(ship.id)).situation.equipmentCoverage.expectedCount,2);
  assert.equal((await read(ship.id)).situation.equipmentExpectation.source,'STAFF_INPUT');
  assert.equal((await read(ship.id)).situation.evidenceLevel,'PIC_ENTERED');
  assert.equal((await a(`shipments/${ship.id}/tracking/refresh`,'POST',{})).status,422,'no reference never triggers a carrier call');
  const patch={reference:ship.reference,cargo:ship.cargo,status:ship.status,note:'PIC reviewed container total',expectedEquipmentCount:3};
  ship=(await a(`operations/shipments/${ship.id}`,'PUT',{...patch,version:ship.version})).data;
  assert.equal(ship.expected_equipment_count,3);assert.equal((await read(ship.id)).situation.equipmentCoverage.expectedCount,3);
  assert.equal((await a(`operations/shipments/${ship.id}`,'PUT',{...patch,version:1})).status,409,'attestation obeys optimistic version');
  assert.equal((await a(`operations/shipments/${ship.id}`,'PUT',{...patch,version:ship.version,expectedEquipmentCount:0})).status,400);
  assert.equal((await a(`operations/shipments/${ship.id}`)).data.events[0].snapshot.expected_equipment_source,'STAFF_INPUT');
  ship=(await a(`shipments/${ship.id}/tracking/references`,'PUT',{version:ship.version,references:[1,2,3].map(n=>({carrierCode:'HLCU',kind:'EQUIPMENT',value:`SYNU000000${n}`}))})).data;
  assert.equal((await read(ship.id)).situation.equipmentCoverage.complete,true);
  assert.equal((await read(ship.id)).situation.currentLocation,null,'attested total alone is never carrier position proof');
  ship=(await a(`operations/shipments/${ship.id}`,'PUT',{...patch,version:ship.version,expectedEquipmentCount:2})).data;
  assert.equal((await read(ship.id)).situation.equipmentCoverage.reason,'COUNT_MISMATCH','edits re-evaluate stored coverage');
  const quote=(await a('operations/quotes')).data[0];let q=(await a(`operations/quotes/${quote.id}`)).data;let revision=q.revisions[0];
  if(!revision.issued_at)await a(`operations/quotes/${q.id}/issue`,'POST',{version:revision.version,revisionId:revision.id});
  q=(await a(`operations/quotes/${quote.id}`)).data;revision=q.revisions[0];
  const linked=(await a('operations/shipments','POST',{customerId:q.customer_id,reference:'Issued quote precedence',quoteRevisionId:revision.id,polCode:q.evidence.schedule.pol.unlocode,podCode:q.evidence.schedule.pod.unlocode,expectedEquipmentCount:999})).data;
  assert.ok(linked.id);const snapshot=linked.quote_snapshot,expectation=expectedEquipment(linked);
  assert.equal(expectation.source,'ISSUED_QUOTE');assert.equal(expectation.disagreement,true);assert.notEqual(expectation.count,999);
  assert.equal((await read(linked.id)).situation.equipmentExpectation.disagreement,true);
  assert.ok((await a('operations/shipments/index?q=Issued%20quote%20precedence&attention=1')).data.items.some((s:any)=>s.id===linked.id),'count disagreement is actionable immediately after creation');
  const agreed=await a(`operations/shipments/${linked.id}`,'PUT',{version:linked.version,reference:linked.reference,cargo:linked.cargo,status:linked.status,note:'PIC reconciled total',expectedEquipmentCount:expectation.quoteCount});
  assert.equal(agreed.status,200);
  assert.ok(!(await a('operations/shipments/index?q=Issued%20quote%20precedence&attention=1')).data.items.some((s:any)=>s.id===linked.id),'reconciled totals clear derived attention without erasing history');
  for(const [type,id,path] of [['REQUEST',rfq.id,'requests'],['QUOTE',quote.id,'quotes'],['SHIPMENT',ship.id,'shipments']]){
    assert.equal((await a('operations/visibility','POST',visibility(type,[id]),false)).status,403);
    assert.equal((await a('operations/visibility','POST',visibility(type,[id]))).status,200);
    assert.ok(!(await a(`operations/${path}`)).data.some((r:any)=>r.id===id));
    assert.ok((await a(`operations/${path}?visibility=hidden`)).data.some((r:any)=>r.id===id));
    assert.ok((await b(`operations/${path}`)).data.some((r:any)=>r.id===id),'another staff member keeps their own ordinary list');
    assert.ok(!(await b(`operations/${path}?visibility=hidden`)).data.some((r:any)=>r.id===id));
    await a('operations/visibility','POST',visibility(type,[id],false));
    assert.ok((await a(`operations/${path}`)).data.some((r:any)=>r.id===id));
  }
  assert.deepEqual((await a(`operations/shipments/${linked.id}`)).data.quote_snapshot,snapshot,'cleanup never rewrites issued links');
  await a('operations/visibility','POST',visibility('SHIPMENT',[ship.id]));
  assert.ok(!(await a('operations/shipments/index')).data.items.some((r:any)=>r.id===ship.id));
  assert.equal((await a('operations/shipments/index?visibility=hidden')).data.total,1);
  const target={customerId:customer.id,baseline:{carrierCode:'HLCU',vesselName:'Cleanup watch',voyage:'CL01',polCode:'VNHPH',podCode:'DEHAM'}};
  const watch=(await a('operations/monitoring','POST',target)).data;assert.equal((await b('operations/monitoring','POST',target)).data.id,watch.id);
  assert.equal((await a('operations/visibility','POST',visibility('WATCH',[watch.id]))).status,404,'active watches cannot be hidden');
  for(const c of [a,b])await c(`operations/monitoring/${watch.id}/subscription`,'PATCH',{state:'CLOSED'});
  await a('operations/visibility','POST',visibility('WATCH',[watch.id]));
  assert.ok(!(await a('operations/monitoring?view=history')).data.some((r:any)=>r.id===watch.id));
  assert.ok((await b('operations/monitoring?view=history')).data.some((r:any)=>r.id===watch.id));
  assert.ok((await a('operations/monitoring?view=history&visibility=hidden')).data.some((r:any)=>r.id===watch.id));
  assert.equal((await a('operations/monitoring/counts')).data.hidden,1);
  const notes=[randomUUID(),randomUUID()];
  for(const [i,user] of users.entries())await pool.query("INSERT INTO gfl_notifications(id,user_id,monitor_id,type,severity,title,body,deep_link,dedupe_key) VALUES($1::uuid,$2,$3,'CUTOFF_CHANGED','warning','Safe notice','Test body',$4,$1::text)",[notes[i],user,watch.id,`#monitor=${watch.id}`]);
  assert.equal((await a('operations/visibility','POST',visibility('NOTIFICATION',notes))).status,404,'mixed ownership is atomic, not a partial hide');
  assert.ok((await a('operations/notifications')).data.items.some((n:any)=>n.id===notes[0]));
  await a('operations/visibility','POST',visibility('NOTIFICATION',[notes[0]]));
  assert.equal((await a('operations/notifications/unread-count')).data.unread,0);
  assert.ok((await b('operations/notifications')).data.items.some((n:any)=>n.id===notes[1]));
  assert.ok((await a('operations/notifications?visibility=hidden')).data.items.some((n:any)=>n.id===notes[0]));
  await a('operations/visibility','POST',visibility('NOTIFICATION',[notes[0]],false));
  assert.equal((await a('operations/notifications/unread-count')).data.unread,1);
  const tracked=(await a('operations/shipments','POST',{customerId:q.customer_id,reference:'Staff count is not carrier evidence',quoteRevisionId:revision.id,polCode:q.evidence.schedule.pol.unlocode,podCode:q.evidence.schedule.pod.unlocode,expectedEquipmentCount:999})).data;
  const attached=await a(`shipments/${tracked.id}/tracking/references`,'PUT',{version:tracked.version,references:[{carrierCode:'HLCU',kind:'BOOKING',value:'PIC-COUNT-TEST'}]});
  assert.equal(attached.status,200);
  assert.equal((await a(`shipments/${tracked.id}/tracking/refresh`,'POST',{})).status,200,'explicit MOCK refresh only');
  const observations=(await pool.query("SELECT o.result FROM gfl_observations o JOIN gfl_monitors m ON m.id=o.monitor_id WHERE m.shipment_id=$1",[tracked.id])).rows;
  assert.ok(observations.every(o=>!JSON.stringify(o.result).includes('EXPECTED_EQUIPMENT_COUNT_MISMATCH')),'staff discrepancy never becomes carrier observation/alert proof');
  assert.equal((await read(tracked.id)).situation.equipmentExpectation.disagreement,true,'operational discrepancy remains visible');
  // Shipment audit: the form always resubmits the current total; only a GENUINE change is a new attestation/event.
  let aud=(await a('operations/shipments','POST',{customerId:customer.id,reference:'Audit semantics',polCode:'VNHPH',podCode:'DEHAM',expectedEquipmentCount:4})).data;
  const history=async(id:string)=>(await a(`operations/shipments/${id}`)).data.events as any[];
  const attest=(x:any)=>[x.expected_equipment_count,x.expected_equipment_source,x.expected_equipment_confirmed_by,x.expected_equipment_confirmed_at];
  const edit=async(c:typeof a,s:any,over:Record<string,unknown>={})=>{
    const r=await c(`operations/shipments/${s.id}`,'PUT',{version:s.version,reference:s.reference,cargo:s.cargo,status:s.status,note:'audit',expectedEquipmentCount:s.expected_equipment_count,...over});
    assert.equal(r.status,200,JSON.stringify(r.data));return r.data;
  };
  const last=async(id:string)=>(await history(id))[0];
  const original=attest(aud);
  // 1) unchanged quantity + status transition by ANOTHER staff member: attestation untouched, logged as a status change
  aud=await edit(b,aud,{status:aud.status==='IN_TRANSIT'?'BOOKED':'IN_TRANSIT'});
  assert.deepEqual(attest(aud),original,'unchanged total keeps actor/time');
  assert.equal((await last(aud.id)).action,'STATUS_CHANGED');
  // 1b) an unrelated edit (reference only) is not an attestation either
  aud=await edit(b,aud,{reference:'Audit semantics 2'});
  assert.deepEqual(attest(aud),original);assert.equal((await last(aud.id)).action,'STATUS_CHANGED');
  // 1c) an omitted field is untouched
  const {expectedEquipmentCount:_omit,...noQty}={version:aud.version,reference:aud.reference,cargo:aud.cargo,status:aud.status,note:'audit',expectedEquipmentCount:0};
  aud=(await b(`operations/shipments/${aud.id}`,'PUT',noQty)).data;assert.deepEqual(attest(aud),original);
  // 2) genuine change by the second staff member: a new attestation, logged as such
  aud=await edit(b,aud,{expectedEquipmentCount:6});
  assert.equal(aud.expected_equipment_count,6);assert.equal(aud.expected_equipment_confirmed_by,users[1]);
  assert.ok(new Date(aud.expected_equipment_confirmed_at)>new Date(original[3] as string));
  assert.equal((await last(aud.id)).action,'EXPECTED_EQUIPMENT_CONFIRMED');
  // 3) a changed total together with a status transition: the transition keeps its event, the snapshot carries the new attestation
  aud=await edit(a,aud,{status:aud.status==='IN_TRANSIT'?'BOOKED':'IN_TRANSIT',expectedEquipmentCount:8});
  let ev=await last(aud.id);assert.equal(ev.action,'STATUS_CHANGED');
  assert.equal(ev.snapshot.expected_equipment_count,8);assert.equal(ev.snapshot.expected_equipment_confirmed_by,users[0]);
  // 4) reopen and route events keep their precedence over the (unchanged) total
  aud=await edit(a,aud,{status:'DELIVERED'});
  aud=await edit(a,aud,{status:'BOOKED',reopen:true});assert.equal((await last(aud.id)).action,'REOPENED');assert.equal(aud.expected_equipment_count,8);
  aud=await edit(a,aud,{polCode:'VNSGN',podCode:'DEHAM'});assert.equal((await last(aud.id)).action,'ROUTE_CORRECTED');assert.equal(aud.expected_equipment_count,8);
  // 5) explicit clearing removes the whole attestation and is its own event; clearing again is not news
  aud=await edit(b,aud,{expectedEquipmentCount:null});
  assert.deepEqual(attest(aud),[null,null,null,null]);assert.equal((await last(aud.id)).action,'EXPECTED_EQUIPMENT_CLEARED');
  assert.equal((await read(aud.id)).situation.equipmentCoverage.expectedCount??null,null,'a cleared total is unknown again');
  aud=await edit(b,aud,{status:aud.status==='IN_TRANSIT'?'BOOKED':'IN_TRANSIT'});
  assert.deepEqual(attest(aud),[null,null,null,null]);assert.equal((await last(aud.id)).action,'STATUS_CHANGED');
  // 6) optimistic version and issued-quote precedence are unchanged: a stale version is a 409; resubmitting the staff total of a
  //    quote-linked shipment keeps the issued quantity effective and the disagreement visible
  assert.equal((await b(`operations/shipments/${aud.id}`,'PUT',{version:1,reference:aud.reference,cargo:aud.cargo,status:aud.status,note:'stale',expectedEquipmentCount:null})).status,409);
  const stale=(await a(`operations/shipments/${tracked.id}`)).data;
  const kept=await edit(b,stale,{reference:'Staff count is not carrier evidence (renamed)'});
  assert.deepEqual(attest(kept),attest(stale),'unchanged staff total on a quote-linked shipment');
  assert.equal(expectedEquipment(kept).source,'ISSUED_QUOTE');assert.equal(expectedEquipment(kept).disagreement,true);
  assert.equal((await last(kept.id)).action,'STATUS_CHANGED');
  assert.ok((await a('operations/shipments/index?q=renamed&attention=1')).data.items.some((s:any)=>s.id===tracked.id),'tracking attention is preserved');
  // Hidden-record deep links: the detail says which personal list the record is in (authenticated direct access still works).
  const hiddenQuote=quote.id;await a('operations/visibility','POST',visibility('QUOTE',[hiddenQuote]));
  assert.equal((await a(`operations/quotes/${hiddenQuote}`)).data.hidden,true);assert.equal((await b(`operations/quotes/${hiddenQuote}`)).data.hidden,false);
  await a('operations/visibility','POST',visibility('QUOTE',[hiddenQuote],false));assert.equal((await a(`operations/quotes/${hiddenQuote}`)).data.hidden,false);
  await a('operations/visibility','POST',visibility('SHIPMENT',[ship.id]));
  assert.equal((await a(`operations/shipments/${ship.id}`)).data.hidden,true);assert.equal((await b(`operations/shipments/${ship.id}`)).data.hidden,false);
  await a('operations/visibility','POST',visibility('SHIPMENT',[ship.id],false));
  assert.equal((await a(`operations/monitoring/${watch.id}`)).data.hidden,true,'closed + hidden');assert.equal((await b(`operations/monitoring/${watch.id}`)).data.hidden,false);
  await a(`operations/monitoring/${watch.id}/subscription`,'PATCH',{state:'ACTIVE'});assert.equal((await a(`operations/monitoring/${watch.id}`)).data.hidden,false,'an active watch is never "hidden"');
  await a(`operations/monitoring/${watch.id}/subscription`,'PATCH',{state:'CLOSED'});
  process.env.GFL_DATA_MODE='LIVE';
  assert.equal((await a('operations/visibility','POST',visibility('SHIPMENT',[ship.id]))).status,404);
  assert.equal((await a(`operations/shipments/${ship.id}`)).status,404);process.env.GFL_DATA_MODE='TEST';
});
