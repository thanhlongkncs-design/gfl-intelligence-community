import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import * as webpush from 'web-push';
import { randomBytes } from 'node:crypto';
import { safePushEndpoint } from '../backend/webPush.ts';

test('installed web-push signs and encrypts the minimal payload without provider requests', () => {
  const vapid=webpush.generateVAPIDKeys(),device=webpush.generateVAPIDKeys();
  const details=webpush.generateRequestDetails({endpoint:'https://fcm.googleapis.com/fcm/send/stub',keys:{p256dh:device.publicKey,auth:randomBytes(16).toString('base64url')}},
    JSON.stringify({title:'GFL · Có thông báo mới',url:'/#monitor=00000000-0ce0-4000-8000-000000000001'}),
    {vapidDetails:{...vapid,subject:'mailto:test@gfl.test'},TTL:60});
  assert.equal(details.method,'POST');
  assert.equal(details.headers['Content-Encoding'],'aes128gcm');
  assert.ok(details.body);assert.ok(!details.body.toString().includes('GFL'));
});

test('push endpoints cannot be used for SSRF or arbitrary server egress', () => {
  for (const endpoint of ['https://fcm.googleapis.com/fcm/send/x','https://updates.push.services.mozilla.com/wpush/v2/x','https://web.push.apple.com/x']) assert.equal(safePushEndpoint(endpoint),true,endpoint);
  for (const endpoint of ['http://fcm.googleapis.com/x','https://fcm.googleapis.com.evil.test/x','https://evil.test/x','https://127.0.0.1/x','https://[::1]/x','https://user:fixture-contact-09@example.test/x','https://fcm.googleapis.com:8443/x','file:///secret']) assert.equal(safePushEndpoint(endpoint),false,endpoint);
});

test('service worker shows generic push, validates navigation, focuses existing windows and never caches API data', async () => {
  const handlers: Record<string,(event:any)=>void>={};
  const notifications:any[]=[],opened:string[]=[],navigated:string[]=[];
  let windows:any[]=[];
  const self={ location:{origin:'https://gfl.test'}, addEventListener:(name:string,fn:any)=>{handlers[name]=fn;},
    registration:{showNotification:async(title:string,options:any)=>notifications.push({title,...options})},
    clients:{matchAll:async()=>windows,openWindow:async(url:string)=>opened.push(url),claim:async()=>{}},skipWaiting:()=>{} };
  vm.runInNewContext(readFileSync(new URL('../frontend/public/sw.js',import.meta.url),'utf8'),{self,URL,Response,fetch:()=>Promise.reject(new Error('offline'))});
  const dispatch=async(name:string,event:any)=>{let p:Promise<any>|undefined;handlers[name]({...event,waitUntil:(value:Promise<any>)=>{p=value;}});await p;};
  const link='/#monitor=00000000-0ce0-4000-8000-000000000001';
  await dispatch('push',{data:{json:()=>({title:'CONFIDENTIAL',body:'PRIVATE',url:link})}});
  assert.equal(notifications[0].title,'GFL · Có thông báo mới'); assert.equal(notifications[0].body,undefined);
  assert.equal(notifications[0].data.url,'https://gfl.test'+link);
  await dispatch('notificationclick',{notification:{data:notifications[0].data,close(){}}});
  assert.equal(opened[0],'https://gfl.test'+link);
  let focused=false;
  const existing={url:'https://gfl.test/',navigate:async(url:string)=>{navigated.push(url);return existing;},focus:async()=>{focused=true;}};
  windows=[existing];
  await dispatch('notificationclick',{notification:{data:notifications[0].data,close(){}}});
  assert.equal(navigated[0],'https://gfl.test'+link);assert.equal(focused,true);
  windows=[{url:'https://gfl.test/',navigate:async()=>{throw new Error('closed');}}];
  await dispatch('notificationclick',{notification:{data:notifications[0].data,close(){}}});
  assert.equal(opened.length,2);
  for (const url of ['https://evil.test'+link,'javascript:alert(1)','/#monitor=bad','/api/operations/customers',null]) {
    await dispatch('push',{data:{json:()=>({url})}});
    assert.equal(notifications.at(-1).data.url,'https://gfl.test/');
  }
  let apiIntercepted=false;
  handlers.fetch({request:{mode:'cors'},respondWith:()=>{apiIntercepted=true;}});assert.equal(apiIntercepted,false);
  let offline:Promise<Response>|undefined;
  handlers.fetch({request:{mode:'navigate'},respondWith:(p:Promise<Response>)=>{offline=p;}});
  const response=await offline!;assert.equal(response.headers.get('Cache-Control'),'no-store');assert.match(await response.text(),/ngoại tuyến/);
});
