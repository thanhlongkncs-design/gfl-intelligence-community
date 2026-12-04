/**
 * Opt-in measurement (not part of CI): the Shipment Index with ~5,000 shipments in a real
 * browser. Reports first-paint time, DOM size and JS heap after the first page, after a
 * search and after loading 10 more pages. It asserts only that the list stays bounded and
 * correct; it does not define SLAs.
 *
 *   GFL_INDEX_SCALE=1 TEST_DATABASE_URL=... npx playwright test e2e/shipmentIndexScale.spec.ts --project desktop
 */
import { randomUUID } from "node:crypto";
import { test, expect } from "@playwright/test";
import { openDatabase } from "../backend/db.ts";

const TOTAL = 5000;

test("Shipment Index with 5,000 shipments: bounded DOM, fast first page, search and paging", async ({ page }, info) => {
  test.setTimeout(180_000);
  const pool = openDatabase(process.env.TEST_DATABASE_URL!);
  const tag = `SCALE${randomUUID().slice(0, 5).toUpperCase()}`;
  try {
    await pool.query(
      `INSERT INTO gfl_customers(id,name,data_kind) SELECT gen_random_uuid(),$1||' customer '||n,'TEST' FROM generate_series(1,40) n`,
      [tag],
    );
    await pool.query(
      `INSERT INTO gfl_shipments(id,customer_id,reference,pol_code,pod_code,status,data_kind,created_at,updated_at)
       SELECT gen_random_uuid(), c.id, $1||'-'||lpad(n::text,5,'0'),
         (ARRAY['VNHPH','VNSGN','CNSHA','SGSIN'])[1+n%4], (ARRAY['DEHAM','NLRTM','USLAX','BEANR'])[1+(n/4)%4],
         (ARRAY['BOOKED','IN_TRANSIT','ARRIVED','DELIVERED','COMPLETED','CANCELLED'])[1+n%6],'TEST',
         timestamptz '2001-01-01' - ((n/7)||' seconds')::interval, timestamptz '2001-01-01' - (n||' seconds')::interval
       FROM generate_series(1,$2) n
       JOIN LATERAL (SELECT id FROM gfl_customers WHERE name LIKE $1||' customer %' ORDER BY name OFFSET (n%40) LIMIT 1) c ON true`,
      [tag, TOTAL],
    );
    await pool.query("ANALYZE gfl_shipments");

    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Performance.enable");
    const metrics = async (label: string) => {
      await cdp.send("HeapProfiler.collectGarbage");
      const m = Object.fromEntries(
        (await cdp.send("Performance.getMetrics")).metrics.map((x) => [x.name, x.value]),
      );
      const row = {
        label,
        domNodes: m.Nodes,
        jsHeapMB: +(m.JSHeapUsedSize / 1048576).toFixed(1),
        rows: await page.getByTestId("shipment-results").locator("[data-shipment-id]").count(),
      };
      info.annotations.push({ type: label, description: JSON.stringify(row) });
      console.log(JSON.stringify(row));
      return row;
    };

    await page.goto("/");
    await page.getByLabel("Email", { exact: true }).fill("browser@gfl.test");
    await page.getByLabel("Mật khẩu").fill("B1-browser-test-password");
    await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
    await expect(page.getByRole("button", { name: "Tài khoản: browser@gfl.test", exact: true })).toBeVisible();
    const toggle = page.getByRole("button", { name: "Mở menu", exact: true });
    if (await toggle.isVisible()) await toggle.click();

    const rows = page.getByTestId("shipment-results").locator("[data-shipment-id]");
    const t0 = Date.now();
    await page.getByRole("button", { name: "Booking & lô hàng", exact: true }).first().click();
    await expect(rows.first()).toBeVisible();
    await expect(page.getByTestId("shipment-index-count")).toContainText("lô hàng");
    const firstPaint = Date.now() - t0;
    const first = await metrics("after first page");
    expect(first.rows).toBeLessThanOrEqual(25);

    const search = page.getByRole("searchbox", { name: "Tìm lô hàng" });
    const t1 = Date.now();
    await search.fill(`${tag}-04242`);
    await expect(rows).toHaveCount(1);
    const searchMs = Date.now() - t1;
    await search.fill(`${tag} vnhph deham`);
    await expect(page.getByTestId("shipment-index-count")).toContainText("kết quả");

    await search.fill(tag);
    await expect(page.getByTestId("shipment-index-count")).toContainText(`${TOTAL} kết quả`);
    const more = page.getByRole("button", { name: "Tải thêm lô hàng" });
    const t2 = Date.now();
    for (let i = 0; i < 10; i++) {
      const before = await rows.count();
      await more.click();
      await expect(rows).toHaveCount(before + 25 > TOTAL ? TOTAL : before + 25);
    }
    const tenPages = Date.now() - t2;
    const loaded = await metrics("after 10 more pages (275 rows)");
    expect(loaded.rows).toBe(275);
    console.log(JSON.stringify({ firstPaintMs: firstPaint, searchOneOf5000Ms: searchMs, tenLoadMoreClicksMs: tenPages }));
    info.annotations.push({
      type: "timings",
      description: JSON.stringify({ firstPaintMs: firstPaint, searchOneOf5000Ms: searchMs, tenLoadMoreClicksMs: tenPages }),
    });
    await page.screenshot({ path: info.outputPath("shipment-index-5k.png") });
  } finally {
    await pool.query("DELETE FROM gfl_shipments WHERE reference LIKE $1", [`${tag}-%`]);
    await pool.query("DELETE FROM gfl_customers WHERE name LIKE $1", [`${tag} customer %`]);
    await pool.end();
  }
});
