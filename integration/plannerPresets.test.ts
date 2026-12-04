import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import bcrypt from "bcryptjs";
import { openDatabase, migrate } from "../backend/db.ts";

test("authenticated presets: isolation, CSRF, unique names, defaults, CRUD and sessions", async (t) => {
  const url = process.env.TEST_DATABASE_URL!;
  assert.ok(new URL(url).pathname.endsWith("_test"));
  Object.assign(process.env, {
    DATABASE_URL: url,
    NODE_ENV: "test",
    GFL_APP_MODE: "operational",
    GFL_DATA_MODE: "TEST",
    SESSION_SECRET: "presets-integration-session-secret-32-chars",
    APP_ORIGIN: "http://127.0.0.1",
    HAPAG_LLOYD_INTEGRATION_MODE: "MOCK",
    HAPAG_LLOYD_SCHEDULES_MODE: "MOCK",
    HAPAG_LLOYD_PRICES_MODE: "MOCK",
    GEMINI_API_KEY: "",
    OPENAI_API_KEY: "",
    ANTHROPIC_API_KEY: "",
  });
  const pool = openDatabase(url);
  await migrate(pool);
  const ids = [randomUUID(), randomUUID()],
    password = "preset-test-password";
  for (const id of ids)
    await pool.query(
      "INSERT INTO gfl_users(id,email,password_hash) VALUES($1,$2,$3)",
      [id, `${id}@gfl.test`, await bcrypt.hash(password, 4)],
    );
  const { createApplication } = await import("../backend/server.ts");
  const app = await createApplication();
  const server = createServer(app.app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/`;
  t.after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await app.close();
    await pool.query(
      "UPDATE gfl_users SET active=false WHERE id=ANY($1::uuid[])",
      [ids],
    );
    await pool.end();
  });
  const client = () => {
    let cookie = "",
      csrf = "";
    return async (
      path: string,
      method = "GET",
      body?: unknown,
      protect = true,
    ) => {
      const r = await fetch(base + path, {
        method,
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          Origin: "http://127.0.0.1",
          "X-CSRF-Token": protect ? csrf : "",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (r.headers.get("set-cookie"))
        cookie = r.headers.get("set-cookie")!.split(";")[0];
      const data = r.status === 204 ? null : await r.json();
      if (data?.csrfToken) csrf = data.csrfToken;
      return { status: r.status, data };
    };
  };
  const a = client(),
    b = client(),
    anon = client();
  const resource = "operations/planner-presets";
  assert.equal((await anon(resource)).status, 401);
  for (const [i, c] of [a, b].entries()) {
    await c("auth/session");
    assert.equal(
      (await c("auth/login", "POST", { email: `${ids[i]}@gfl.test`, password }))
        .status,
      200,
    );
  }
  const input = {
    name: "DG 40HC",
    isDefault: false,
    cargo: {
      equipmentType: "40HC",
      containerQuantity: 1,
      cargoGrossWeightKg: 28000,
      cargoGrossWeightUnit: "KG",
      commodityTypeGroup: "FAK",
      isHazardous: true,
      imoClass: "4.2",
      unNumber: "1361",
      serviceMode: "CY/CY",
      priority: "BEST_BALANCE",
      maxTransshipments: 1,
    },
    departure: { days: 0 },
  };
  assert.equal((await a(resource, "POST", input, false)).status, 403);
  const created = await a(resource, "POST", input);
  assert.equal(created.status, 201);
  const first = created.data[0];
  assert.equal(first.isDefault, true);
  assert.equal((await b(resource)).data.length, 0);
  assert.equal((await b(`${resource}/${first.id}`, "PUT", input)).status, 404);
  assert.equal((await b(`${resource}/${first.id}`, "DELETE")).status, 404);
  assert.equal(
    (await a(resource, "POST", { ...input, name: "dg 40hc" })).status,
    409,
  );
  assert.equal(
    (
      await a(resource, "POST", {
        ...input,
        name: "bad",
        cargo: { ...input.cargo, unNumber: "12A" },
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await a(resource, "POST", {
        ...input,
        name: "secret",
        cargo: { ...input.cargo, customerIdentifier: "not allowed" },
      })
    ).status,
    400,
  );
  await Promise.all(
    ["Second", "Third"].map((name) =>
      a(resource, "POST", { ...input, name, isDefault: true }),
    ),
  );
  let rows = (await a(resource)).data;
  assert.equal(rows.length, 3);
  assert.equal(rows.filter((r: any) => r.isDefault).length, 1);
  const current = rows.find((r: any) => r.isDefault);
  await a(`${resource}/${first.id}`, "PUT", {
    ...input,
    name: "Renamed",
    isDefault: true,
  });
  rows = (await a(resource)).data;
  assert.equal(rows.find((r: any) => r.id === first.id).isDefault, true);
  await a(`${resource}/${first.id}`, "DELETE");
  rows = (await a(resource)).data;
  assert.equal(rows.filter((r: any) => r.isDefault).length, 1);
  assert.equal(
    (
      await a("carriers/search", "POST", {
        filters: {
          relativeDeparture: { days: -1 },
        },
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await a(resource, "POST", {
        ...input,
        name: "20 containers",
        cargo: { ...input.cargo, containerQuantity: 20 },
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await a(resource, "POST", {
        ...input,
        name: "21 containers",
        cargo: { ...input.cargo, containerQuantity: 21 },
      })
    ).status,
    400,
  );
  const { ScheduleService, RateService } =
    await import("../backend/carriers/carrierServices.ts");
  const schedule = ScheduleService.prototype.searchSchedules,
    rate = RateService.prototype.searchRates;
  let scheduleQuery: any, rateRequest: any;
  ScheduleService.prototype.searchSchedules = function (query, options) {
    scheduleQuery = query;
    return schedule.call(this, query, options);
  };
  RateService.prototype.searchRates = function (query, options) {
    rateRequest = query;
    return rate.call(this, query, options);
  };
  try {
    const filters = {
      ...input.cargo,
      polCode: "VNHPH",
      podCode: "DEHAM",
      etdFrom: "2000-01-01",
      etdTo: "2000-01-02",
      latestEta: "2000-01-03",
      relativeDeparture: { days: 4 },
    };
    const { materializeDeparture } =
      await import("../shared/plannerPresets.ts");
    for (const route of [
      "carriers/schedules/search",
      "carriers/rates/search",
      "carriers/search",
    ]) {
      assert.equal(
        (await a(route, "POST", { filters, livePolicy: "CACHE_ONLY" })).status,
        200,
      );
      const expected = materializeDeparture({ days: 4 }).etdFrom;
      if (route !== "carriers/rates/search") {
        assert.equal(scheduleQuery.departureStartDate, expected);
        assert.equal(scheduleQuery.departureEndDate, undefined);
        assert.equal(scheduleQuery.arrivalEndDate, undefined);
      }
      if (route !== "carriers/schedules/search") {
        assert.equal(rateRequest.earliestDepartureDate, expected);
        assert.equal(rateRequest.latestArrivalDate, undefined);
      }
      assert.equal(
        (
          await a(route, "POST", {
            filters: { ...filters, relativeDeparture: { days: -1 } },
          })
        ).status,
        400,
      );
    }
    await a("carriers/schedules/search", "POST", {
      placeOfReceipt: "VNHPH",
      placeOfDelivery: "DEHAM",
      departureStartDate: "2026-01-01",
      livePolicy: "CACHE_ONLY",
    });
    assert.equal(scheduleQuery.departureStartDate, "2026-01-01");
    await a("carriers/rates/search", "POST", {
      placeOfReceipt: "VNHPH",
      placeOfDelivery: "DEHAM",
      earliestDepartureDate: "2026-01-01",
      quantity: 1,
      cargoGrossWeight: 28000,
      livePolicy: "CACHE_ONLY",
    });
    assert.equal(rateRequest.earliestDepartureDate, "2026-01-01");
  } finally {
    ScheduleService.prototype.searchSchedules = schedule;
    RateService.prototype.searchRates = rate;
  }
  await a("auth/logout", "POST");
  await a("auth/session");
  await a("auth/login", "POST", { email: `${ids[0]}@gfl.test`, password });
  assert.equal((await a(resource)).data.length, 3);
  assert.ok(current);
});
