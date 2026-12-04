import { test, expect, type Page, type Request } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { openDatabase } from '../backend/db.ts';
import { INITIAL_SMART_EMAIL_REQUESTS } from '../tests/fixtures/oceanDomain.ts';
import { demoShiftDaysFor, shiftDateText } from '../backend/carriers/demoPlannerData.ts';
test.use({actionTimeout:15000});

async function navigate(page:Page,name:string){
  const menu=page.getByRole('button',{name:'Mở menu',exact:true});if(await menu.isVisible())await menu.click();
  await page.getByRole('navigation',{name:'Điều hướng chính'}).getByRole('button',{name:new RegExp(`^${name}`)}).click();
}
test('operational cleanup: zero requests, save retry, quote, manual T&T and reversible personal history',async({page},info)=>{
  test.setTimeout(120000);
  await page.goto('/');await page.getByLabel('Email',{exact:true}).fill('browser@gfl.test');await page.getByLabel('Mật khẩu').fill('B1-browser-test-password');
  await page.getByRole('button',{name:'Đăng nhập',exact:true}).click();await expect(page.getByRole('button',{name:'Tài khoản: browser@gfl.test',exact:true})).toBeVisible();
  const session=await page.request.get('/api/auth/session').then(r=>r.json());const headers={'X-CSRF-Token':session.csrfToken,Origin:'http://127.0.0.1:3100'};
  const tag=`Cleanup-${info.project.name}-${randomUUID().slice(0,6)}`;
  const customer=await page.request.post('/api/operations/customers',{headers,data:{name:tag}}).then(r=>r.json());
  // Restrict only this browser's fixture lists: reproduce one customer/zero RFQs without deleting shared data.
  await page.route('**/api/operations/customers',async route=>{
    if(route.request().method()!=='GET')return route.continue();await route.fulfill({json:[customer]});
  });
  await page.route('**/api/operations/requests?*',async route=>{
    if(route.request().method()!=='GET')return route.continue();const response=await route.fetch();const rows=await response.json();await route.fulfill({response,json:rows.filter((r:any)=>r.customerId===customer.id)});
  });
  await page.reload();await expect(page.getByText('1 khách hàng · 0 yêu cầu',{exact:false})).toBeVisible();
  await page.getByText('Khách hàng & liên hệ',{exact:true}).click();
  await page.getByLabel('Khách hàng cho yêu cầu mới').selectOption('');
  await page.getByRole('button',{name:'Thêm yêu cầu',exact:true}).click();
  const editor=page.getByRole('region',{name:'Email Intelligence'});
  await editor.getByLabel('Tiêu đề yêu cầu').fill(tag);
  await page.getByLabel('Khách hàng cho yêu cầu mới').selectOption(customer.id);
  await page.route('**/api/operations/requests',route=>route.fulfill({status:503,json:{error:'TEST outage'}}),{times:1});
  await editor.getByRole('button',{name:'Lưu bản nháp',exact:true}).click();
  await expect(editor.getByRole('alert')).toContainText('Dịch vụ tạm thời chưa sẵn sàng');
  await expect(editor.getByLabel('Tiêu đề yêu cầu')).toHaveValue(tag);
  await editor.getByRole('button',{name:'Lưu bản nháp',exact:true}).click();await expect(page).toHaveURL(/#request=/);
  const requestUrl=page.url();await page.reload();await expect(editor.getByLabel('Tiêu đề yêu cầu')).toHaveValue(tag);
  await editor.getByLabel('Nội dung email').fill(INITIAL_SMART_EMAIL_REQUESTS[0].emailBody);
  await editor.getByLabel('Cách phân tích').selectOption('deterministic');
  await editor.getByRole('button',{name:'Phân tích yêu cầu',exact:true}).click();
  await expect(editor.getByText('Đã phân tích theo quy tắc',{exact:true})).toBeVisible();
  for(const [label,date] of [['Ngày hàng sẵn sàng (CRD)','2026-10-22'],['ETD dự kiến từ','2026-10-22'],['ETD đến ngày','2026-11-10'],['ETA muộn nhất','2026-12-05']])await page.getByLabel(label,{exact:true}).fill(shiftDateText(date,demoShiftDaysFor()));
  const isSearch = (request: Request, policy: 'CACHE_ONLY' | 'CACHE_FIRST') =>
    request.method() === 'POST' && new URL(request.url()).pathname === '/api/carriers/search' &&
    request.postDataJSON()?.livePolicy === policy;
  // Opening Planner starts a CACHE_ONLY search. Add the test terms to the explicit search
  // whose offers the drawer will show, even when the automatic search finishes first.
  await page.route('**/api/carriers/search',async route=>{
    if (!isSearch(route.request(), 'CACHE_FIRST')) return route.continue();
    const response=await route.fetch(),data=await response.json();
    expect(response.ok()).toBeTruthy();
    expect(data.offers.length).toBeGreaterThan(0);
    for(const offer of data.offers)offer.conditionsAndExclusions=[...(offer.conditionsAndExclusions||[]),'https://example.invalid/terms/a',' https://example.invalid/terms/a ','https://example.invalid/terms/b','Distinct TEST clause A','Distinct TEST clause B'];
    await route.fulfill({response,json:data});
  });
  const automaticSearch = page.waitForResponse(response => isSearch(response.request(), 'CACHE_ONLY'));
  await editor.getByRole('button',{name:'Xác nhận & mở Planner',exact:true}).click();
  await expect(page.getByRole('region',{name:'Điều kiện tìm kiếm'})).toBeVisible();
  expect((await automaticSearch).ok()).toBeTruthy();
  const manualSearch = page.waitForResponse(response => isSearch(response.request(), 'CACHE_FIRST'));
  await page.getByRole('button',{name:/Tìm phương án/}).last().click();
  expect((await manualSearch).ok()).toBeTruthy();
  const priced=page.locator('[data-option-id="HL-VNHPH-DEHAM-OPT-A"]');
  await priced.getByRole('button',{name:'Chi tiết giá',exact:true}).click();
  const drawer=page.getByRole('dialog',{name:'Chi tiết phương án',exact:true});
  await expect(drawer.locator('a[href="https://example.invalid/terms/a"]')).toHaveCount(1);
  await expect(drawer.locator('a[href="https://example.invalid/terms/b"]')).toHaveCount(1);
  await expect(drawer).toContainText('Distinct TEST clause A');await expect(drawer).toContainText('Distinct TEST clause B');
  await page.keyboard.press('Escape');
  await priced.getByRole('button',{name:'Tạo báo giá gửi khách',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Báo giá khách hàng',exact:true})).toBeVisible();const quoteUrl=page.url();
  await page.getByRole('button',{name:'Xóa khỏi danh sách',exact:true}).click();await expect(page.getByRole('status').filter({hasText:'Đã xóa báo giá'})).toBeVisible();
  await page.getByRole('tab',{name:'Đã xóa'}).click();await page.getByRole('button',{name:new RegExp(customer.name)}).click();
  await page.getByRole('button',{name:'Khôi phục',exact:true}).click();await page.getByRole('tab',{name:'Đang dùng'}).click();
  await expect(page.getByRole('button',{name:new RegExp(customer.name)})).toBeVisible();
  await navigate(page,'Booking & lô hàng');await page.getByRole('button',{name:'Ghi nhận lô hàng mới',exact:true}).click();
  const createShipment=page.getByRole('form',{name:'Ghi nhận lô hàng',exact:true});
  await createShipment.getByLabel('Mã lô hàng',{exact:true}).fill(tag);await createShipment.getByLabel('Tổng container dự kiến',{exact:true}).fill('2');
  await page.getByRole('button',{name:'Lưu lô hàng',exact:true}).click();
  const panel=page.getByTestId('shipment-tracking');await expect(panel).toContainText('TEST / MOCK');
  await expect(panel).toContainText('PIC xác nhận · STAFF_INPUT');await expect(panel).toContainText('Chưa gắn mã');
  await panel.screenshot({path:info.outputPath('staff-total-tracking.png')});
  await panel.getByRole('button',{name:'Gắn mã theo dõi',exact:true}).click();
  await panel.getByLabel('Mã',{exact:true}).fill(`TEST-${randomUUID().slice(0,8)}`);await panel.getByRole('button',{name:'Gắn mã',exact:true}).click();
  const refresh=page.waitForResponse(r=>r.url().endsWith('/tracking/refresh')&&r.request().method()==='POST');
  await panel.getByRole('button',{name:'Cập nhật T&T',exact:true}).click();expect((await refresh).status()).toBe(200);
  await expect(panel.locator('summary').filter({hasText:'Lịch sử cập nhật T&T'})).toBeVisible();
  await page.getByText('Cập nhật thông tin & trạng thái lô hàng',{exact:true}).click();
  const shipEditor=page.getByRole('form',{name:'Cập nhật lô hàng',exact:true});
  await shipEditor.locator('[name="cargo"]').fill('TEST · chỉnh sửa lô hàng chưa lưu');
  let shipDiscard=false;
  page.once('dialog',dialog=>{shipDiscard=true;return dialog.dismiss();});
  await page.getByRole('button',{name:'Xóa khỏi danh sách',exact:true}).click();expect(shipDiscard).toBe(true);
  await expect(shipEditor.locator('[name="cargo"]')).toHaveValue('TEST · chỉnh sửa lô hàng chưa lưu');
  await shipEditor.getByLabel('Ghi nhận vòng đời').fill('TEST · reviewed cargo');
  await shipEditor.getByRole('button',{name:'Lưu trạng thái',exact:true}).click();
  await expect(shipEditor.getByLabel('Ghi nhận vòng đời')).toHaveValue('');
  await page.getByRole('button',{name:'Xóa khỏi danh sách',exact:true}).click();await expect(page.getByRole('status').filter({hasText:'Đã xóa lô hàng'})).toBeVisible();
  await page.getByRole('tab',{name:'Đã xóa'}).click();await page.getByRole('button',{name:new RegExp(tag)}).click();await page.getByRole('button',{name:'Khôi phục',exact:true}).click();
  // Active/history selection must use the selected tab's rows, never the old active list.
  const makeWatch=async(name:string)=>page.request.post('/api/operations/monitoring',{headers,data:{customerId:customer.id,baseline:{carrierCode:'HLCU',vesselName:name,voyage:'CLEAN',polCode:'VNHPH',podCode:'DEHAM'}}}).then(r=>r.json());
  const active=await makeWatch(`Active-${tag}`),closed=await makeWatch(`History-${tag}`);
  await page.request.patch(`/api/operations/monitoring/${closed.id}/subscription`,{headers,data:{state:'CLOSED'}});
  await page.goto(`/#monitor=${active.id}`);await expect(page.getByTestId('monitor-detail')).toContainText(`Active-${tag}`);
  await page.getByRole('button',{name:/^Lịch sử \d/}).click();await expect(page.getByTestId('monitor-detail')).not.toContainText(`Active-${tag}`);
  await page.getByTestId('watch-list').getByRole('button',{name:new RegExp(`History-${tag}`)}).click();
  await page.getByRole('button',{name:'Xóa khỏi danh sách',exact:true}).click();await page.getByRole('tab',{name:'Đã xóa'}).click();
  await page.getByTestId('watch-list').getByRole('button',{name:new RegExp(`History-${tag}`)}).click();
  await page.screenshot({path:info.outputPath('hidden-watch-history.png')});
  await page.getByRole('button',{name:'Khôi phục',exact:true}).click();
  await page.getByRole('button',{name:/^Đang theo dõi \d/}).click();await expect(page.getByTestId('monitor-detail')).not.toContainText(`History-${tag}`);
  const pool=openDatabase(process.env.TEST_DATABASE_URL!);
  const notice=`Thông báo ${tag}`;
  try {
    const user=(await pool.query("SELECT id FROM gfl_users WHERE email='browser@gfl.test'")).rows[0].id;
    await pool.query("INSERT INTO gfl_notifications(id,user_id,monitor_id,type,severity,title,body,deep_link,dedupe_key) VALUES($1::uuid,$2,$3,'CUTOFF_CHANGED','warning',$4,'TEST only',$5,$1::text)",[randomUUID(),user,closed.id,notice,`#monitor=${closed.id}`]);
  } finally {await pool.end();}
  await page.reload();await page.getByRole('button',{name:'Thông báo & Chuyến đang theo dõi',exact:true}).click();
  const center=page.getByTestId('notification-center');await expect(center.getByText(notice,{exact:true})).toBeVisible();
  await center.getByRole('button',{name:`Xóa thông báo: ${notice}`,exact:true}).click();await expect(center.getByText(notice,{exact:true})).toHaveCount(0);
  await center.getByRole('tab',{name:'Đã xóa'}).click();await expect(center.getByText(notice,{exact:true})).toBeVisible();
  await center.screenshot({path:info.outputPath('hidden-notifications.png')});
  await center.getByRole('button',{name:`Khôi phục thông báo: ${notice}`,exact:true}).click();await expect(center.getByText(notice,{exact:true})).toHaveCount(0);
  await page.getByRole('button',{name:'Thông báo & Chuyến đang theo dõi',exact:true}).click();
  await page.goto(requestUrl);await expect(editor.getByLabel('Tiêu đề yêu cầu')).toHaveValue(tag);
  await editor.getByLabel('Tiêu đề yêu cầu').fill(tag+' · chỉnh sửa chưa lưu');
  let discardPrompt=false;
  page.once('dialog',dialog=>{discardPrompt=true;return dialog.dismiss();});
  await page.getByRole('button',{name:'Xóa khỏi danh sách',exact:true}).click();
  expect(discardPrompt).toBe(true);
  await expect(editor.getByLabel('Tiêu đề yêu cầu')).toHaveValue(tag+' · chỉnh sửa chưa lưu');
  await expect(page).toHaveURL(requestUrl);
  await editor.getByLabel('Tiêu đề yêu cầu').fill(tag);
  await editor.getByRole('button',{name:'Lưu bản nháp',exact:true}).click();
  await expect(editor.getByText('Đã lưu bản nháp.',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Xóa khỏi danh sách',exact:true}).click();
  await expect(page.getByRole('status').filter({hasText:'Đã xóa yêu cầu'})).toBeVisible();
  await page.goto(requestUrl);await page.reload();
  await expect(page.getByRole('tab',{name:'Đã xóa'})).toHaveAttribute('aria-selected','true');
  await expect(editor.getByLabel('Tiêu đề yêu cầu')).toHaveValue(tag);await page.getByRole('button',{name:'Khôi phục',exact:true}).click();
  await page.goto(quoteUrl);await expect(page.getByTestId('quote-total')).toContainText('USD');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.screenshot({path:info.outputPath('operational-cleanup.png')});
});

test('hidden records opened by a direct link show the personal list they are in, with Restore',async({page},info)=>{
  test.setTimeout(90000);
  await page.goto('/');await page.getByLabel('Email',{exact:true}).fill('browser@gfl.test');await page.getByLabel('Mật khẩu').fill('B1-browser-test-password');
  await page.getByRole('button',{name:'Đăng nhập',exact:true}).click();await expect(page.getByRole('button',{name:'Tài khoản: browser@gfl.test',exact:true})).toBeVisible();
  const session=await page.request.get('/api/auth/session').then(r=>r.json());const headers={'X-CSRF-Token':session.csrfToken,Origin:'http://127.0.0.1:3100'};
  const tag=`Deeplink-${info.project.name}-${randomUUID().slice(0,6)}`.replace(/[0-9]/g,'x');
  const hide=(entityType:string,id:string,hidden=true)=>page.request.post('/api/operations/visibility',{headers,data:{entityType,ids:[id],hidden}});
  const customer=await page.request.post('/api/operations/customers',{headers,data:{name:tag}}).then(r=>r.json());
  const quote=(await page.request.get('/api/operations/quotes',{headers}).then(r=>r.json()))[0];
  const ship=await page.request.post('/api/operations/shipments',{headers,data:{customerId:customer.id,reference:tag,polCode:'VNHPH',podCode:'DEHAM'}}).then(r=>r.json());
  const watch=await page.request.post('/api/operations/monitoring',{headers,data:{customerId:customer.id,baseline:{carrierCode:'HLCU',vesselName:`Link-${tag}`,voyage:'LINK',polCode:'VNHPH',podCode:'DEHAM'}}}).then(r=>r.json());
  await page.request.patch(`/api/operations/monitoring/${watch.id}/subscription`,{headers,data:{state:'CLOSED'}});
  try {
    // Shipment: the link opens the hidden list, offers Restore (not Hide), and Restore moves it back to the ordinary list.
    await hide('SHIPMENT',ship.id);
    await page.goto(`/#shipment=${ship.id}`);
    await expect(page.getByRole('tab',{name:'Đã xóa'})).toHaveAttribute('aria-selected','true');
    await expect(page.getByRole('button',{name:'Xóa khỏi danh sách',exact:true})).toHaveCount(0);
    await page.getByRole('button',{name:'Khôi phục',exact:true}).click();
    await expect(page.getByRole('status').filter({hasText:'Đã khôi phục lô hàng'})).toBeVisible();
    await page.getByRole('tab',{name:'Đang dùng'}).click();
    await expect(page.getByRole('button',{name:new RegExp(tag)}).first()).toBeVisible();
    // A visible shipment opened by link keeps the ordinary list and the Hide action.
    await page.goto(`/#shipment=${ship.id}`);
    await expect(page.getByRole('tab',{name:'Đang dùng'})).toHaveAttribute('aria-selected','true');
    await expect(page.getByRole('button',{name:'Xóa khỏi danh sách',exact:true})).toBeVisible();
    // Closed + hidden watch: the link opens Lịch sử → hidden, with Restore.
    await hide('WATCH',watch.id);
    await page.goto(`/#monitor=${watch.id}`);
    await expect(page.getByRole('tab',{name:'Đã xóa'})).toHaveAttribute('aria-selected','true');
    await expect(page.getByTestId('monitor-detail')).toContainText(`Link-${tag}`);
    await page.getByRole('button',{name:'Khôi phục',exact:true}).click();
    await expect(page.getByText('Đã khôi phục vào Lịch sử của bạn.',{exact:true})).toBeVisible();
    // Hidden quote: the link opens the hidden list with Restore.
    await hide('QUOTE',quote.id);
    await page.goto(`/#quote=${quote.id}`);
    await expect(page.getByRole('tab',{name:'Đã xóa'})).toHaveAttribute('aria-selected','true');
    await expect(page.getByRole('button',{name:'Xóa khỏi danh sách',exact:true})).toHaveCount(0);
    await expect(page.getByRole('heading',{name:quote.customer_name})).toBeVisible();
    await page.getByRole('button',{name:'Khôi phục',exact:true}).click();
    await expect(page.getByRole('status').filter({hasText:'Đã khôi phục báo giá'})).toBeVisible();
    await page.screenshot({path:info.outputPath('hidden-deep-links.png')});
  } finally {
    await hide('QUOTE',quote.id,false);await hide('SHIPMENT',ship.id,false);await hide('WATCH',watch.id,false);
  }
});
