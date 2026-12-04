import { test, expect } from '@playwright/test';
import { openDatabase } from '../backend/db';

test('Web Push account switch renews the local subscription once without endpoint takeover', async ({ page }) => {
  const prefix='https://fcm.googleapis.com/fcm/send/';
  const registrations: string[]=[],writes: string[]=[];
  let mode='recover';
  const preferences={enabled:false,categories:{price:true,deadline:true,schedule:true,system:true}};
  let devices: any[]=[];
  await page.addInitScript(() => {
    const state={calls:[] as string[],failUnsubscribe:false,failSubscribe:false,reuseEndpoint:false,cleanupFailure:'',
      lastEndpoint:'',reset:()=>{},currentEndpoint:():string|null=>null};
    (window as any).__pushSwitch=state;
    Object.defineProperty(Notification,'permission',{get:()=> 'granted'});
    Notification.requestPermission=async()=> 'granted';
    let sequence=0;
    const make=(endpoint:string): PushSubscription => ({ endpoint,expirationTime:null,
      options:{applicationServerKey:null,userVisibleOnly:true},getKey:()=>null,
      unsubscribe:async()=>{
        state.calls.push('unsubscribe');
        if (state.failUnsubscribe) return false;
        if (!endpoint.endsWith('/user-a') && state.cleanupFailure) {
          if (state.cleanupFailure==='throw') throw new Error('Cleanup unavailable');
          return false;
        }
        state.lastEndpoint=endpoint;local=null;return true;
      },toJSON:()=>({endpoint,keys:{p256dh:'stub',auth:'stub'}}) });
    let local: PushSubscription | null=make('https://fcm.googleapis.com/fcm/send/user-a');
    state.reset=()=>{local=make('https://fcm.googleapis.com/fcm/send/user-a');};
    state.currentEndpoint=()=>local?.endpoint ?? null;
    const registration={pushManager:{getSubscription:async()=>local,subscribe:async()=>{
      state.calls.push('subscribe');
      if (state.failSubscribe) throw new Error('Subscription unavailable');
      local=make(state.reuseEndpoint ? state.lastEndpoint : `https://fcm.googleapis.com/fcm/send/user-b-${++sequence}`);
      return local;
    }}};
    Object.defineProperty(navigator,'serviceWorker',{value:{register:async()=>registration,ready:Promise.resolve(registration),getRegistration:async()=>registration}});
  });
  await page.route('**/api/operations/notifications/push**',async route => {
    const path=new URL(route.request().url()).pathname;
    if (route.request().method()==='GET') return route.fulfill({json:{configured:true,publicKey:'B'.repeat(87),preferences,devices}});
    writes.push(path);
    const body=route.request().postDataJSON();
    if (path.endsWith('/devices')) {
      registrations.push(body.endpoint);
      if (!body.endpoint.endsWith('/user-a') && mode==='retry-network-error') return route.abort('failed');
      if (!body.endpoint.endsWith('/user-a') && mode==='retry-server-error') return route.fulfill({status:503,json:{error:'Chưa đăng ký được.'}});
      if (mode!=='recover' || body.endpoint.endsWith('/user-a')) return route.fulfill({status:409,
        json:{code:mode==='capacity' ? 'INVALID_INPUT' : 'PUSH_ENDPOINT_OWNED',error:'Không thể bật trên trình duyệt này.'}});
      devices=[{id:'user-b-device',label:body.label}];
    } else if (path.endsWith('/preferences')) Object.assign(preferences,body);
    await route.fulfill({json:{id:'user-b-device'}});
  });
  await page.goto('/');
  await page.getByLabel('Email',{exact:true}).fill('browser@gfl.test');
  await page.getByLabel('Mật khẩu').fill('B1-browser-test-password');
  await page.getByRole('button',{name:'Đăng nhập',exact:true}).click();
  await page.getByRole('button',{name:'Thông báo & Chuyến đang theo dõi',exact:true}).click();
  await page.getByRole('button',{name:'Cài đặt thông báo',exact:true}).click();
  const settings=page.getByRole('region',{name:'Cài đặt thông báo',exact:true});
  const enable=settings.getByRole('button',{name:'Bật trên trình duyệt này'});
  await settings.getByLabel('Tên thiết bị').fill('User B browser');
  await enable.click();
  await expect(settings.getByRole('button',{name:'Thu hồi User B browser'})).toBeVisible();
  await expect(enable).toBeEnabled();
  expect(registrations).toEqual([prefix+'user-a',prefix+'user-b-1']);
  expect(await page.evaluate(()=>(window as any).__pushSwitch.calls)).toEqual(['unsubscribe','subscribe']);
  expect(await page.evaluate(()=>(window as any).__pushSwitch.currentEndpoint())).toBe(prefix+'user-b-1');
  expect(preferences.enabled).toBe(true);
  expect(writes.some(path=>path.endsWith('/revoke')),'B must not revoke A through an ownership override').toBe(false);
  const preferenceWrites=()=>writes.filter(path=>path.endsWith('/preferences')).length;
  const saved=preferenceWrites();
  // All failures remain bounded and do not enable preferences after a failed registration.
  for (const scenario of ['repeat-conflict','retry-server-error','retry-network-error','retry-cleanup-fails','retry-cleanup-throws',
    'capacity','unsubscribe-fails','subscribe-fails','reused-endpoint']) {
    mode=scenario;
    await page.evaluate(scenario=>{
      const state=(window as any).__pushSwitch;
      state.reset();
      state.calls=[];state.failUnsubscribe=scenario==='unsubscribe-fails';state.failSubscribe=scenario==='subscribe-fails';state.reuseEndpoint=scenario==='reused-endpoint';
      state.cleanupFailure=scenario==='retry-cleanup-fails' ? 'false' : scenario==='retry-cleanup-throws' ? 'throw' : '';
    },scenario);
    const before=registrations.length;
    await enable.click();
    await expect(settings.getByRole('alert')).toBeVisible();
    await expect(enable).toBeEnabled();
    const retried=scenario==='repeat-conflict' || scenario.startsWith('retry-');
    const cleanupFailed=scenario.startsWith('retry-cleanup-');
    expect(registrations.length-before).toBe(retried ? 2 : 1);
    const calls: string[]=await page.evaluate(()=>(window as any).__pushSwitch.calls);
    expect(calls).toEqual(scenario==='capacity' ? [] : scenario==='unsubscribe-fails' ? ['unsubscribe']
      : scenario==='reused-endpoint' || retried ? ['unsubscribe','subscribe','unsubscribe'] : ['unsubscribe','subscribe']);
    expect(await page.evaluate(()=>(window as any).__pushSwitch.currentEndpoint())).toBe(
      scenario==='capacity' || scenario==='unsubscribe-fails' ? prefix+'user-a' : cleanupFailed ? registrations.at(-1) : null);
    if (cleanupFailed) await expect(settings.getByRole('alert')).toContainText('Chưa hủy được đăng ký mới');
    expect(preferenceWrites()).toBe(saved);
  }
  expect(writes.some(path=>path.endsWith('/revoke'))).toBe(false);
});

test('Web Push settings: explicit permission, preferences, devices and authenticated deep links', async ({ page }, info) => {
  const requests: any[]=[];
  const preferences={enabled:false,categories:{price:true,deadline:true,schedule:true,system:true}};
  let devices: any[]=[];
  await page.addInitScript(() => {
    let permission: NotificationPermission='default';
    (window as any).__permissionPrompts=0;
    Object.defineProperty(Notification,'permission',{get:()=>permission});
    Notification.requestPermission=async()=>{(window as any).__permissionPrompts++;permission='granted';return permission;};
    const subscription={endpoint:'https://fcm.googleapis.com/fcm/send/browser-stub',options:{},unsubscribe:async()=>true,
      toJSON:()=>({endpoint:'https://fcm.googleapis.com/fcm/send/browser-stub',keys:{p256dh:'stub',auth:'stub'}})};
    const registration={pushManager:{getSubscription:async()=>null,subscribe:async()=>subscription}};
    Object.defineProperty(navigator,'serviceWorker',{value:{register:async()=>registration,ready:Promise.resolve(registration),getRegistration:async()=>registration}});
  });
  await page.route('**/api/operations/notifications/push**', async route => {
    const path=new URL(route.request().url()).pathname;
    const body=route.request().postDataJSON();
    if (route.request().method()==='GET') return route.fulfill({json:{configured:true,publicKey:'B'.repeat(87),preferences,devices}});
    requests.push({path,body});
    if (path.endsWith('/preferences')) Object.assign(preferences,body);
    if (path.endsWith('/devices')) devices=[{id:'synthetic-device',label:body.label,created_at:new Date().toISOString(),updated_at:new Date().toISOString()}];
    if (route.request().method()==='DELETE') devices=[];
    await route.fulfill({json:{id:'synthetic-device'}});
  });
  // Hash must survive the logged-out gate and lead to the requested monitor after login.
  const pool=openDatabase(process.env.TEST_DATABASE_URL!);
  let id: string;
  try {
    id=(await pool.query(`SELECT s.monitor_id FROM gfl_watch_subscriptions s JOIN gfl_users u ON u.id=s.user_id
      JOIN gfl_monitors m ON m.id=s.monitor_id WHERE u.email='browser@gfl.test' AND s.state='ACTIVE' AND m.data_kind='TEST' ORDER BY s.monitor_id LIMIT 1`)).rows[0].monitor_id;
  } finally { await pool.end(); }
  await page.goto(`/#monitor=${id}`);
  await page.getByLabel('Email',{exact:true}).fill('browser@gfl.test');
  await page.getByLabel('Mật khẩu').fill('B1-browser-test-password');
  await page.getByRole('button',{name:'Đăng nhập',exact:true}).click();
  await expect(page.getByRole('button',{name:'Tài khoản: browser@gfl.test',exact:true})).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`#monitor=${id}$`));
  await expect(page.getByRole('heading',{name:'Theo dõi & Cảnh báo',exact:true})).toBeVisible();
  await expect(page.getByTestId('monitor-detail')).toBeVisible();
  await page.getByRole('button',{name:'Thông báo & Chuyến đang theo dõi',exact:true}).click();
  await page.getByRole('button',{name:'Cài đặt thông báo',exact:true}).click();
  const settings=page.getByRole('region',{name:'Cài đặt thông báo',exact:true});
  await expect(settings.getByRole('button',{name:'Bật trên trình duyệt này'})).toBeVisible();
  expect(await page.evaluate(()=>(window as any).__permissionPrompts)).toBe(0);
  await settings.getByLabel('Tên thiết bị').fill('My browser');
  await settings.getByRole('button',{name:'Bật trên trình duyệt này'}).click();
  await expect(settings.getByRole('button',{name:'Thu hồi My browser'})).toBeVisible();
  expect(await page.evaluate(()=>(window as any).__permissionPrompts)).toBe(1);
  expect(requests.find(r=>r.path.endsWith('/devices')).body.label).toBe('My browser');
  await settings.getByLabel('Giá cước',{exact:true}).uncheck();
  await expect.poll(()=>preferences.categories.price).toBe(false);
  await settings.getByRole('button',{name:'Thu hồi My browser'}).click();
  await expect(settings.getByText('Chưa có thiết bị nào. Bật trên trình duyệt này để bắt đầu.')).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.screenshot({path:info.outputPath('web-push-settings.png')});
});
